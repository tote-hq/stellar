"""Coto checkout from /caja/ to the card code.

The defaults stay: nearest date, first slot, saved card, one installment.
Nothing here types the security code, confirms payment, or reads the card block.
"""

from __future__ import annotations

import re

_CAJA_URL = "https://www.coto.com.ar/caja/"
_MAIN_MS = 20_000
_STEP_MS = 15_000
_RESUME_MS = 1_000
# Coto's app fills the date and slot a moment after the shell shows.
_SLOT_TRIES = 10

# The step copy the hand map recorded. Pickup and home are different sentences.
_MODE = {
    "pickup": "Retiro programado",
    "home": "Envío programado",
}


# The step control. Since about 2026-12-09 FORMA DE ENTREGA draws it as a
# <button>; the later steps were links on the 2026-12-07 map and are not
# re-checked, so both tags count. The exact text keeps "Confirmar Pago" out.
_NEXT = re.compile(r"^\s*Siguiente\s*$")
_NEXT_TAGS = "button:visible, a:visible"
# Entrega was seen inside delivery-way. Pago and cuotas are not verified, so
# they use the whole checkout. Steps stack in DOM order: `.last` is the
# active step even when a finished step leaves its control visible.
_ENTREGA_SCOPE = "delivery-way"
_STEP_SCOPE = "app-cuantica-checkout-main"


def _stop(reason: str, **extra) -> dict:
    out = {"needs_human": True, "reason": reason}
    out.update(extra)
    return out


PAGE_TIMEOUT = "page_timeout"


def page_timeout() -> dict:
    """The named stop for a page call that did not land (tote-hq/changuito-tasks#272)."""
    return {"needs_human": True, "reason": PAGE_TIMEOUT}


async def page_call(awaitable) -> bool:
    """False when a Playwright call times out or fails. AssertionError (test doubles) still raises."""
    try:
        await awaitable
    except AssertionError:
        raise
    except Exception:
        return False
    return True


async def _click(locator) -> bool:
    """False when the click does not land. A Playwright timeout must not crash the job."""
    try:
        await locator.click()
    except AssertionError:
        raise
    except Exception:
        return False
    return True


def _next_control(page, scope: str):
    return page.locator(scope).locator(_NEXT_TAGS).filter(has_text=_NEXT).last


async def _press_next(page, scope: str) -> bool:
    """Scroll the step's "Siguiente" into view and click it. False when it does not land."""
    control = _next_control(page, scope)
    try:
        await control.scroll_into_view_if_needed()
    except AssertionError:
        raise
    except Exception:
        pass
    return await _click(control)


async def _visible(locator, timeout_ms: int) -> bool:
    # Playwright's TimeoutError is not the builtin, so a timeout and a missing
    # node both arrive as Exception. AssertionError is the test double refusing
    # to touch the card, and that refusal has to reach the test.
    try:
        await locator.wait_for(state="visible", timeout=timeout_ms)
    except AssertionError:
        raise
    except Exception:
        return False
    return True


async def _text(locator) -> str:
    try:
        value = await locator.inner_text()
    except AssertionError:
        raise
    except Exception:
        return ""
    return value if isinstance(value, str) else ""


async def _value(locator) -> str:
    try:
        value = await locator.input_value()
    except AssertionError:
        raise
    except Exception:
        return ""
    return value if isinstance(value, str) else ""


async def _index(locator):
    try:
        return await locator.evaluate("el => el.selectedIndex")
    except AssertionError:
        raise
    except Exception:
        return None


async def _slot_filled(page) -> bool:
    if not (await _value(page.locator("#datepicker"))).strip():
        return False
    slot = await _index(page.locator("#datepickerRangoHorario"))
    return isinstance(slot, int) and not isinstance(slot, bool) and slot >= 0


async def caja_slot_ready(page) -> bool:
    """True when /caja/ shows a date and a slot. Reads nothing when the picker is absent."""
    try:
        present = await page.locator("#datepicker").count()
    except AssertionError:
        raise
    except Exception:
        return False
    if not present:
        return False
    return await _slot_filled(page)


_CONTROL_LIMIT = 15
_CONTROL_CHARS = 30


async def _log_entrega_controls(page) -> None:
    """Print the visible control names of the delivery step and the summary. Never the card block."""
    names = []
    for scope in ("delivery-way", "purchase-summary"):
        try:
            texts = await page.locator(scope).locator("a:visible, button:visible").all_inner_texts()
        except AssertionError:
            raise
        except Exception:
            continue
        for text in texts:
            name = " ".join(str(text or "").split())[:_CONTROL_CHARS]
            if name and len(names) < _CONTROL_LIMIT:
                names.append(name)
    print(f"caja controls={names}", flush=True)


async def _entrega_timeout(page) -> dict:
    await _log_entrega_controls(page)
    return _stop("caja_step_timeout", step="entrega")


async def _step_timeout(page, step: str) -> dict:
    """A later step stopped. Log how many step controls are on screen, never their text."""
    try:
        count = await page.locator(_STEP_SCOPE).locator(_NEXT_TAGS).filter(has_text=_NEXT).count()
    except AssertionError:
        raise
    except Exception:
        count = "?"
    print(f"caja step={step} next={count}", flush=True)
    return _stop("caja_step_timeout", step=step)


async def advance_to_cvv(page, fulfillment: str, *, resume: bool = False) -> dict:
    """Walk FORMA DE ENTREGA, payment and installments. Stop when the code is on screen.

    `resume` is a rerun after a person worked a stop. If they reached the
    code, the page is left as it is: a reload would undo their steps.
    """
    if resume and await _visible(page.locator("#securityCodeField"), _RESUME_MS):
        return {"ok": True, "at": "cvv"}
    if not await page_call(page.goto(_CAJA_URL, wait_until="domcontentloaded")):
        return page_timeout()
    if not await _visible(page.locator("app-cuantica-checkout-main"), _MAIN_MS):
        return _stop("caja_step_timeout", step="entrega")

    # Step text comes only from delivery-way. The card block is never read.
    expected = _MODE.get(fulfillment)
    if expected is None or expected not in await _text(page.locator("delivery-way")):
        return _stop("caja_mode_mismatch")

    wait = getattr(page, "wait_for_timeout", None)
    for attempt in range(_SLOT_TRIES):
        if attempt and callable(wait):
            await wait(1000)
        if await _slot_filled(page):
            break
    else:
        return _stop("caja_slot_missing")

    if not await _press_next(page, _ENTREGA_SCOPE):
        return await _entrega_timeout(page)

    forp = page.locator("input[name=forp]")
    if not await _visible(forp.first, _STEP_MS):
        # No radio at all is a missing saved card. A radio that stays hidden
        # is the payment step timing out.
        try:
            present = await forp.count()
        except AssertionError:
            raise
        except Exception:
            present = 0
        if not present:
            return _stop("caja_card_missing")
        return await _step_timeout(page, "pago")

    try:
        chosen = await page.locator("input[name=forp]:checked").count()
    except AssertionError:
        raise
    except Exception:
        chosen = 0
    if not chosen and not await _click(forp.first):
        return await _step_timeout(page, "pago")

    if not await _press_next(page, _STEP_SCOPE):
        return await _step_timeout(page, "pago")

    cuotas = page.locator("app-payment-plan-info select")
    if not await _visible(cuotas, _STEP_MS):
        return await _step_timeout(page, "cuotas")
    current = await _index(cuotas)
    if not isinstance(current, int) or isinstance(current, bool):
        return await _step_timeout(page, "cuotas")
    if current != 0:
        try:
            await cuotas.select_option(index=0)
        except AssertionError:
            raise
        except Exception:
            return await _step_timeout(page, "cuotas")

    if not await _press_next(page, _STEP_SCOPE):
        return await _step_timeout(page, "cuotas")

    if not await _visible(page.locator("#securityCodeField"), _STEP_MS):
        return _stop("caja_step_timeout", step="cvv")
    return {"ok": True, "at": "cvv"}
