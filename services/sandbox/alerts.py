"""Telegram notices for a Coto job that is waiting on a person.

Stdlib only. The bot token is read from the environment and used once, in the
request URL. It is never logged, returned, or placed in an exception message.
Missing token or chat id turns alerts off.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

# America/Argentina/Buenos_Aires is a fixed UTC-3 offset.
_ART = timezone(timedelta(hours=-3))
_DEFAULT_CONSOLE = "https://admin.changuito.me/console"
_LOGIN_REASONS = {"login_unverified", "login_captcha", "coto_logged_out"}
_KIND_LABELS = {
    "captcha": "resolver la verificación",
    "card": "completar la tarjeta (CVV)",
    "otp": "código del banco",
    "bank_push": "aprobar en la app del banco",
}
_CLOSED = {
    "resolved": "✅ {label}: resuelto, el pedido sigue.",
    "timeout": "⌛ {label}: venció la espera. El pedido se reembolsa.",
    "failed": "❌ {label}: el pedido no siguió.",
}


def _clean(value) -> str:
    if value is None:
        return ""
    return str(value).strip()


def config(env) -> dict | None:
    """Return token, chat id, and console URL, or None when alerts are off."""
    token = _clean(env.get("TELEGRAM_BOT_TOKEN"))
    chat = _clean(env.get("TELEGRAM_CHAT_ID"))
    if not token or not chat or not _integer_string(chat):
        return None
    console = _clean(env.get("ALERT_CONSOLE_URL")) or _DEFAULT_CONSOLE
    return {"token": token, "chat_id": int(chat), "console_url": console}


def _integer_string(value: str) -> bool:
    if value.startswith("-"):
        digits = value[1:]
    else:
        digits = value
    return bool(digits) and digits.isdecimal()


def _account_label(account) -> str:
    """coto-1 becomes Coto 1."""
    return _clean(account).replace("-", " ").title()


def _motivo(kind, reason) -> str:
    if reason in _LOGIN_REASONS:
        return "iniciar sesión en Coto"
    if kind in _KIND_LABELS:
        return _KIND_LABELS[kind]
    if reason in _KIND_LABELS:
        return _KIND_LABELS[reason]
    return "revisar la pantalla"


def _order_short(order_id) -> str:
    return _clean(order_id)[:6]


def _now_ms() -> int:
    return int(time.time() * 1000)


def _minutes_left(deadline_ms, now_ms) -> int:
    remaining = int(deadline_ms) - int(now_ms)
    if remaining <= 0:
        return 0
    return remaining // 60_000


def _hhmm(deadline_ms) -> str:
    when = datetime.fromtimestamp(int(deadline_ms) / 1000, tz=_ART)
    return when.strftime("%H:%M")


def opened_text(account, kind, reason, order_id, deadline_ms) -> str:
    label = _account_label(account)
    minutes = _minutes_left(deadline_ms, _now_ms())
    return "\n".join((
        f"⚠️ {label} necesita a una persona",
        f"Motivo: {_motivo(kind, reason)}",
        f"Pedido: #{_order_short(order_id)}",
        f"Vence: {_hhmm(deadline_ms)} (en {minutes} min)",
    ))


def reminder_text(account, kind, reason, order_id, deadline_ms, now_ms) -> str:
    label = _account_label(account)
    minutes = _minutes_left(deadline_ms, now_ms)
    return "\n".join((
        f"⏰ Sigue esperando: {label}",
        f"Motivo: {_motivo(kind, reason)}",
        f"Pedido: #{_order_short(order_id)}",
        f"Quedan {minutes} min",
    ))


def closed_text(account, order_id, outcome) -> str:
    """Closing line. The order id is not printed."""
    del order_id
    label = _account_label(account)
    template = _CLOSED.get(outcome, _CLOSED["failed"])
    return template.format(label=label)


def _emit(ok: bool, status) -> None:
    """One line. Never the token, the request URL, or the message text."""
    print(f"alert sent ok={1 if ok else 0} status={status}", file=sys.stderr)


def _post(url: str, body: dict) -> tuple[int, bool]:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        status = getattr(resp, "status", None)
        if status is None:
            status = resp.getcode()
        raw = resp.read()
    payload = json.loads(raw.decode("utf-8"))
    return int(status), status == 200 and payload.get("ok") is True


async def send(cfg, text) -> bool:
    """POST sendMessage. True only on HTTP 200 with ok true. Any error is False."""
    url = f"https://api.telegram.org/bot{cfg['token']}/sendMessage"
    body = {
        "chat_id": cfg["chat_id"],
        "text": text,
        "disable_web_page_preview": True,
        "reply_markup": {
            "inline_keyboard": [[{"text": "Abrir consola", "url": cfg["console_url"]}]],
        },
    }
    try:
        status, ok = await asyncio.to_thread(_post, url, body)
    except Exception as exc:
        _emit(False, type(exc).__name__)
        return False
    _emit(ok, status)
    return ok


def dispatch(text) -> None:
    """Schedule a send on the running loop. Off, or no loop: return."""
    cfg = config(os.environ)
    if cfg is None:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    loop.create_task(send(cfg, text))


# A resume that only reopens the same wait must not tell the group "resuelto".
# The resolved notice waits this long; a reopen for the same key cancels it.
RESOLVED_DELAY_S = 60
_PENDING_RESOLVED: dict[str, object] = {}


def _key(value) -> str:
    return _clean(value)


def defer_resolved(key, text, delay_s=None) -> None:
    """Send `text` after `delay_s` (default RESOLVED_DELAY_S) unless `reopened(key)` runs first. Never raises."""
    try:
        if delay_s is None:
            delay_s = RESOLVED_DELAY_S
        name = _key(key)
        reopened(name)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            dispatch(text)
            return

        def fire() -> None:
            _PENDING_RESOLVED.pop(name, None)
            try:
                dispatch(text)
            except Exception:
                return

        _PENDING_RESOLVED[name] = loop.call_later(delay_s, fire)
    except Exception:
        return


def reopened(key) -> bool:
    """Cancel a pending resolved notice for `key`. True when one was pending."""
    try:
        handle = _PENDING_RESOLVED.pop(_key(key), None)
        if handle is None:
            return False
        handle.cancel()
        return True
    except Exception:
        return False
