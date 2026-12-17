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
_PLAN_SELECT = "app-payment-plan-info select"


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


async def _step_timeout(page, step: str, why: str = "not_shown") -> dict:
    """A later step stopped. Log its cause and how many step controls are on screen, never their text."""
    try:
        count = await page.locator(_STEP_SCOPE).locator(_NEXT_TAGS).filter(has_text=_NEXT).count()
    except AssertionError:
        raise
    except Exception:
        count = "?"
    print(f"caja step={step} next={count} why={why}", flush=True)
    return _stop("caja_step_timeout", step=step)


# The installments plan, read without the card block. `chosen` is the plan the
# shopper would see: the selected option, or the line drawn when there is no
# visible select. `at` is the select's index under app-payment-plan-info.
_PLAN_JS = r"""() => {
  const seen = (el) => el.getClientRects().length > 0;
  const tidy = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const roots = [...document.querySelectorAll('app-payment-plan-info')];
  const selects = roots.flatMap((root) => [...root.querySelectorAll('select')]);
  const picked = (list) => list.map((el) => ({
    text: tidy(el.selectedOptions[0] && el.selectedOptions[0].textContent),
    at: selects.indexOf(el),
  }));
  const shown = roots.some(seen);
  let chosen = shown ? picked(selects.filter(seen)) : [];
  if (shown && !chosen.length) {
    chosen = roots.filter(seen).flatMap((root) => root.innerText.split('\n'))
      .map(tidy).filter((line) => /^\d+ pagos? de\b/i.test(line)).map((text) => ({ text, at: -1 }));
  }
  if (shown && !chosen.length) chosen = picked(selects);
  const summary = document.querySelector('purchase-summary');
  return { roots: roots.length, selects: selects.length, shown, chosen, summary: tidy(summary && summary.innerText) };
}"""
_PLAN_TRIES = 15
_ONE_PAYMENT = re.compile(r"^1 pagos? de\b", re.I)
_PLAN_TOTAL = re.compile(r"Total:?\s*\$\s*([\d.]+(?:,\d{1,2})?)", re.I)


def _cents(raw: str) -> int:
    whole, _, part = raw.replace(".", "").partition(",")
    return int(whole or 0) * 100 + int((part + "00")[:2])


def _plan_total_ok(chosen: list, summary: str) -> bool:
    """False only when the chosen plans add up to more than the summary's total: interest.

    Less is fine: the summary of a home order also holds the shipping.
    """
    plans = [_PLAN_TOTAL.search(text) for text in chosen]
    totals = _PLAN_TOTAL.findall(summary)
    if not totals or not all(plans):
        return True
    return sum(_cents(found.group(1)) for found in plans) <= _cents(totals[-1])


async def _read_plan(page) -> dict:
    read = getattr(page, "evaluate", None)
    if not callable(read):
        return {}
    try:
        plan = await read(_PLAN_JS)
    except AssertionError:
        raise
    except Exception:
        return {}
    return plan if isinstance(plan, dict) else {}


def _chosen(plan: dict) -> list:
    rows = plan.get("chosen")
    return [row for row in rows if isinstance(row, dict) and row.get("text")] if isinstance(rows, list) else []


async def _one_payment(page) -> str | None:
    """None when one payment is chosen. Otherwise the cause, for the log."""
    wait = getattr(page, "wait_for_timeout", None)
    plan: dict = {}
    for attempt in range(_PLAN_TRIES):
        if attempt and callable(wait):
            await wait(1000)
        plan = await _read_plan(page)
        if _chosen(plan):
            break
    else:
        if not plan:
            return "plan_unread"
        return f"plan_empty roots={plan.get('roots')} selects={plan.get('selects')} shown={plan.get('shown')}"
    rows = _chosen(plan)
    if any(not _ONE_PAYMENT.match(row["text"]) for row in rows):
        for row in rows:
            if _ONE_PAYMENT.match(row["text"]):
                continue
            at = row.get("at")
            if not isinstance(at, int) or at < 0:
                return "not_one_payment"
            try:
                await page.locator(_PLAN_SELECT).nth(at).select_option(index=0)
            except AssertionError:
                raise
            except Exception:
                return "select_stuck"
        plan = await _read_plan(page)
        rows = _chosen(plan)
        if not rows or any(not _ONE_PAYMENT.match(row["text"]) for row in rows):
            return "not_one_payment"
    if not _plan_total_ok([row["text"] for row in rows], str(plan.get("summary") or "")):
        return "total_differs"
    return None


async def _step_on_screen(page) -> str | None:
    """The active /caja/ step, the last one first: finished steps can stay in the page."""
    if _chosen(await _read_plan(page)):
        return "cuotas"
    if await _visible(page.locator("input[name=forp]").first, _RESUME_MS):
        return "pago"
    try:
        if await _next_control(page, _ENTREGA_SCOPE).count():
            return "entrega"
    except AssertionError:
        raise
    except Exception:
        pass
    return None


async def advance_to_cvv(page, fulfillment: str, *, resume: bool = False) -> dict:
    """Walk FORMA DE ENTREGA, payment and installments. Stop when the code is on screen.

    `resume` is a rerun after a person worked a stop. The walk goes on from the
    step they left: a reload would undo their steps (tote-hq/changuito-tasks#285).
    """
    if resume and await _visible(page.locator("#securityCodeField"), _RESUME_MS):
        return {"ok": True, "at": "cvv"}
    step = await _step_on_screen(page) if resume else None
    if step is None:
        if not await page_call(page.goto(_CAJA_URL, wait_until="domcontentloaded")):
            return page_timeout()
        step = "entrega"
    for name, walk in (("entrega", _entrega), ("pago", _pago), ("cuotas", _cuotas)):
        if step != name:
            continue
        stopped = await walk(page, fulfillment)
        if stopped is not None:
            return stopped
        step = {"entrega": "pago", "pago": "cuotas"}.get(name, "cvv")
    if not await _visible(page.locator("#securityCodeField"), _STEP_MS):
        return await _step_timeout(page, "cvv")
    return {"ok": True, "at": "cvv"}


async def _entrega(page, fulfillment: str) -> dict | None:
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
    return None


async def _pago(page, _fulfillment: str) -> dict | None:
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
        return await _step_timeout(page, "pago", "card_stuck")

    if not await _press_next(page, _STEP_SCOPE):
        return await _step_timeout(page, "pago", "next_stuck")
    return None


async def _cuotas(page, _fulfillment: str) -> dict | None:
    why = await _one_payment(page)
    if why is not None:
        return await _step_timeout(page, "cuotas", why)
    if not await _press_next(page, _STEP_SCOPE):
        return await _step_timeout(page, "cuotas", "next_stuck")
    return None
