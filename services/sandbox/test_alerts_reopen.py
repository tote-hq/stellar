"""A resume that reopens the same wait sends no "resuelto" and no second opened notice."""

import asyncio
import unittest
from unittest.mock import patch

import alerts
import coto_real

START = 1_700_000_000_000
WAIT_MS = 10 * 60_000
PAST = START + WAIT_MS + 1


class _Driver:
    def __init__(self, polls):
        self.polls = list(polls)

    async def classify(self):
        return "captcha"

    async def poll(self, where=None):
        if not self.polls:
            return {"waiting": True}
        step = self.polls.pop(0)
        if "advance" in step:
            self.clock["t"] = step["advance"]
        return step["result"]


async def _sleep(_seconds):
    return None


def _job():
    return {"job_id": "job-reopen-1", "account_id": "coto-1", "order_id": "abcdef99", "operator_wait_ms": WAIT_MS}


async def _wait(polls, clock):
    driver = _Driver(polls)
    driver.clock = clock
    return await coto_real._human(
        _job(), driver, "login", ["login"], lambda: clock["t"], _sleep,
        lambda _line: None, "tok", "https://sandbox.example", "login_unverified",
    )


class DeferTest(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        alerts._PENDING_RESOLVED.clear()

    async def test_defer_resolved_sends_after_delay(self):
        sent = []
        with patch("alerts.dispatch", sent.append):
            alerts.defer_resolved("o1", "done", delay_s=0.01)
            self.assertEqual(sent, [])
            await asyncio.sleep(0.05)
        self.assertEqual(sent, ["done"])
        self.assertNotIn("o1", alerts._PENDING_RESOLVED)

    async def test_reopened_cancels_pending_and_returns_true(self):
        sent = []
        with patch("alerts.dispatch", sent.append):
            alerts.defer_resolved("o1", "done", delay_s=0.01)
            self.assertTrue(alerts.reopened("o1"))
            await asyncio.sleep(0.05)
        self.assertEqual(sent, [])

    async def test_reopened_false_when_nothing_pending(self):
        self.assertFalse(alerts.reopened("nothing"))

    async def test_second_defer_replaces_the_first(self):
        sent = []
        with patch("alerts.dispatch", sent.append):
            alerts.defer_resolved("o1", "first", delay_s=0.01)
            alerts.defer_resolved("o1", "second", delay_s=0.01)
            await asyncio.sleep(0.05)
        self.assertEqual(sent, ["second"])


class NoLoopTest(unittest.TestCase):
    def test_defer_without_loop_sends_now(self):
        sent = []
        with patch("alerts.dispatch", sent.append):
            alerts.defer_resolved("o2", "now")
        self.assertEqual(sent, ["now"])


class HumanReopenTest(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        alerts._PENDING_RESOLVED.clear()

    async def test_human_reopen_within_window_sends_no_resolved_and_no_second_opened(self):
        sent = []
        clock = {"t": START}
        with patch("alerts.dispatch", sent.append), patch("alerts.RESOLVED_DELAY_S", 0.05):
            first = await _wait([{"result": {"cleared": True}}], clock)
            second = await _wait([{"result": {"cleared": True}}], clock)
            # The second wait's resolved is still pending; nothing else was sent.
            opened = [t for t in sent if t.startswith("⚠️")]
            resolved = [t for t in sent if t.startswith("✅")]
            self.assertEqual(len(opened), 1)
            self.assertEqual(resolved, [])
            alerts.reopened("abcdef99")
        self.assertEqual(first, {"cleared": True})
        self.assertEqual(second, {"cleared": True})

    async def test_human_resolved_sent_when_no_reopen(self):
        sent = []
        clock = {"t": START}
        with patch("alerts.dispatch", sent.append), patch("alerts.RESOLVED_DELAY_S", 0.01):
            await _wait([{"result": {"cleared": True}}], clock)
            await asyncio.sleep(0.05)
        self.assertIn("✅ Coto 1: resuelto, el pedido sigue.", sent)

    async def test_human_timeout_sends_at_once_and_cancels_pending(self):
        sent = []
        clock = {"t": START}
        with patch("alerts.dispatch", sent.append):
            await _wait([{"result": {"cleared": True}}], clock)
            out = await _wait([{"result": {"waiting": True}, "advance": PAST}], clock)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertIn("⌛ Coto 1: venció la espera. El pedido se reembolsa.", sent)
        self.assertFalse([t for t in sent if t.startswith("✅")])
        self.assertNotIn("abcdef99", alerts._PENDING_RESOLVED)

    async def test_alert_errors_do_not_change_result(self):
        clock = {"t": START}

        def boom(*_a, **_k):
            raise RuntimeError("telegram down")

        with patch("alerts.dispatch", boom), patch("alerts.defer_resolved", boom), patch("alerts.reopened", boom):
            out = await _wait([{"result": {"cleared": True}}], clock)
        self.assertEqual(out, {"cleared": True})


if __name__ == "__main__":
    unittest.main()
