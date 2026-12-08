"""Operator Telegram alerts: config, message text, and the send seam."""

import asyncio
import io
import json
import os
import re
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from unittest import mock

import alerts

ART = timezone(timedelta(hours=-3))
NOW_MS = 1_700_000_000_000
DEADLINE_MS = NOW_MS + 30 * 60_000
ORDER = "abcdef-user@example.com-http://tienda.example/secret-998877"
TOKEN = "test-token-not-a-real-bot"
CHAT = "-100123"
CONSOLE = "https://admin.changuito.me/console"


def _hhmm(deadline_ms: int) -> str:
    return datetime.fromtimestamp(deadline_ms / 1000, tz=ART).strftime("%H:%M")


class _Resp:
    def __init__(self, raw: bytes, status: int = 200):
        self.status = status
        self._raw = raw

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class AlertsTest(unittest.TestCase):
    def test_config_off_without_token(self):
        self.assertIsNone(alerts.config({"TELEGRAM_CHAT_ID": CHAT}))
        self.assertIsNone(alerts.config({"TELEGRAM_BOT_TOKEN": "   ", "TELEGRAM_CHAT_ID": CHAT}))
        self.assertIsNone(alerts.config({}))

    def test_config_off_without_chat_id(self):
        self.assertIsNone(alerts.config({"TELEGRAM_BOT_TOKEN": TOKEN}))
        self.assertIsNone(alerts.config({"TELEGRAM_BOT_TOKEN": TOKEN, "TELEGRAM_CHAT_ID": "  "}))
        self.assertIsNone(alerts.config({"TELEGRAM_BOT_TOKEN": TOKEN, "TELEGRAM_CHAT_ID": None}))

    def test_config_off_with_non_integer_chat_id(self):
        for chat in ("abc", "12.5", "-12a", "+5", "1e2", "0x10", "12 3", "--5", "-"):
            self.assertIsNone(
                alerts.config({"TELEGRAM_BOT_TOKEN": TOKEN, "TELEGRAM_CHAT_ID": chat}),
                chat,
            )

    def test_config_default_console_url(self):
        cfg = alerts.config({"TELEGRAM_BOT_TOKEN": TOKEN, "TELEGRAM_CHAT_ID": CHAT})
        self.assertEqual(cfg["token"], TOKEN)
        self.assertEqual(cfg["chat_id"], int(CHAT))
        self.assertEqual(cfg["console_url"], CONSOLE)
        blank = alerts.config({
            "TELEGRAM_BOT_TOKEN": TOKEN,
            "TELEGRAM_CHAT_ID": CHAT,
            "ALERT_CONSOLE_URL": "   ",
        })
        self.assertEqual(blank["console_url"], CONSOLE)
        custom = alerts.config({
            "TELEGRAM_BOT_TOKEN": TOKEN,
            "TELEGRAM_CHAT_ID": CHAT,
            "ALERT_CONSOLE_URL": "https://example.test/console",
        })
        self.assertEqual(custom["console_url"], "https://example.test/console")

    def test_opened_text_has_account_reason_order_and_deadline(self):
        with mock.patch("alerts.time.time", return_value=NOW_MS / 1000):
            text = alerts.opened_text("coto-1", "unknown", "login_unverified", ORDER, DEADLINE_MS)
        self.assertIn("⚠️ Coto 1 necesita a una persona", text)
        self.assertIn("Motivo: iniciar sesión en Coto", text)
        self.assertIn("Pedido: #abcdef", text)
        self.assertIn(f"Vence: {_hhmm(DEADLINE_MS)} (en 30 min)", text)

    def test_reason_labels(self):
        cases = (
            ("unknown", "login_unverified", "iniciar sesión en Coto"),
            ("unknown", "coto_logged_out", "iniciar sesión en Coto"),
            ("captcha", None, "resolver la verificación"),
            ("card", None, "completar la tarjeta (CVV)"),
            ("otp", None, "código del banco"),
            ("bank_push", None, "aprobar en la app del banco"),
            ("question", "address_popup", "revisar la pantalla"),
            ("unknown", None, "revisar la pantalla"),
        )
        for kind, reason, label in cases:
            text = alerts.opened_text("coto-1", kind, reason, "abcdef", DEADLINE_MS)
            self.assertIn(f"Motivo: {label}", text, (kind, reason))

    def test_reminder_text_minutes_left(self):
        text = alerts.reminder_text("coto-1", "otp", None, ORDER, DEADLINE_MS, NOW_MS)
        self.assertIn("⏰ Sigue esperando: Coto 1", text)
        self.assertIn("Motivo: código del banco", text)
        self.assertIn("Pedido: #abcdef", text)
        self.assertIn("Quedan 30 min", text)
        almost = alerts.reminder_text("coto-1", "otp", None, "abcdef", NOW_MS + 60_000, NOW_MS + 1)
        self.assertIn("Quedan 0 min", almost)

    def test_closed_text_outcomes(self):
        self.assertEqual(
            alerts.closed_text("coto-1", ORDER, "resolved"),
            "✅ Coto 1: resuelto, el pedido sigue.",
        )
        self.assertEqual(
            alerts.closed_text("coto-1", ORDER, "timeout"),
            "⌛ Coto 1: venció la espera. El pedido se reembolsa.",
        )
        self.assertEqual(
            alerts.closed_text("coto-1", ORDER, "failed"),
            "❌ Coto 1: el pedido no siguió.",
        )

    def test_texts_carry_no_url_or_sensitive_fields(self):
        with mock.patch("alerts.time.time", return_value=NOW_MS / 1000):
            texts = [
                alerts.opened_text("norte", "captcha", "login_unverified", ORDER, DEADLINE_MS),
                alerts.reminder_text("norte", "card", "coto_logged_out", ORDER, DEADLINE_MS, NOW_MS),
                alerts.closed_text("norte", ORDER, "resolved"),
                alerts.closed_text("norte", ORDER, "timeout"),
                alerts.closed_text("norte", ORDER, "failed"),
            ]
        short = "abcdef"
        when = _hhmm(DEADLINE_MS)
        for text in texts:
            self.assertNotIn("http", text.lower())
            self.assertNotIn("@", text)
            self.assertNotIn("example.com", text)
            self.assertNotIn("998877", text)
            self.assertNotIn("tienda", text)
            cleaned = text.replace(when, "", 1).replace(short, "", 1)
            cleaned = re.sub(r"(en |Quedan )\d+", r"\1", cleaned)
            self.assertIsNone(re.search(r"\d", cleaned), text)

    def test_send_posts_expected_json(self):
        captured = {}

        def fake_urlopen(req, timeout=None):
            captured["timeout"] = timeout
            captured["body"] = json.loads(req.data.decode("utf-8"))
            captured["has_token"] = req.full_url.count(TOKEN) == 1
            captured["ends"] = req.full_url.endswith("/sendMessage")
            return _Resp(b'{"ok": true}')

        cfg = {"token": TOKEN, "chat_id": int(CHAT), "console_url": CONSOLE}
        text = alerts.opened_text("coto-1", "captcha", None, "abcdef", DEADLINE_MS)
        with mock.patch("urllib.request.urlopen", fake_urlopen):
            with redirect_stderr(io.StringIO()):
                ok = asyncio.run(alerts.send(cfg, text))
        self.assertTrue(ok)
        self.assertEqual(captured["timeout"], 5)
        self.assertTrue(captured["ends"])
        self.assertTrue(captured["has_token"])
        body = captured["body"]
        self.assertEqual(body["chat_id"], cfg["chat_id"])
        self.assertEqual(body["text"], text)
        self.assertIs(body["disable_web_page_preview"], True)
        button = body["reply_markup"]["inline_keyboard"][0][0]
        self.assertEqual(button["text"], "Abrir consola")
        self.assertEqual(button["url"], CONSOLE)

    def test_send_returns_false_on_error_and_never_prints_token(self):
        text = "MENSAJE-UNICO-NO-DEBE-SALIR"

        def fake_urlopen(req, timeout=None):
            raise urllib.error.URLError(f"down token={TOKEN} text={text} url={req.full_url}")

        cfg = {"token": TOKEN, "chat_id": int(CHAT), "console_url": CONSOLE}
        out = io.StringIO()
        err = io.StringIO()
        with mock.patch("urllib.request.urlopen", fake_urlopen):
            with redirect_stdout(out), redirect_stderr(err):
                ok = asyncio.run(alerts.send(cfg, text))
        self.assertFalse(ok)
        leaked = out.getvalue() + err.getvalue()
        self.assertNotIn(TOKEN, leaked)
        self.assertNotIn(text, leaked)
        self.assertNotIn("api.telegram.org", leaked)
        self.assertIn("alert sent ok=0 status=URLError", err.getvalue())

    def test_dispatch_noop_when_off(self):
        calls = []

        async def fake_send(cfg, text):
            calls.append((cfg, text))
            return True

        with mock.patch.dict(os.environ, {"TELEGRAM_BOT_TOKEN": "", "TELEGRAM_CHAT_ID": ""}, clear=False):
            with mock.patch("alerts.send", fake_send):
                self.assertIsNone(alerts.dispatch("hola"))
        self.assertEqual(calls, [])

    def test_dispatch_noop_without_loop(self):
        calls = []

        async def fake_send(cfg, text):
            calls.append(text)
            return True

        env = {"TELEGRAM_BOT_TOKEN": TOKEN, "TELEGRAM_CHAT_ID": CHAT}
        with mock.patch.dict(os.environ, env, clear=False):
            with mock.patch("alerts.send", fake_send):
                self.assertIsNone(alerts.dispatch("hola"))
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
