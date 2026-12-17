"""A person ends a stopped Coto purchase by hand (tote-hq/changuito-tasks#286).

Two questions, and both fail towards keeping the money where it is:

- Did the purchase happen? ``check`` accepts the order number a person typed
  only when Coto shows it, the cart is empty, and no other job used it.
- Did it not happen? ``nothing_bought`` is the proof a refund needs once a
  person had the browser. Not knowing is not proof.

The number is never logged.
"""
from __future__ import annotations

import asyncio
import re

from coto_control import _claimant, control_state

NUMBER = re.compile(r"[0-9]{5,20}")
# Reasons a number is refused. The order page has one sentence for each.
REFUSALS = frozenset({"open_screen", "used", "cart_full", "cart_unread", "not_found", "orders_unread", "journal_off"})
_CART_TRIES = 5
# A cart cannot be filled, paid and emptied between two reads this far apart.
SAMPLE_MS = 10_000
_MAX_GAP_MS = 60_000
_READ_S = 5.0


def request_finish(job, number, admin=None) -> str:
    """Ask the worker to check a purchase made by hand. Accepted or rejected."""
    if not isinstance(job, dict) or control_state(job) != "human" or job.get("phase") != "needs_human":
        return "rejected"
    if not isinstance(number, str) or NUMBER.fullmatch(number) is None:
        return "rejected"
    holder = _claimant(job)
    if holder and holder != admin:
        return "rejected"
    job["manual_order"] = number
    job["manual_state"] = "checking"
    return "accepted"


def finish_view(job) -> dict:
    """What the order page needs to guide a person. Never the number."""
    if not isinstance(job, dict) or job.get("mode") != "coto_real":
        return {"step": None, "finish": None, "limit_centavos": None}
    goods, shipping = job.get("approved_goods_centavos"), job.get("shipping_provision_centavos")
    limit = goods + (shipping if type(shipping) is int else 0) if type(goods) is int else None
    return {"step": job.get("stopped_at"), "finish": job.get("manual_state"), "limit_centavos": limit}


def number_in(text, number: str) -> bool:
    """True when the whole number is in the text, not a piece of a longer one."""
    return bool(isinstance(text, str) and re.search(rf"(?<![0-9]){re.escape(number)}(?![0-9])", text))


async def _cart_lines(driver) -> int | None:
    read = getattr(driver, "cart_lines", None)
    if read is None:
        return None
    try:
        count = await asyncio.wait_for(read(), _READ_S)
    except Exception:
        return None
    return count if type(count) is int and count >= 0 else None


async def check(job, driver, number: str, sleep) -> str:
    """``placed``, or the reason the number was refused. The page moves only for the last look."""
    from pay_journal import open_journal

    if await driver.classify() != "unknown":
        # A card form, a code or an approval is still open: leaving the page could lose a payment.
        return "open_screen"
    journal = open_journal()
    if journal is None:
        return "journal_off"
    job_id = str(job.get("job_id") or "")
    if journal.used_by_another(number, job_id):
        return "used"
    lines = None
    for attempt in range(_CART_TRIES):
        if attempt:
            await sleep(1.0)
        lines = await _cart_lines(driver)
        if lines == 0:
            break
    if lines != 0:
        return "cart_unread" if lines is None else "cart_full"
    found = await driver.find_order(number)
    if found is not True:
        return "orders_unread" if found is None else "not_found"
    return "placed"


async def sample_cart(job, driver, now: int) -> None:
    """One quiet cart read while a person has the browser, before the checkout."""
    seen = job.get("manual_cart")
    if not isinstance(seen, dict):
        seen = {"since": now, "read_at": None, "lines": False, "gap": 0}
        job["manual_cart"] = seen
    last = seen["read_at"]
    if last is not None and now - last < SAMPLE_MS:
        return
    lines = await _cart_lines(driver)
    if lines is None:
        return
    seen["gap"] = max(seen["gap"], now - (seen["since"] if last is None else last))
    seen["read_at"] = now
    seen["lines"] = seen["lines"] or lines > 0


def person_had_browser(job) -> bool:
    """True once a person could have bought: they took control, used the screen, or said so.

    A stop nobody took is open to the newest viewer, so the log is not enough.
    """
    if job.get("person_input") or job.get("manual_state"):
        return True
    log = job.get("control_log")
    return isinstance(log, list) and any(isinstance(row, dict) and row.get("to") == "human" for row in log)


async def nothing_bought(job, driver, where: str, now: int) -> bool:
    """Proof that the hold did not end in a purchase. A purchase empties the cart."""
    if job.get("manual_state"):
        # Someone said they bought it. A refusal is not proof that they did not.
        return False
    lines = await _cart_lines(driver)
    if lines is None:
        return False
    if lines > 0:
        return True
    if where == "checkout":
        return False
    seen = job.get("manual_cart")
    if not isinstance(seen, dict) or seen["read_at"] is None or seen["lines"]:
        return False
    return max(seen["gap"], now - seen["read_at"]) <= _MAX_GAP_MS
