"""Operator alerts during a needs_human wait. Dispatch is recorded, never sent."""

import asyncio
import os
import unittest
from unittest.mock import patch

import coto_real

START = 1_700_000_000_000
WAIT_MS = 10 * 60_000
HALF = START + WAIT_MS // 2
MID = START + 6 * 60_000
LAST = START + WAIT_MS - 60_000
PAST = START + WAIT_MS + 1


class _Driver:
    def __init__(self, polls):
        self.polls = list(polls)

    async def classify(self):
        return "captcha"

    async def poll(self, where=None):
        self.where = where
        if not self.polls:
            return {"waiting": True}
        step = self.polls.pop(0)
        return step["result"]


def _job():
    return {
        "job_id": "job-alert-1",
        "account_id": "coto-1",
        "order_id": "abcdef99",
        "operator_wait_ms": WAIT_MS,
    }


def _advance(clock, polls):
    """The fake clock moves when the page is read. Sleep itself does nothing."""

    class Advancing(_Driver):
        async def poll(self, where=None):
            step = self.polls.pop(0) if self.polls else {"result": {"waiting": True}}
            if "advance" in step:
                clock["t"] = step["advance"]
            self.where = where
            return step["result"]

    return Advancing(polls)


async def _sleep(_seconds):
    return None


def _run(polls, *, force_kind=None, reason="login_unverified", dispatch=None, clock_at=START):
    clock = {"t": clock_at}
    sent = []

    def record(text):
        sent.append(text)

    driver = _advance(clock, polls)
    job = _job()
    target = record if dispatch is None else dispatch
    # The resolved notice is deferred in production (test_alerts_reopen covers
    # the delay). Here it is recorded at once so the close text stays checked.
    def deferred(_key, text, delay_s=None):
        target(text)

    with patch("coto_real.alerts.dispatch", target), \
            patch("coto_real.alerts.defer_resolved", deferred), \
            patch("coto_real.alerts.reopened", lambda _key: False):
        out = asyncio.run(coto_real._human(
            job,
            driver,
            "payment",
            ["payment"],
            lambda: clock["t"],
            _sleep,
            lambda _line: None,
            "tok",
            "https://sandbox.example",
            reason,
            force_kind=force_kind,
        ))
    return out, sent


class HumanAlertsTest(unittest.TestCase):
    def test_opened_alert_sent_once_on_entry(self):
        out, sent = _run([
            {"result": {"waiting": True}, "advance": START + 1_000},
            {"result": {"waiting": True}, "advance": START + 2_000},
            {"result": {"cleared": True}},
        ])
        opened = [text for text in sent if text.startswith("⚠️")]
        self.assertEqual(len(opened), 1)
        self.assertIs(sent[0], opened[0])
        self.assertIn("⚠️ Coto 1 necesita a una persona", opened[0])
        self.assertIn("Motivo: iniciar sesión en Coto", opened[0])
        self.assertIn("Pedido: #abcdef", opened[0])
        self.assertIn("Vence:", opened[0])
        self.assertEqual(out, {"cleared": True})

    def test_half_and_last_minute_reminders_once_each(self):
        _out, sent = _run([
            {"result": {"waiting": True}, "advance": HALF},
            {"result": {"waiting": True}},
            {"result": {"waiting": True}, "advance": MID},
            {"result": {"waiting": True}, "advance": LAST},
            {"result": {"waiting": True}},
            {"result": {"cleared": True}},
        ])
        reminders = [text for text in sent if text.startswith("⏰")]
        self.assertEqual(len(reminders), 2)
        self.assertEqual(sum("Quedan 5 min" in text for text in reminders), 1)
        self.assertEqual(sum("Quedan 1 min" in text for text in reminders), 1)
        for text in reminders:
            self.assertIn("Sigue esperando: Coto 1", text)
            self.assertIn("Motivo: iniciar sesión en Coto", text)
            self.assertIn("Pedido: #abcdef", text)

    def test_timeout_sends_timeout_close(self):
        out, sent = _run([
            {"result": {"waiting": True}, "advance": PAST},
        ])
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        closes = [text for text in sent if text.startswith("⌛")]
        self.assertEqual(closes, ["⌛ Coto 1: venció la espera. El pedido se reembolsa."])

    def test_cleared_sends_resolved_close(self):
        out, sent = _run([{"result": {"cleared": True}}])
        self.assertEqual(out, {"cleared": True})
        self.assertIn("✅ Coto 1: resuelto, el pedido sigue.", sent)

    def test_placed_sends_resolved_close(self):
        out, sent = _run([{"result": {"placed": "C-100"}}])
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["payment"], "placed")
        self.assertEqual(out["result"]["store_order_id"], "C-100")
        self.assertIn("✅ Coto 1: resuelto, el pedido sigue.", sent)

    def test_fail_sends_failed_close(self):
        failed, failed_sent = _run([{"result": {"fail": "store_down"}}])
        self.assertEqual(failed["result"]["code"], "store_down")
        self.assertEqual(
            [text for text in failed_sent if text.startswith("❌")],
            ["❌ Coto 1: el pedido no siguió."],
        )
        declined, declined_sent = _run([{"result": {"declined": True}}])
        self.assertEqual(declined["result"]["payment"], "declined")
        self.assertEqual(
            [text for text in declined_sent if text.startswith("❌")],
            ["❌ Coto 1: el pedido no siguió."],
        )

    def test_takeover_sends_nothing(self):
        out, sent = _run(
            [
                {"result": {"waiting": True}, "advance": HALF},
                {"result": {"waiting": True}, "advance": LAST},
                {"result": {"waiting": True}, "advance": PAST},
            ],
            force_kind="takeover",
        )
        self.assertEqual(sent, [])
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_dispatch_error_does_not_change_result(self):
        def boom(_text):
            raise RuntimeError("telegram down")

        with patch.dict(os.environ, {"TELEGRAM_BOT_TOKEN": "", "TELEGRAM_CHAT_ID": ""}, clear=False):
            off, _sent = _run([{"result": {"cleared": True}}], dispatch=coto_real.alerts.dispatch)
        bad, _sent = _run([{"result": {"cleared": True}}], dispatch=boom)
        self.assertEqual(bad, off)
        self.assertEqual(bad, {"cleared": True})


if __name__ == "__main__":
    unittest.main()
