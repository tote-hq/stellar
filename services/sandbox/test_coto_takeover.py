"""Taking control cancels the running phase. Handing it back runs that phase again.

Payment is the exception: a resume never presses pay a second time.
"""

import asyncio
import time
import unittest

from coto_real import OPERATOR_WAIT_MS, run_coto_real

LABEL = "Control tomado por un operador"


def _job():
    return {
        "job_id": "job1",
        "mode": "coto_real",
        "status": "running",
        "items": [{"sku": "1", "name": "Leche", "quantity": 1}],
        "delivery": {"postalCode": "1425", "street": "Calle", "city": "CABA"},
    }


class _Ok:
    """Phases that finish immediately. classify stays on the takeover screen."""

    async def login(self):
        return {"ok": True}

    async def delivery(self, _address):
        return {"ok": True}

    async def empty_cart(self):
        return {"ok": True}

    async def shop(self, _items):
        return {"ok": True}

    async def checkout(self):
        return {"ok": True}

    async def payment(self):
        return {"placed": "C-100"}

    async def poll(self, _where=None):
        return {"waiting": True}

    async def classify(self):
        return "takeover"


class _SlowShop(_Ok):
    def __init__(self, job):
        self.job = job
        self.shop_calls = 0
        self.cancelled = False
        self.cancel_s = None

    async def shop(self, _items):
        self.shop_calls += 1
        if self.shop_calls > 1:
            return {"ok": True}
        started = time.monotonic()

        async def arm():
            await asyncio.sleep(0.3)
            self.job["takeover_requested"] = True

        asyncio.create_task(arm())
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            self.cancelled = True
            self.cancel_s = time.monotonic() - started
            raise
        return {"ok": True}


class _Pay(_Ok):
    def __init__(self, job):
        self.job = job
        self.entries = 0
        self.presses = 0
        self.presses_after_resume = 0
        self.resumed = False
        self.cancelled = False

    async def press_pay(self):
        self.presses += 1
        if self.resumed:
            self.presses_after_resume += 1

    async def payment(self):
        self.entries += 1
        if self.entries > 1:
            await self.press_pay()
            return {"ok": True}
        await self.press_pay()

        async def arm():
            await asyncio.sleep(0.3)
            self.job["takeover_requested"] = True

        asyncio.create_task(arm())
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            self.cancelled = True
            raise
        return {"placed": "C-1"}


class _AlreadyHuman:
    async def login(self):
        return {"needs_human": True}

    async def poll(self, _where=None):
        return {"waiting": True}

    async def classify(self):
        return "captcha"


def _run(driver, job, sleep, logs, clock):
    return asyncio.run(run_coto_real(
        job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=logs.append,
        token="tok", origin="https://sandbox.example",
    ))


class TakeoverTest(unittest.TestCase):
    def test_takeover_during_shop_cancels_and_handback_reruns(self):
        job = _job()
        driver = _SlowShop(job)
        logs = []
        clock = {"t": 0}
        seen = {}

        async def sleep(_seconds):
            if job.get("phase") == "needs_human" and "kind" not in seen:
                challenge = job.get("challenge") or {}
                seen["kind"] = challenge.get("kind")
                seen["label"] = challenge.get("label")
                seen["phase"] = job.get("phase")
                seen["flag"] = job.get("takeover_requested")
                job["resume_requested"] = True
            clock["t"] += 1_000

        out = _run(driver, job, sleep, logs, clock)
        self.assertTrue(driver.cancelled)
        self.assertLess(driver.cancel_s, 1.0)
        self.assertEqual(seen["phase"], "needs_human")
        self.assertEqual(seen["kind"], "takeover")
        self.assertEqual(seen["label"], LABEL)
        self.assertFalse(seen["flag"])
        self.assertFalse(job.get("takeover_requested"))
        self.assertIn("phase=shop code=takeover", logs)
        self.assertIn("phase=shop code=handback", logs)
        self.assertEqual(driver.shop_calls, 2)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["store_order_id"], "C-100")

    def test_takeover_during_payment_does_not_press_pay_on_resume(self):
        job = _job()
        driver = _Pay(job)
        logs = []
        clock = {"t": 0}

        async def sleep(_seconds):
            if job.get("phase") == "needs_human" and not driver.resumed:
                driver.resumed = True
                job["resume_requested"] = True
                clock["t"] += 1_000
                return
            clock["t"] += OPERATOR_WAIT_MS + 1

        out = _run(driver, job, sleep, logs, clock)
        self.assertTrue(driver.cancelled)
        self.assertEqual(driver.entries, 1)
        self.assertEqual(driver.presses_after_resume, 0)
        self.assertFalse(job.get("takeover_requested"))
        self.assertIn("phase=payment code=takeover", logs)
        self.assertFalse(any("code=handback" in line for line in logs))
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_no_takeover_leaves_the_phase_result_unchanged(self):
        job = _job()
        driver = _Ok()
        logs = []
        calls = []

        async def shop(items):
            calls.append("shop")
            return {"ok": True}

        async def delivery(address):
            calls.append("delivery")
            return {"ok": True}

        driver.shop = shop
        driver.delivery = delivery
        out = _run(driver, job, lambda _seconds: _asleep(), logs, {"t": 0})
        self.assertEqual(logs, [])
        self.assertLess(calls.index("delivery"), calls.index("shop"))
        self.assertEqual(calls.count("shop"), 1)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["phase"], "placed")
        self.assertEqual(out["result"]["payment"], "placed")
        self.assertEqual(out["result"]["store_order_id"], "C-100")
        self.assertIsNone(out["result"]["code"])
        self.assertNotIn("takeover_requested", job)

    def test_takeover_while_already_needs_human_changes_nothing(self):
        job = _job()
        driver = _AlreadyHuman()
        logs = []
        clock = {"t": 0}
        snap = {}

        async def sleep(_seconds):
            snap["n"] = snap.get("n", 0) + 1
            if snap["n"] == 1:
                challenge = job["challenge"]
                snap["id"] = challenge["id"]
                snap["kind"] = challenge["kind"]
                snap["label"] = challenge["label"]
                snap["phase"] = job["phase"]
                job["takeover_requested"] = True
                clock["t"] += 1_000
                return
            if snap["n"] == 2:
                snap["flag"] = job.get("takeover_requested")
                snap["id_after"] = job["challenge"]["id"]
                snap["kind_after"] = job["challenge"]["kind"]
                snap["label_after"] = job["challenge"]["label"]
                snap["phase_after"] = job["phase"]
            clock["t"] += OPERATOR_WAIT_MS

        _run(driver, job, sleep, logs, clock)
        self.assertEqual(snap["phase"], "needs_human")
        self.assertEqual(snap["phase_after"], "needs_human")
        self.assertEqual(snap["id_after"], snap["id"])
        self.assertEqual(snap["kind"], "captcha")
        self.assertEqual(snap["kind_after"], "captcha")
        self.assertEqual(snap["label_after"], snap["label"])
        self.assertFalse(snap["flag"])
        self.assertFalse(any("code=takeover" in line for line in logs))
        self.assertFalse(any("code=handback" in line for line in logs))
        self.assertIn("phase=login code=needs_human", logs)


async def _asleep():
    return None


class _EmptyStops(_Ok):
    """empty_cart answers from a script; shop counts its calls (tote-hq/changuito-tasks#271)."""

    def __init__(self, script):
        self.script = list(script)
        self.empty_calls = 0
        self.shop_calls = 0

    async def empty_cart(self):
        self.empty_calls += 1
        if self.script:
            return self.script.pop(0)
        return {"ok": True}

    async def shop(self, _items):
        self.shop_calls += 1
        return {"ok": True}


class EmptyCartHandbackTest(unittest.TestCase):
    def _hand_back_on_empty_cart(self, script, resumes):
        job = _job()
        driver = _EmptyStops(script)
        logs = []
        clock = {"t": 0}
        state = {"resumed": 0, "seen": 0}

        async def sleep(_seconds):
            if job.get("phase") == "needs_human":
                if state["seen"] != driver.empty_calls and state["resumed"] < resumes:
                    state["seen"] = driver.empty_calls
                    state["resumed"] += 1
                    job["resume_requested"] = True
                    clock["t"] += 1_000
                    return
                if state["resumed"] >= resumes:
                    clock["t"] += OPERATOR_WAIT_MS + 1
                    return
            clock["t"] += 1_000

        out = _run(driver, job, sleep, logs, clock)
        return driver, out, logs

    def test_handback_on_empty_cart_reruns_the_empty_check(self):
        for takeover in (False, True):
            with self.subTest(takeover=takeover):
                stop = {"needs_human": True, "reason": "cart_not_empty"}
                if takeover:
                    stop = {"needs_human": True, "takeover": True}
                driver, out, logs = self._hand_back_on_empty_cart([stop, {"ok": True}], resumes=1)
                self.assertEqual(driver.empty_calls, 2)
                self.assertEqual(driver.shop_calls, 1)
                self.assertEqual(out["status"], "done")
                self.assertEqual("phase=empty_cart code=handback" in logs, takeover)

    def test_handback_with_lines_left_stops_again_and_does_not_shop(self):
        stop = {"needs_human": True, "reason": "cart_not_empty"}
        driver, out, _logs = self._hand_back_on_empty_cart([stop, dict(stop)], resumes=1)
        self.assertEqual(driver.empty_calls, 2)
        self.assertEqual(driver.shop_calls, 0)
        self.assertEqual(out["status"], "failed")
        self.assertEqual(out["phase"], "empty_cart")
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertNotEqual(out["result"]["payment"], "placed")


class _LiveAnswers(_Ok):
    """One slow phase, with the answers the live driver gives: no page is a "takeover"."""

    def __init__(self, phase, *, polled=None, code=False):
        self.slow = phase
        self.polled = polled or {"cleared": True}
        self.code = code
        self.calls = {}
        self.polls = []

    async def _step(self, name):
        self.calls[name] = self.calls.get(name, 0) + 1
        if name == self.slow and self.calls[name] == 1:
            await asyncio.sleep(30)
        return {"ok": True}

    async def login(self):
        return await self._step("login")

    async def delivery(self, _address):
        return await self._step("delivery")

    async def empty_cart(self):
        return await self._step("empty_cart")

    async def shop(self, _items):
        return await self._step("shop")

    async def checkout(self):
        return await self._step("checkout")

    async def classify(self):
        return "unknown"

    async def code_on_screen(self):
        return self.code

    async def poll(self, where=None):
        self.polls.append(where)
        return dict(self.polled)


class HeldControlTest(unittest.TestCase):
    # tote-hq/changuito-tasks#285
    PHASES = ("login", "delivery", "empty_cart", "shop", "checkout")

    def _take(self, driver, after):
        from coto_control import request_takeover

        job = _job()

        async def sleep(_seconds):
            await asyncio.sleep(0.002)

        async def go():
            run = asyncio.create_task(run_coto_real(
                job, driver, now_ms=lambda: int(time.time() * 1000), sleep=sleep, log=lambda _line: None,
            ))
            try:
                while driver.calls.get(driver.slow, 0) == 0 and not run.done():
                    await asyncio.sleep(0.005)
                self.assertEqual(request_takeover(job, "abcdef012345"), "accepted")
                while job.get("phase") != "needs_human" and not run.done():
                    await asyncio.sleep(0.005)
                await asyncio.sleep(0.05)
                return await after(job, run)
            finally:
                run.cancel()
                await asyncio.gather(run, return_exceptions=True)

        return asyncio.run(go())

    def test_oc_01_a_page_that_looks_finished_does_not_take_control_back(self):
        for phase in self.PHASES:
            with self.subTest(phase=phase):
                driver = _LiveAnswers(phase)

                async def after(job, _run_task):
                    self.assertEqual(job["phase"], "needs_human")

                self._take(driver, after)
                self.assertEqual(driver.calls[phase], 1)
                self.assertEqual(driver.polls, [])

    def test_oc_02_one_hand_back_runs_the_phase_again(self):
        from coto_control import request_handback

        for phase in self.PHASES:
            with self.subTest(phase=phase):
                driver = _LiveAnswers(phase, polled={"waiting": True})

                async def after(job, run):
                    self.assertEqual(request_handback(job, "abcdef012345"), "accepted")
                    await asyncio.wait({run}, timeout=2)
                    return run.done()

                self.assertTrue(self._take(driver, after))
                self.assertEqual(driver.calls[phase], 2)

    def test_the_card_code_moves_a_held_checkout_to_the_payment_stop(self):
        driver = _LiveAnswers("checkout", code=True)

        async def after(_job, run):
            await asyncio.wait({run}, timeout=2)
            return run.done()

        self.assertTrue(self._take(driver, after))
        self.assertEqual(driver.calls["checkout"], 2)
