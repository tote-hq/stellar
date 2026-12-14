"""A named stop is logged and stored. Any other reason is dropped."""

import asyncio
import unittest

from coto_real import OPERATOR_WAIT_MS, _read_kind, run_coto_real


class Scripted:
    def __init__(self, steps=None):
        self.steps = steps or {}
        self.calls = []

    async def _step(self, name):
        self.calls.append(name)
        return self.steps.get(name, {"ok": True})

    async def login(self):
        return await self._step("login")

    async def delivery(self, address):
        self.address = address
        return await self._step("delivery")

    async def empty_cart(self):
        return await self._step("empty_cart")

    async def shop(self, items):
        return await self._step("shop")

    async def checkout(self):
        return await self._step("checkout")

    async def payment(self):
        return await self._step("payment")

    async def poll(self, where=None):
        return {"waiting": True}

    async def classify(self):
        return "captcha"


def _run(driver, logs):
    clock = {"t": 0}
    job = {
        "job_id": "job1",
        "items": [{"sku": "1"}],
        "delivery": {"street": "Calle"},
    }
    seen = {}

    async def sleep(_seconds):
        challenge = job.get("challenge")
        if "challenge" not in seen and isinstance(challenge, dict):
            seen["challenge"] = dict(challenge)
        clock["t"] += OPERATOR_WAIT_MS + 1

    out = asyncio.run(run_coto_real(
        job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=logs.append,
        token="tok", origin="https://sandbox.example",
    ))
    return seen, out


def _open_lines(logs):
    return [line for line in logs if "code=needs_human" in line and "code=needs_human_timeout" not in line]


class StopReasonTest(unittest.TestCase):
    def test_a_named_delivery_stop_is_logged_and_stored(self):
        driver = Scripted({"delivery": {"needs_human": True, "reason": "no_branches"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(_open_lines(logs), ["phase=delivery code=needs_human reason=no_branches"])
        self.assertEqual(seen["challenge"]["reason"], "no_branches")
        self.assertEqual(seen["challenge"]["kind"], asyncio.run(_read_kind(driver)))

    def test_a_reason_outside_the_set_is_dropped(self):
        driver = Scripted({"delivery": {"needs_human": True, "reason": "x; rm -rf"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(_open_lines(logs), ["phase=delivery code=needs_human"])
        self.assertFalse(any("reason=" in line for line in logs))
        self.assertNotIn("x; rm -rf", "\n".join(logs))
        self.assertNotIn("reason", seen["challenge"])

    def test_needs_human_without_a_reason_keeps_todays_log_line(self):
        driver = Scripted({"delivery": {"needs_human": True}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(_open_lines(logs), ["phase=delivery code=needs_human"])
        self.assertNotIn("reason", seen["challenge"])

    def test_home_address_new_is_logged_and_stored(self):
        driver = Scripted({"delivery": {"needs_human": True, "reason": "home_address_new"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(_open_lines(logs), ["phase=delivery code=needs_human reason=home_address_new"])
        self.assertEqual(seen["challenge"]["reason"], "home_address_new")

    def test_delivery_api_unavailable_is_logged_and_stored(self):
        driver = Scripted({"delivery": {"needs_human": True, "reason": "delivery_api_unavailable"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=delivery code=needs_human reason=delivery_api_unavailable"],
        )
        self.assertEqual(seen["challenge"]["reason"], "delivery_api_unavailable")

    def test_cart_api_unavailable_is_logged_and_stored(self):
        driver = Scripted({"empty_cart": {"needs_human": True, "reason": "cart_api_unavailable"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=empty_cart code=needs_human reason=cart_api_unavailable"],
        )
        self.assertEqual(seen["challenge"]["reason"], "cart_api_unavailable")

    def test_cart_not_empty_is_logged_and_stored(self):
        driver = Scripted({"empty_cart": {"needs_human": True, "reason": "cart_not_empty"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=empty_cart code=needs_human reason=cart_not_empty"],
        )
        self.assertEqual(seen["challenge"]["reason"], "cart_not_empty")

    def test_line_unverified_is_logged_and_stored(self):
        driver = Scripted({"shop": {"needs_human": True, "reason": "line_unverified"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=shop code=needs_human reason=line_unverified"],
        )
        self.assertEqual(seen["challenge"]["reason"], "line_unverified")

    def test_caja_mode_mismatch_is_logged_and_stored(self):
        driver = Scripted({"checkout": {"needs_human": True, "reason": "caja_mode_mismatch"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=checkout code=needs_human reason=caja_mode_mismatch"],
        )
        self.assertEqual(seen["challenge"]["reason"], "caja_mode_mismatch")

    def test_caja_slot_missing_is_logged_and_stored(self):
        driver = Scripted({"checkout": {"needs_human": True, "reason": "caja_slot_missing"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=checkout code=needs_human reason=caja_slot_missing"],
        )
        self.assertEqual(seen["challenge"]["reason"], "caja_slot_missing")

    def test_caja_card_missing_is_logged_and_stored(self):
        driver = Scripted({"checkout": {"needs_human": True, "reason": "caja_card_missing"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=checkout code=needs_human reason=caja_card_missing"],
        )
        self.assertEqual(seen["challenge"]["reason"], "caja_card_missing")

    def test_caja_step_timeout_is_logged_and_stored(self):
        driver = Scripted({"checkout": {"needs_human": True, "reason": "caja_step_timeout"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=checkout code=needs_human reason=caja_step_timeout"],
        )
        self.assertEqual(seen["challenge"]["reason"], "caja_step_timeout")

    def test_login_unverified_is_logged_and_stored(self):
        driver = Scripted({"login": {"needs_human": True, "reason": "login_unverified"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=login code=needs_human reason=login_unverified"],
        )
        self.assertEqual(seen["challenge"]["reason"], "login_unverified")

    def test_coto_logged_out_is_logged_and_stored(self):
        driver = Scripted({"delivery": {"needs_human": True, "reason": "coto_logged_out"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(
            _open_lines(logs),
            ["phase=delivery code=needs_human reason=coto_logged_out"],
        )
        self.assertEqual(seen["challenge"]["reason"], "coto_logged_out")


class PageTimeoutStopTest(unittest.TestCase):
    # tote-hq/changuito-tasks#272
    def test_page_timeout_is_a_named_stop(self):
        driver = Scripted({"shop": {"needs_human": True, "reason": "page_timeout"}})
        logs = []
        seen, _out = _run(driver, logs)
        self.assertEqual(_open_lines(logs), ["phase=shop code=needs_human reason=page_timeout"])
        self.assertEqual(seen["challenge"]["reason"], "page_timeout")
