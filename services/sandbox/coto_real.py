"""Coto real checkout on the sandbox.

Phases are login, delivery, empty cart, shop, checkout, payment.
Delivery runs before shop. Payment uses the card saved on the Coto account.
This module does not read or send a card number. It does not build or log
a viewer URL.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import secrets
import time
from typing import Awaitable, Callable

import alerts
import manual_finish
from coto_control import held_by_person, request_handback

POLL_S = 1.0
# How often a running phase looks for an operator takeover, and how long a
# cancelled phase is given to stop. The watch is what makes "Tomar control"
# land within about a second.
TAKEOVER_POLL_S = 0.2
TAKEOVER_CANCEL_S = 2.0
# A bank-app approval has nothing to type. The page is re-read on this cadence.
BANK_PUSH_POLL_S = 3.0
NEEDS_HUMAN_MS = 60_000
NEEDS_SHOPPER_MS = 600_000
# A screen challenge waits for the job's operator_wait_ms, or half an hour.
# A viewer look does not extend it.
OPERATOR_WAIT_MS = 30 * 60_000
# Fetch-to-connect only. How long the screen stays up is the socket, not this window.
SCREEN_TICKET_MS = 60_000
HIDDEN_RESULT = {"admin_viewer_url", "viewerUrl", "adminViewerUrl", "ticket", "street", "pan", "password", "cvv"}
_CHALLENGE_KINDS = {"otp", "bank_push", "captcha", "card", "question", "unknown", "takeover"}
_CHALLENGE_LABELS = {
    "otp": "Ingresá el código que te envió el banco.",
    "bank_push": "Aprobá el pago en la app de tu banco.",
    "captcha": "Resolvé la verificación en la página de la tienda.",
    "card": "Completá la tarjeta en la pantalla de la tienda.",
    "unknown": "Hace falta una persona para continuar el pago.",
    "takeover": "Control tomado por un operador",
}
# Operator copy for a named stop, where the stop says more than its kind.
# login_captcha: the sandbox already filled the form from the account's own
# variables, so the operator never needs the password.
_STOP_REASON_LABELS = {
    "login_captcha": "Usuario y contraseña ya están completos. Resolvé la verificación y tocá Ingresar.",
}
# otp and bank_push have no screen to keep open, so five minutes is the store's
# default when the page states none. The others use the ten-minute ceiling.
_SHORT_CHALLENGE_MS = 5 * 60_000
# Attempts against one challenge id. The count is what the job stores, never the code.
OTP_ATTEMPT_LIMIT = 5
# While a challenge is open, the admin screen is only for what a person does on the page.
_SCREEN_KINDS = {"captcha", "card", "unknown", "takeover"}
_RESUME_KINDS = _SCREEN_KINDS
# Named stops a person can act on. A reason outside the set is dropped, log and field.
_STOP_REASONS = {
    "address_popup",
    "pickup_control_missing",
    "no_branches",
    "delivery_unverified",
    "save_missing",
    "home_address_new",
    "delivery_api_unavailable",
    "cart_api_unavailable",
    "cart_not_empty",
    "line_unverified",
    "product_page_missing",
    "caja_mode_mismatch",
    "caja_slot_missing",
    "caja_card_missing",
    "caja_step_timeout",
    "login_unverified",
    "login_captcha",
    "coto_logged_out",
    "page_timeout",
}
# Do not press Pay with less than this left before the escrow deadline (R7).
PAY_MIN_REMAINING_S = 30 * 60



def _ev(job, kind: str, **fields) -> None:
    """obs.event, guarded here too: a timeline row never changes the run (#278)."""
    try:
        import obs

        obs.event(job, kind, **fields)
    except Exception:
        return

def _operator_wait_ms(job) -> int:
    """The job's wait, or half an hour when the field is missing or not a positive int."""
    raw = job.get("operator_wait_ms") if isinstance(job, dict) else None
    if isinstance(raw, int) and raw > 0:
        return raw
    return OPERATOR_WAIT_MS


def _open_challenge(kind: str, now: int, *, label: str, field_ref=None, options=None, wait_ms=None) -> dict:
    wait = wait_ms if isinstance(wait_ms, int) and wait_ms > 0 else OPERATOR_WAIT_MS
    if kind in _SCREEN_KINDS:
        ttl = wait
    elif kind in ("otp", "bank_push"):
        # The store's expiry, capped by the same wait a screen uses.
        ttl = min(_SHORT_CHALLENGE_MS, wait)
    else:
        ttl = NEEDS_SHOPPER_MS
    challenge = {
        "id": secrets.token_hex(8),
        "kind": kind,
        "audience": "shopper" if kind == "question" else "operator",
        "expires_at": now + ttl,
        "label": label,
        "screenshot_url": None,
    }
    if field_ref:
        challenge["field_ref"] = field_ref
    if options is not None:
        challenge["options"] = options
    return challenge


def _public_challenge(challenge: dict) -> dict:
    shown = {
        "id": challenge.get("id"),
        "kind": challenge.get("kind"),
        "audience": challenge.get("audience"),
        "expires_at": challenge.get("expires_at"),
        "label": challenge.get("label"),
    }
    if "options" in challenge:
        shown["options"] = challenge.get("options")
    if "screenshot_url" in challenge:
        shown["screenshot_url"] = challenge.get("screenshot_url")
    return shown


def public_job(job: dict) -> dict:
    out = {k: job.get(k) for k in ("job_id", "order_id", "status", "phase", "result", "error")}
    result = out.get("result")
    if isinstance(result, dict):
        out["result"] = {k: v for k, v in result.items() if k not in HIDDEN_RESULT}
    prompt = job.get("prompt")
    if isinstance(prompt, dict) and isinstance(prompt.get("label"), str):
        out["prompt"] = {
            "label": prompt.get("label"),
            "fieldRef": prompt.get("fieldRef") or prompt.get("field_ref"),
            "options": prompt.get("options"),
        }
    challenge = job.get("challenge")
    if isinstance(challenge, dict):
        out["challenge"] = _public_challenge(challenge)
    return out


def _attempt_bucket(job: dict) -> dict:
    bucket = job.get("challenge_attempts")
    if not isinstance(bucket, dict):
        bucket = {}
        job["challenge_attempts"] = bucket
    return bucket


async def relay_otp(job, challenge_id: str, code: str, *, now_ms: int) -> str:
    """Type a one-time code into the open otp field, or refuse it.

    Returns accepted, expired, or rejected. The code stays a local: the job
    records how many attempts this challenge id has used, and nothing else.
    The timeline gets the outcome only (#278).
    """
    outcome = await _relay_otp(job, challenge_id, code, now_ms=now_ms)
    _ev(job, "operator_otp", outcome=outcome)
    return outcome


async def _relay_otp(job, challenge_id: str, code: str, *, now_ms: int) -> str:
    if not isinstance(job, dict) or not isinstance(challenge_id, str) or not challenge_id:
        return "rejected"
    if not isinstance(code, str) or re.fullmatch(r"\d{4,8}", code) is None:
        return "rejected"
    challenge = job.get("challenge")
    if not isinstance(challenge, dict):
        return "rejected"
    if job.get("status") != "running" or job.get("phase") != "needs_human":
        return "rejected"
    if challenge.get("kind") != "otp" or challenge.get("audience") != "operator":
        return "rejected"
    if challenge.get("id") != challenge_id:
        return "rejected"
    expires = challenge.get("expires_at")
    if not isinstance(expires, int) or now_ms >= expires:
        return "expired"
    bucket = _attempt_bucket(job)
    used = bucket.get(challenge_id, 0)
    if type(used) is not int or used >= OTP_ATTEMPT_LIMIT:
        return "rejected"
    from coto_live import bound_job_page, fill_otp

    page = bound_job_page(str(job.get("job_id") or ""))
    field_ref = challenge.get("field_ref")
    if page is None or not isinstance(field_ref, str):
        return "rejected"
    if not await fill_otp(page, field_ref, code):
        return "rejected"
    bucket[challenge_id] = used + 1
    return "accepted"


def request_resume(job, admin=None) -> str:
    """The hand-back under its older route name. One rule for both (#285)."""
    return request_handback(job, admin)


def _set_sealed(driver, sealed: bool) -> None:
    """A card challenge reads nothing: no text, and no shot, trace or recording."""
    targets = [driver, getattr(driver, "live", None), getattr(driver, "page", None)]
    live = getattr(driver, "live", None)
    if live is not None:
        targets.append(getattr(live, "page", None))
    for obj in targets:
        if obj is None:
            continue
        try:
            setattr(obj, "_card_sealed", sealed)
        except Exception:
            continue


Log = Callable[[str], None]
Now = Callable[[], int]
Sleep = Callable[[float], Awaitable[None]]


def phase_order_ok(phases: list[str]) -> bool:
    if "shop" not in phases:
        return True
    if "delivery" not in phases:
        return False
    return phases.index("delivery") < phases.index("shop")


# sha256(ticket) -> (job_id, expires_ms, admin). The raw ticket is never stored or logged.
# admin is 12 hex characters, or "unknown" when the open did not name one.
_SCREEN_TICKETS: dict[str, tuple[str, int, str]] = {}
_ADMIN_STAMP = re.compile(r"^[0-9a-f]{12}$")


def admin_stamp(admin) -> str:
    if isinstance(admin, str) and _ADMIN_STAMP.fullmatch(admin):
        return admin
    return "unknown"


def viewer_open(job) -> bool:
    return isinstance(job, dict) and job.get("status") == "running" and job.get("phase") == "needs_human"


def screen_open(job) -> bool:
    """The admin screen is a Coto job or a Día operator job the sandbox still holds.

    Phase does not matter. A captcha on either chain is the same ticket.
    """
    return isinstance(job, dict) and job.get("mode") in ("coto_real", "dia_operator")


def issue_screen_ticket(job, now: int, admin: str | None = None) -> str | None:
    """Single-use, job-bound ticket. A fresh one is issued on every open click.

    With no challenge open, phase does not matter. An open otp or bank_push
    has nothing to do on the screen, so it is refused.
    """
    if not screen_open(job):
        return None
    challenge = job.get("challenge")
    if isinstance(challenge, dict) and challenge.get("kind") not in _SCREEN_KINDS:
        return None
    dead = [key for key, row in _SCREEN_TICKETS.items() if row[1] <= now]
    for key in dead:
        _SCREEN_TICKETS.pop(key, None)
    token = secrets.token_urlsafe(32)
    digest = hashlib.sha256(token.encode()).hexdigest()
    _SCREEN_TICKETS[digest] = (str(job.get("job_id") or ""), now + SCREEN_TICKET_MS, admin_stamp(admin))
    return token


def screen_ticket_admin(ticket: str) -> str:
    """The admin stored with this ticket. Unknown when the ticket is not open."""
    if not isinstance(ticket, str) or not ticket:
        return "unknown"
    row = _SCREEN_TICKETS.get(hashlib.sha256(ticket.encode()).hexdigest())
    if row is None or len(row) < 3:
        return "unknown"
    return row[2]


def consume_screen_ticket(ticket: str, job_id: str, now: int) -> bool:
    digest = hashlib.sha256(ticket.encode()).hexdigest()
    row = _SCREEN_TICKETS.get(digest)
    if row is None:
        return False
    stored, exp = row[0], row[1]
    if now >= exp:
        _SCREEN_TICKETS.pop(digest, None)
        return False
    if stored != job_id:
        return False
    _SCREEN_TICKETS.pop(digest, None)
    return True


async def watch_coto_viewer(job, sleep: Sleep | None = None, now_ms: Now | None = None) -> None:
    """Renews viewer_seen while the operator still needs the screen.

    After needs_human the task stays up until the socket is cancelled or the
    job is no longer a Coto job. viewer_seen is what extends the deadline, so
    it is written only while viewer_open is true.
    """
    pause = sleep or asyncio.sleep
    clock = now_ms or (lambda: int(time.time() * 1000))
    while screen_open(job):
        if viewer_open(job):
            job["viewer_seen"] = clock()
        await pause(1)


def screen_url(job_id: str, origin: str) -> str:
    """Admin screen address. No expiry and no signature: nothing checks either."""
    return f"{origin.rstrip('/')}/viewer/?job={job_id}&part=screen"


def _fail(
    phase: str,
    code: str,
    phases: list[str],
    payment: str = "not_attempted",
    *,
    failed_line: str | None = None,
) -> dict:
    result = {
        "payment": payment,
        "store_order_id": None,
        "code": code,
        "phases": list(phases),
        "reached_payment": phase == "payment",
        "items_added": 0,
    }
    if isinstance(failed_line, str) and failed_line.strip():
        result["failed_line"] = failed_line.strip()
    return {"status": "failed", "phase": phase, "result": result}


def _placed(order_id: str, phases: list[str]) -> dict:
    return {
        "status": "done",
        "phase": "placed",
        "result": {
            "payment": "placed",
            "store_order_id": order_id,
            "code": None,
            "phases": list(phases),
            "reached_payment": True,
            "items_added": 0,
        },
    }


async def _read_kind(driver) -> str:
    classify = getattr(driver, "classify", None)
    if classify is None:
        return "unknown"
    try:
        kind = await classify()
    except Exception:
        return "unknown"
    if kind in _CHALLENGE_KINDS:
        return kind
    return "unknown"


def _human_deadline(job, start: int) -> int:
    """A screen ends at the operator wait. otp and bank_push end at the store expiry."""
    wait = _operator_wait_ms(job)
    challenge = job.get("challenge") if isinstance(job.get("challenge"), dict) else {}
    kind = challenge.get("kind")
    expires = challenge.get("expires_at")
    if kind in _SCREEN_KINDS:
        return start + wait
    ceiling = start + wait
    if isinstance(expires, int):
        return min(expires, ceiling)
    return ceiling


def _leave_challenge(job) -> None:
    job.pop("challenge", None)


def _shop_with_events(job, driver):
    """driver.shop with a line_result hook on the job's timeline (#278)."""
    try:
        driver.on_line = lambda **fields: _ev(job, "line_result", **fields)
    except Exception:
        pass
    return driver.shop(job.get("items") or [])


def _last_admin(job) -> str | None:
    """The 12-hex admin stamp on the last control entry, or None."""
    log = job.get("control_log") if isinstance(job, dict) else None
    if not isinstance(log, list) or not log or not isinstance(log[-1], dict):
        return None
    admin = log[-1].get("admin")
    return admin if isinstance(admin, str) and _ADMIN_STAMP.fullmatch(admin) else None


def _note_basket_diff(job, quote) -> None:
    """basket_diff on the timeline (#278). Observes only: never decides the pay."""
    try:
        goods = quote.get("goods_centavos") if isinstance(quote, dict) else None
        approved = job.get("approved_goods_centavos") if isinstance(job, dict) else None
        items = job.get("items") if isinstance(job, dict) else None
        count = len(items) if isinstance(items, list) else None
        if type(goods) is not int or type(approved) is not int:
            _ev(job, "basket_diff", outcome="unknown", count=count)
            return
        delta = goods - approved
        _ev(job, "basket_diff", centavos=goods, deltaCentavos=delta, count=count,
                  outcome="match" if delta == 0 else "differs")
    except Exception:
        pass


def _alert_outcome(result: dict) -> str:
    """Closing notice for a wait that is already over. It does not decide the result."""
    if result.get("cleared"):
        return "resolved"
    body = result.get("result")
    if isinstance(body, dict) and body.get("payment") == "placed":
        return "resolved"
    if isinstance(body, dict) and body.get("code") == "needs_human_timeout":
        return "timeout"
    return "failed"


async def _otp_field_ref(driver) -> str | None:
    page = getattr(driver, "page", None)
    if page is None:
        return None
    from coto_live import locate_otp_field

    try:
        ref = await locate_otp_field(page)
    except Exception:
        return None
    if isinstance(ref, str) and ref:
        return ref
    return None


async def _look(driver, where: str) -> dict:
    """One non-clicking read. Placed, declined and fail pass through."""
    polled = await driver.poll(where)
    if polled.get("placed") or polled.get("declined") or polled.get("fail"):
        return polled
    if polled.get("cleared"):
        return {"left": True}
    return {"waiting": True}


async def _code_on_screen(driver) -> bool:
    look = getattr(driver, "code_on_screen", None)
    return await look() is True if look is not None else False


async def _watch_bank(driver) -> dict:
    """Re-read a 3DS page. The live driver looks once and does not click."""
    observe = getattr(driver, "observe_bank", None)
    if observe is not None:
        return await observe()
    return await _look(driver, "payment")


async def _switch_kind(job, driver, state: dict, new_kind: str, now: int) -> None:
    """The page is a different stop. Open that challenge. Do not click."""
    field_ref = await _otp_field_ref(driver) if new_kind == "otp" else None
    job["status"] = "running"
    job["phase"] = "needs_shopper" if new_kind == "question" else "needs_human"
    job["challenge"] = _open_challenge(
        new_kind,
        now,
        label=_CHALLENGE_LABELS.get(new_kind, _CHALLENGE_LABELS["unknown"]),
        field_ref=field_ref,
        wait_ms=_operator_wait_ms(job),
    )
    state["kind"] = new_kind
    _set_sealed(driver, new_kind == "card")


def _terminal_look(job, where: str, phases, looked: dict) -> dict | None:
    """Placed, declined and fail end the wait. Anything else is not terminal."""
    if looked.get("placed"):
        _leave_challenge(job)
        return _placed(str(looked["placed"]), phases)
    if looked.get("declined"):
        _leave_challenge(job)
        return _fail("payment", "payment_declined", phases, "declined")
    if looked.get("fail"):
        _leave_challenge(job)
        return _fail(where, str(looked["fail"]), phases)
    return None


async def _apply_resume(job, driver, where: str, phases, state: dict, now_ms) -> dict | None:
    """Classify first. The same kind is looked at, and payment is never clicked again."""
    open_kind = state["kind"]
    _set_sealed(driver, False)
    new_kind = await _read_kind(driver)
    # No page reads as "takeover", and a solved captcha leaves a plain page.
    # One hand-back has to be enough for both (tote-hq/changuito-tasks#285).
    if new_kind == open_kind or (new_kind == "unknown" and (open_kind == "takeover" or where != "payment")):
        looked = await _look(driver, where)
        ended = _terminal_look(job, where, phases, looked)
        if ended is not None:
            return ended
        if where == "payment":
            _set_sealed(driver, open_kind == "card")
            return None
        _leave_challenge(job)
        return {"cleared": True}
    looked = await _look(driver, where)
    ended = _terminal_look(job, where, phases, looked)
    if ended is not None:
        return ended
    if where == "checkout" and await _code_on_screen(driver):
        # The person walked /caja to the card code. Payment opens the sealed stop.
        _leave_challenge(job)
        return {"cleared": True}
    await _switch_kind(job, driver, state, new_kind, now_ms())
    return None


def _stop_reason(result: dict) -> str | None:
    """A named stop, or nothing. A reason outside the set is dropped."""
    reason = result.get("reason")
    if reason in _STOP_REASONS:
        return reason
    return None


async def _run_phase(job, coro):
    """Run one driver phase until it finishes or an operator takes control.

    The takeover flag is read every TAKEOVER_POLL_S. When it is set, the
    phase task is cancelled and given TAKEOVER_CANCEL_S to stop. The flag
    is cleared here: control is about to be human. The returned dict is
    what ``one`` turns into a takeover challenge. A phase that finishes
    with the flag still unset returns its own result, unchanged.
    """
    task = asyncio.create_task(coro)
    try:
        while True:
            if isinstance(job, dict) and job.get("takeover_requested"):
                task.cancel()
                # wait() does not raise when the phase task itself is cancelled.
                await asyncio.wait({task}, timeout=TAKEOVER_CANCEL_S)
                job.pop("takeover_requested", None)
                return {"needs_human": True, "takeover": True}
            if task.done():
                return task.result()
            await asyncio.wait({task}, timeout=TAKEOVER_POLL_S)
    finally:
        if not task.done():
            task.cancel()


async def _human(job, driver, where: str, phases, now_ms, sleep, log, token, origin, reason=None, *, force_kind=None) -> dict:
    from coto_live import bind_job_page, unbind_job_page

    job["status"] = "running"
    job["phase"] = "needs_human"
    job["stopped_at"] = where
    start = now_ms()
    # A takeover already knows its kind. Reading the page would classify a
    # half-finished step and could log a value from it.
    if isinstance(force_kind, str) and force_kind:
        kind = force_kind
    else:
        kind = await _read_kind(driver)
    field_ref = await _otp_field_ref(driver) if kind == "otp" else None
    job["challenge"] = _open_challenge(
        kind,
        start,
        label=(_STOP_REASON_LABELS.get(reason) if isinstance(reason, str) else None) or _CHALLENGE_LABELS.get(kind, _CHALLENGE_LABELS["unknown"]),
        field_ref=field_ref,
        wait_ms=_operator_wait_ms(job),
    )
    # Stored only after the challenge exists, and only for a reason in the set.
    if reason in _STOP_REASONS:
        job["challenge"]["reason"] = reason
    if kind != "takeover":
        _ev(job, "operator_alerted", pageKind=kind, reason=reason if reason in _STOP_REASONS else None)
    page = getattr(driver, "page", None)
    job_id = str(job.get("job_id") or "")
    state = {"kind": kind}
    # Takeover means an operator is already at the screen. Alerts are a side
    # channel: a raise here must not change the wait, its timing, or its result.
    alerting = kind != "takeover"
    account_id = job.get("account_id")
    order_id = job.get("order_id")
    half_sent = False
    last_sent = False

    def _ping(build) -> None:
        if not alerting:
            return
        try:
            alerts.dispatch(build())
        except Exception:
            return

    alert_key = order_id or job.get("job_id")

    def _close(result: dict) -> dict:
        if isinstance(result, dict):
            try:
                _ev(job, "operator_outcome", outcome=_alert_outcome(result), ms=max(0, now_ms() - start))
            except Exception:
                pass
        if not alerting or not isinstance(result, dict):
            return result
        try:
            outcome = _alert_outcome(result)
            text = alerts.closed_text(account_id, order_id, outcome)
            if outcome == "resolved":
                # Sent later, and dropped if this same wait reopens first.
                alerts.defer_resolved(alert_key, text)
            else:
                alerts.reopened(alert_key)
                alerts.dispatch(text)
        except Exception:
            pass
        return result

    # A wait that reopens within the resolved delay is the same wait: no
    # second opened notice, and the pending "resuelto" is dropped.
    continuing = False
    if alerting:
        try:
            continuing = alerts.reopened(alert_key) is True
        except Exception:
            continuing = False

    try:
        if page is not None and job_id:
            bind_job_page(job_id, page)
        # R3: a card form is not read, shot, traced or recorded while it is open.
        _set_sealed(driver, kind == "card")

        def deadline() -> int:
            return _human_deadline(job, start)

        job["viewer_exp"] = deadline()
        if not continuing:
            _ping(lambda: alerts.opened_text(account_id, kind, reason, order_id, deadline()))
        if reason in _STOP_REASONS:
            log(f"phase={where} code=needs_human reason={reason}")
        else:
            log(f"phase={where} code=needs_human")
        while now_ms() < deadline():
            job["viewer_exp"] = deadline()
            interval = BANK_PUSH_POLL_S if state["kind"] == "bank_push" else POLL_S
            await sleep(interval)
            if alerting:
                try:
                    now = now_ms()
                    due_half = (not half_sent) and now - start >= (deadline() - start) / 2
                    due_last = (not last_sent) and deadline() - now <= 60_000
                except Exception:
                    due_half = False
                    due_last = False
                else:
                    if due_half:
                        half_sent = True
                        _ping(lambda: alerts.reminder_text(
                            account_id, kind, reason, order_id, deadline(), now,
                        ))
                    if due_last:
                        last_sent = True
                        _ping(lambda: alerts.reminder_text(
                            account_id, kind, reason, order_id, deadline(), now,
                        ))
            # Already human: drop a late takeover flag and leave the challenge.
            if job.pop("takeover_requested", False):
                continue
            number = job.pop("manual_order", None)
            if isinstance(number, str):
                placed = await _finish_by_hand(job, driver, number, phases, state, now_ms, sleep)
                if placed is not None:
                    return _close(placed)
                continue
            if job.pop("resume_requested", False):
                resumed = await _apply_resume(job, driver, where, phases, state, now_ms)
                _ev(
                    job,
                    "operator_resume",
                    admin=_last_admin(job),
                    outcome="continued" if resumed is None else ("cleared" if resumed.get("cleared") else "ended"),
                )
                if resumed is not None:
                    return _close(resumed)
                continue
            if state["kind"] == "card":
                continue
            if state["kind"] == "bank_push":
                observed = await _watch_bank(driver)
                if observed.get("placed"):
                    _leave_challenge(job)
                    return _close(_placed(str(observed["placed"]), phases))
                if observed.get("declined"):
                    _leave_challenge(job)
                    return _close(_fail("payment", "payment_declined", phases, "declined"))
                if observed.get("fail"):
                    _leave_challenge(job)
                    return _close(_fail(where, str(observed["fail"]), phases))
                if observed.get("left"):
                    new_kind = await _read_kind(driver)
                    if new_kind != "bank_push":
                        await _switch_kind(job, driver, state, new_kind, now_ms())
                continue
            if where not in ("checkout", "payment") and manual_finish.person_had_browser(job):
                await manual_finish.sample_cart(job, driver, now_ms())
            if held_by_person(job) and where != "payment":
                # A page that looks finished is not a hand-back: the person may
                # be in the middle of it (tote-hq/changuito-tasks#285). The card
                # code is the exception. Payment seals the screen for it, and
                # the robot does nothing more there.
                if where == "checkout" and await _code_on_screen(driver):
                    _leave_challenge(job)
                    return _close({"cleared": True})
                continue
            polled = await driver.poll(where)
            if polled.get("placed"):
                _leave_challenge(job)
                return _close(_placed(str(polled["placed"]), phases))
            if polled.get("declined"):
                _leave_challenge(job)
                return _close(_fail("payment", "payment_declined", phases, "declined"))
            if polled.get("fail"):
                _leave_challenge(job)
                return _close(_fail(where, str(polled["fail"]), phases))
            if polled.get("cleared"):
                _leave_challenge(job)
                return _close({"cleared": True})
        log(f"phase={where} code=needs_human_timeout")
        _leave_challenge(job)
        if where != "payment" and manual_finish.person_had_browser(job) and hasattr(driver, "cart_lines"):
            # A person had the browser. A refund needs proof that they bought
            # nothing (tote-hq/changuito-tasks#286).
            if not await manual_finish.nothing_bought(job, driver, where, now_ms()):
                log(f"phase={where} code=purchase_unproven")
                return _close(_unknown_result(phases, None))
        return _close(_fail(where, "needs_human_timeout", phases))
    finally:
        _set_sealed(driver, False)
        if job_id:
            unbind_job_page(job_id)


async def _finish_by_hand(job, driver, number: str, phases, state: dict, now_ms, sleep) -> dict | None:
    """The job ends as placed when the typed number holds. Otherwise the wait goes on and says why."""
    from pay_journal import open_journal

    _set_sealed(driver, False)
    try:
        outcome = await manual_finish.check(job, driver, number, sleep)
    except Exception as exc:
        print(f"manual-finish failed={type(exc).__name__}", flush=True)
        outcome = "orders_unread"
    _ev(job, "operator_finish", admin=_last_admin(job), outcome=outcome)
    if outcome != "placed":
        job["manual_state"] = outcome
        _set_sealed(driver, state["kind"] == "card")
        return None
    journal = open_journal()
    job_id = str(job.get("job_id") or "")
    journal.start(job_id, str(job.get("order_id") or ""), now_ms())
    journal.note_order(job_id, number)
    job["manual_state"] = "placed"
    _leave_challenge(job)
    return _placed(number, phases)


async def _shopper(job, driver, where, phases, now_ms, sleep, log, ask: dict) -> dict:
    job["status"] = "running"
    job["phase"] = "needs_shopper"
    field = ask.get("field_ref") or ask.get("fieldRef")
    label = ask.get("label") if isinstance(ask.get("label"), str) and ask.get("label").strip() else "Falta un dato del pedido."
    job["prompt"] = {
        "label": label,
        "fieldRef": field,
        "options": ask.get("options"),
    }
    job["challenge"] = _open_challenge(
        "question",
        now_ms(),
        label=label,
        field_ref=field,
        options=ask.get("options"),
    )
    log(f"phase={where} code=needs_shopper")
    deadline = now_ms() + NEEDS_SHOPPER_MS
    while now_ms() < deadline:
        await sleep(POLL_S)
        answer = job.get("shopper_answer")
        if (
            isinstance(answer, dict)
            and answer.get("field_ref") == field
            and isinstance(answer.get("value"), str)
            and answer["value"].strip()
        ):
            value = answer["value"].strip()
            job.pop("shopper_answer", None)
            job.pop("prompt", None)
            _leave_challenge(job)
            resumed = await driver.apply_answer(field, value)
            _ev(
                job,
                "shopper_answer",
                outcome="asked_again" if resumed.get("needs_shopper") else ("failed" if resumed.get("fail") else "applied"),
            )
            if resumed.get("needs_shopper"):
                return await _shopper(job, driver, where, phases, now_ms, sleep, log, resumed["needs_shopper"])
            if resumed.get("fail"):
                return _fail(where, str(resumed["fail"]), phases)
            return {"cleared": True, "field_ref": field, "value": value}
    log(f"phase={where} code=needs_shopper_timeout")
    _leave_challenge(job)
    return _fail(where, "needs_shopper_timeout", phases)


def _cents(value) -> int | None:
    if type(value) is not int or value < 0:
        return None
    return value


def _amount_question(store: int, approved: int) -> dict:
    return {
        "label": f"El monto en la tienda es {store} y el monto aprobado es {approved}.",
        "field_ref": "pay_total",
        "options": [{"label": "No pagar", "value": "stop"}],
    }


def _pay_decision(job, quote, now_ms: int) -> dict:
    """ok, a shopper question, or a stop that does not press Pay."""
    goods = _cents(None if not isinstance(quote, dict) else quote.get("goods_centavos"))
    shipping = _cents(None if not isinstance(quote, dict) else quote.get("shipping_centavos"))
    total = _cents(None if not isinstance(quote, dict) else quote.get("total_centavos"))
    approved = _cents(job.get("approved_goods_centavos"))
    locked = _cents(job.get("locked_total_centavos"))
    if goods is None or shipping is None or total is None or approved is None or locked is None:
        return {"stop": "not_attempted", "code": "pay_unreadable"}
    provision = _cents(job.get("shipping_provision_centavos"))
    if provision is None:
        provision = 0
    if goods != approved:
        return {"question": _amount_question(goods, approved)}
    if shipping > provision:
        return {"question": _amount_question(shipping, provision)}
    if total > locked:
        return {"question": _amount_question(total, locked)}
    cap = job.get("cap_remaining_centavos")
    if type(cap) is int and total > cap:
        return {"question": _amount_question(total, cap)}
    deadline = job.get("escrow_deadline")
    if type(deadline) is not int:
        return {"stop": "not_attempted", "code": "pay_margin"}
    if deadline - (now_ms // 1000) < PAY_MIN_REMAINING_S:
        return {"stop": "not_attempted", "code": "pay_margin"}
    return {"ok": True}


def _unknown_result(phases: list[str], found: dict | None) -> dict:
    store_id = None
    charged = None
    if isinstance(found, dict):
        raw = found.get("store_order_id")
        if isinstance(raw, str) and raw.strip():
            store_id = raw.strip()
        if type(found.get("charged_total_centavos")) is int and found["charged_total_centavos"] >= 0:
            charged = found["charged_total_centavos"]
    result = {
        "payment": "unknown",
        "store_order_id": store_id,
        "code": "payment_unknown",
        "phases": list(phases),
        "reached_payment": True,
        "items_added": 0,
    }
    if charged is not None:
        result["charged_total_centavos"] = charged
    return {"status": "failed", "phase": "payment", "result": result}


async def _read_orders_once(driver) -> dict:
    read = getattr(driver, "read_orders", None)
    if read is None:
        return {}
    try:
        raw = await read()
    except Exception:
        return {}
    return raw if isinstance(raw, dict) else {}


def _payment_of(out: dict) -> str | None:
    result = out.get("result")
    if isinstance(result, dict):
        payment = result.get("payment")
        if isinstance(payment, str):
            return payment
    return None


def _uses_pay_guard(driver) -> bool:
    """True for the live press, false when a test subclass replaces payment()."""
    if not hasattr(driver, "read_totals") or not hasattr(driver, "press_pay"):
        return False
    if "payment" not in type(driver).__dict__:
        return True
    return "press_pay" in type(driver).__dict__ or "read_totals" in type(driver).__dict__


async def _guarded_payment(job, driver, phases, now_ms, sleep, log, token, origin) -> dict:
    """R6 and R7, then one press. Anything after the press is unknown, never a second press."""
    from pay_journal import open_journal

    phases.append("payment")
    job["phase"] = "payment"
    prepare = getattr(driver, "prepare_payment", None)
    while True:
        prepared = await _run_phase(job, prepare()) if prepare is not None else {"ok": True}
        if not isinstance(prepared, dict):
            prepared = {"ok": True}
        if prepared.get("fail"):
            return _fail("payment", str(prepared["fail"]), phases, prepared.get("payment") or "not_attempted")
        if prepared.get("needs_human"):
            resumed = await _human(job, driver, "payment", phases, now_ms, sleep, log, token, origin)
            if resumed.get("cleared"):
                continue
            if _payment_of(resumed) in ("placed", "declined"):
                return resumed
            # The security code was on screen: a person may have paid in the viewer.
            # Nothing ends here as not_attempted (tote-hq/changuito-tasks#270).
            return _unknown_result(phases, await _read_orders_once(driver))
        break

    journal = open_journal()
    job_id = str(job.get("job_id") or "")
    if job.get("pay_started") or (journal is not None and journal.get(job_id)):
        found = await _read_orders_once(driver)
        if journal is not None:
            order_id = found.get("store_order_id")
            if isinstance(order_id, str) and order_id.strip():
                journal.note_order(job_id, order_id.strip())
        return _unknown_result(phases, found)

    try:
        quote = await driver.read_totals()
    except Exception:
        quote = None
    _note_basket_diff(job, quote)
    decision = _pay_decision(job, quote, now_ms())
    if decision.get("question"):
        asked = await _shopper(job, driver, "payment", phases, now_ms, sleep, log, decision["question"])
        if asked.get("status"):
            return asked
        return _fail("payment", "pay_total_changed", phases, "not_attempted")
    if decision.get("stop"):
        return _fail("payment", str(decision.get("code") or "pay_margin"), phases, "not_attempted")

    # A live run with no journal must not press: a missing file would hide the charge.
    if journal is None:
        return _fail("payment", "journal_off", phases, "not_attempted")

    # A person took control while the totals were read. Nothing awaits between
    # this check and the press, and from pay_started on a takeover is rejected.
    if job.pop("takeover_requested", False):
        resumed = await _human(job, driver, "payment", phases, now_ms, sleep, log, token, origin)
        if _payment_of(resumed) in ("placed", "declined"):
            return resumed
        return _unknown_result(phases, await _read_orders_once(driver))

    journal.start(job_id, str(job.get("order_id") or ""), now_ms())
    job["pay_started"] = True

    async def unknown_after() -> dict:
        found = await _read_orders_once(driver)
        order_id = found.get("store_order_id")
        if isinstance(order_id, str) and order_id.strip():
            journal.note_order(job_id, order_id.strip())
        return _unknown_result(phases, found)

    try:
        pressed = await driver.press_pay()
        if not isinstance(pressed, dict):
            pressed = {}
        if pressed.get("placed"):
            # Kept so the same number cannot close another job by hand.
            # A failed note must not turn a placed order into an unknown one.
            try:
                journal.note_order(job_id, str(pressed["placed"]))
            except Exception:
                pass
            out = _placed(str(pressed["placed"]), phases)
            charged = pressed.get("charged_total_centavos")
            if type(charged) is int and charged >= 0:
                out["result"]["charged_total_centavos"] = charged
            return out
        if pressed.get("declined"):
            return _fail("payment", "payment_declined", phases, "declined")
        if pressed.get("needs_human"):
            resumed = await _human(job, driver, "payment", phases, now_ms, sleep, log, token, origin)
            if _payment_of(resumed) in ("placed", "declined"):
                return resumed
            return await unknown_after()
        return await unknown_after()
    except Exception:
        return await unknown_after()


async def run_coto_real(job, driver, *, now_ms: Now, sleep: Sleep, log: Log,
                         token: str = "", origin: str = "https://sandbox.local") -> dict:
    phases: list[str] = []

    def emit(out: dict) -> dict:
        code = (out.get("result") or {}).get("code")
        if code:
            log(f"phase={out.get('phase')} code={code}")
        return out

    async def one(name: str, result: dict) -> dict | None:
        phases.append(name)
        job["phase"] = name
        if result.get("fail"):
            line = result.get("line") if name == "shop" else None
            return _fail(
                name,
                str(result["fail"]),
                phases,
                failed_line=line if isinstance(line, str) else None,
            )
        if result.get("needs_human"):
            stopped = bool(result.get("takeover"))
            if stopped:
                log(f"phase={name} code=takeover")
            resumed = await _human(
                job, driver, name, phases, now_ms, sleep, log, token, origin,
                _stop_reason(result),
                force_kind="takeover" if stopped else None,
            )
            if resumed.get("cleared"):
                # The phase runs once more. Payment is not in this list:
                # a resume there never clicks pay again.
                if name == "shop":
                    if stopped:
                        log(f"phase={name} code=handback")
                    return await one("shop", await _run_phase(job, _shop_with_events(job, driver)))
                if name == "login":
                    if stopped:
                        log(f"phase={name} code=handback")
                    return await one("login", await _run_phase(job, driver.login()))
                if name == "delivery":
                    payload = job.get("_delivery_input")
                    if stopped:
                        log(f"phase={name} code=handback")
                    return await one(
                        "delivery",
                        await _run_phase(job, driver.delivery(payload if isinstance(payload, dict) else {})),
                    )
                if name == "checkout":
                    if stopped:
                        log(f"phase={name} code=handback")
                    return await one("checkout", await _run_phase(job, driver.checkout()))
                if name == "empty_cart":
                    # A hand-back is not proof the cart is empty: check again before shop.
                    if stopped:
                        log(f"phase={name} code=handback")
                    return await one("empty_cart", await _run_phase(job, driver.empty_cart()))
                return None
            return resumed
        if result.get("needs_shopper"):
            resumed = await _shopper(job, driver, name, phases, now_ms, sleep, log, result["needs_shopper"])
            if not resumed.get("cleared"):
                return resumed
            if name == "delivery":
                payload = job.get("_delivery_input")
                if isinstance(payload, dict) and resumed.get("field_ref"):
                    payload[str(resumed["field_ref"])] = resumed.get("value")
                return await one(
                    "delivery",
                    await _run_phase(job, driver.delivery(payload if isinstance(payload, dict) else {})),
                )
            return None
        if result.get("placed"):
            return _placed(str(result["placed"]), phases)
        if result.get("declined"):
            return _fail(name, "payment_declined", phases, "declined")
        return None

    login = await one("login", await _run_phase(job, driver.login()))
    if login:
        return emit(login)
    delivery_input = dict(job.get("delivery") or {})
    if not str(delivery_input.get("city") or "").strip() and str(job.get("city") or "").strip():
        delivery_input["city"] = str(job.get("city")).strip()
    delivery_input["fulfillment"] = job.get("fulfillment") or delivery_input.get("fulfillment") or "home"
    job["_delivery_input"] = delivery_input
    delivery = await one("delivery", await _run_phase(job, driver.delivery(delivery_input)))
    if delivery:
        return emit(delivery)
    emptied = await one("empty_cart", await _run_phase(job, driver.empty_cart()))
    if emptied:
        return emit(emptied)
    if not phase_order_ok(phases + ["shop"]):
        phases.append("shop")
        return emit(_fail("shop", "phase_order", phases))
    shopped = await one("shop", await _run_phase(job, _shop_with_events(job, driver)))
    if shopped:
        return emit(shopped)
    checked = await one("checkout", await _run_phase(job, driver.checkout()))
    if checked:
        return emit(checked)
    # The live driver reads the pay page and presses once. A subclass that
    # scripts payment() (the phase tests) keeps that call.
    if _uses_pay_guard(driver):
        return emit(await _guarded_payment(job, driver, phases, now_ms, sleep, log, token, origin))
    paid = await one("payment", await _run_phase(job, driver.payment()))
    if paid:
        return emit(paid)
    return emit(_fail("payment", "payment_failed", phases))


def canonical_account_id(raw) -> str:
    """An empty id is coto-1. Every id reads OPERATOR_<ID>_*, so coto-1 is OPERATOR_COTO_1_*."""
    text = str(raw or "").strip().lower()
    return text or "coto-1"


def _token(account_id: str) -> str:
    return account_id.upper().replace("-", "_")


def _coto_pair(account_id: str, env) -> tuple[str, str]:
    """(user, password) for one account, from OPERATOR_<ID>_* only."""
    token = _token(account_id)
    return env.get(f"OPERATOR_{token}_USER") or "", env.get(f"OPERATOR_{token}_PASSWORD") or ""


def credentials_for(account_id, env=None) -> tuple[str, str, str]:
    """Return (account id, user, password). The user is never logged."""
    env = os.environ if env is None else env
    aid = canonical_account_id(account_id)
    user, password = _coto_pair(aid, env)
    return aid, user, password


def _credential_gate(account_id: str, kind: str) -> str:
    token = _token(account_id)
    return f"OPERATOR_{token}_USER" if kind == "user" else f"OPERATOR_{token}_PASSWORD"


def reported_account_ids(env=None) -> list[str]:
    """Ids that have both a user and a password set. Values are not returned."""
    env = os.environ if env is None else env
    found: list[str] = []
    for key, value in env.items():
        if not key.startswith("OPERATOR_") or not key.endswith("_USER"):
            continue
        token = key[len("OPERATOR_") : -len("_USER")]
        if not token or not re.fullmatch(r"[A-Z0-9_]+", token):
            continue
        secret = (env.get(f"OPERATOR_{token}_PASSWORD") or "").strip()
        if str(value or "").strip() and secret:
            found.append(token.lower().replace("_", "-"))
    # coto-1 first, the rest sorted, each once.
    return sorted(set(found), key=lambda item: (item != "coto-1", item))


def _crash_line(exc: BaseException) -> str:
    """Class and innermost frame only. The message can carry page text or values."""
    tb = exc.__traceback__
    where = "unknown"
    while tb is not None:
        frame = tb.tb_frame
        where = f"{os.path.basename(frame.f_code.co_filename)}:{tb.tb_lineno} in {frame.f_code.co_name}"
        tb = tb.tb_next
    return f"coto-pay crash={type(exc).__name__} at={where}"


async def coto_real_worker(job: dict) -> None:
    """Railway entry. Live browser only when COTO_REAL_LIVE=1. Otherwise the lock is refunded."""
    env = os.environ
    account_id, user, password = credentials_for(job.get("account_id"), env)
    # The id is safe to log. The login value is not.
    print(f"coto-pay account={account_id}", flush=True)
    try:
        blocked = False
        if env.get("COTO_REAL_LIVE") != "1":
            print("coto-pay gate=COTO_REAL_LIVE", flush=True)
            blocked = True
        if not user:
            print(f"coto-pay gate={_credential_gate(account_id, 'user')}", flush=True)
            blocked = True
        if not password:
            print(f"coto-pay gate={_credential_gate(account_id, 'password')}", flush=True)
            blocked = True
        if blocked:
            job.update(**_fail("login", "ops_unavailable", []))
            return
        from coto_live import run_live

        out = await run_live(
            job,
            user=user,
            password=password,
            token=env.get("SANDBOX_TOKEN") or "",
            origin=env.get("SANDBOX_PUBLIC_URL") or "https://sandbox.local",
        )
        job.update(status=out["status"], phase=out["phase"], result=out["result"])
    except Exception as exc:
        print(_crash_line(exc), flush=True)
        print("phase=login code=ops_unavailable", flush=True)
        job.update(**_fail(job.get("phase") or "login", "ops_unavailable", []))
    finally:
        job.pop("delivery", None)
        job.pop("_delivery_input", None)
        job.pop("card", None)
        from coto_live import unbind_job_page

        unbind_job_page(str(job.get("job_id") or ""))
