"""Coto session cookies kept in the profile between Chromium launches.

Chromium drops a cookie whose expires is -1 when a persistent context
closes. The next launch of the same profile is logged out. This module
writes those cookies into the profile and puts them back on the next open.

The file is mode 0600 inside the profile directory. Nothing here prints a
cookie name, a value, or the file contents.
"""

from __future__ import annotations

import json
import os
import tempfile

FILE = "session-cookies.json"
MAX_AGE_MS = 12 * 60 * 60 * 1000

# add_cookies takes name, value, domain, path, secure, httpOnly, and sameSite.
# expires is omitted on purpose: a session cookie is one that has no expiry.
_SAME_SITE = ("Strict", "Lax", "None")


def _coto_domain(domain: object) -> bool:
    if not isinstance(domain, str) or not domain:
        return False
    host = domain.strip().lower().lstrip(".")
    return host == "coto.com.ar" or host.endswith(".coto.com.ar")


def _is_session(cookie: dict) -> bool:
    if "expires" not in cookie:
        return True
    expires = cookie.get("expires")
    if expires is None:
        return True
    return expires == -1


def _keep(cookie: object) -> bool:
    return isinstance(cookie, dict) and _coto_domain(cookie.get("domain")) and _is_session(cookie)


def _dest(profile: str) -> str:
    return os.path.join(profile, FILE)


def _delete(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def _write_atomic(profile: str, payload: dict) -> None:
    dest = _dest(profile)
    fd, tmp = tempfile.mkstemp(dir=profile, prefix=".session-cookies.", suffix=".tmp")
    replaced = False
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, dest)
        os.chmod(dest, 0o600)
        replaced = True
    finally:
        if not replaced:
            _delete(tmp)


def _for_playwright(cookie: object) -> dict | None:
    if not isinstance(cookie, dict):
        return None
    domain = cookie.get("domain")
    name = cookie.get("name")
    value = cookie.get("value")
    if not _coto_domain(domain) or not isinstance(name, str) or not isinstance(value, str):
        return None
    shaped = {"name": name, "value": value, "domain": domain}
    path = cookie.get("path")
    if isinstance(path, str):
        shaped["path"] = path
    for key in ("secure", "httpOnly"):
        bit = cookie.get(key)
        if isinstance(bit, bool):
            shaped[key] = bit
    same_site = cookie.get("sameSite")
    if same_site in _SAME_SITE:
        shaped["sameSite"] = same_site
    return shaped


def _load(path: str) -> tuple[int, list]:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict):
        raise ValueError("malformed")
    saved_ms = data.get("saved_ms")
    cookies = data.get("cookies")
    if isinstance(saved_ms, bool) or not isinstance(saved_ms, int):
        raise ValueError("malformed")
    if not isinstance(cookies, list):
        raise ValueError("malformed")
    return saved_ms, cookies


async def save_session_cookies(context, profile: str, now_ms: int) -> int:
    """Write Coto session cookies to `<profile>/session-cookies.json`.

    Returns how many were written. No matching cookie removes an existing
    file and writes nothing. Any failure returns 0.
    """
    try:
        raw = await context.cookies()
        if not isinstance(raw, list):
            raise ValueError("cookies")
        kept = [cookie for cookie in raw if _keep(cookie)]
        dest = _dest(profile)
        if not kept:
            _delete(dest)
            return 0
        _write_atomic(profile, {"saved_ms": now_ms, "cookies": kept})
        return len(kept)
    except Exception:
        return 0


async def restore_session_cookies(context, profile: str, now_ms: int) -> int:
    """Put a fresh file's Coto cookies back on `context`.

    Missing, unreadable, malformed, or older than `MAX_AGE_MS` returns 0.
    A stale or malformed file is deleted. Any failure returns 0.
    """
    path = _dest(profile)
    try:
        try:
            saved_ms, cookies = _load(path)
        except FileNotFoundError:
            return 0
        except (json.JSONDecodeError, UnicodeError, ValueError):
            _delete(path)
            return 0
        except OSError:
            return 0
        if now_ms - saved_ms > MAX_AGE_MS:
            _delete(path)
            return 0
        accepted = []
        for cookie in cookies:
            shaped = _for_playwright(cookie)
            if shaped is not None:
                accepted.append(shaped)
        if not accepted:
            return 0
        await context.add_cookies(accepted)
        return len(accepted)
    except Exception:
        return 0
