"""Save and restore of Coto session cookies in the profile directory."""

import io
import json
import os
import stat
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

from coto_cookies import FILE, MAX_AGE_MS, restore_session_cookies, save_session_cookies

_VALUE = "cookie-value-7f3c9a2e"


def _session(name: str, *, domain: str = ".coto.com.ar", expires: int | None = -1) -> dict:
    cookie = {
        "name": name,
        "value": _VALUE,
        "domain": domain,
        "path": "/",
        "httpOnly": True,
        "secure": True,
        "sameSite": "Lax",
    }
    if expires is not None:
        cookie["expires"] = expires
    return cookie


class FakeContext:
    def __init__(self, cookies=None, error=None):
        self._cookies = list(cookies or [])
        self._error = error
        self.added: list[list] = []

    async def cookies(self):
        if self._error is not None:
            raise self._error
        return list(self._cookies)

    async def add_cookies(self, cookies):
        self.added.append(list(cookies))


class CotoCookiesTest(unittest.IsolatedAsyncioTestCase):
    async def test_save_keeps_only_coto_session_cookies(self):
        session = _session("JSESSIONID")
        persistent = _session("persist", expires=9_999_999_999)
        other = _session("other", domain=".example.com")
        context = FakeContext([session, persistent, other])
        with tempfile.TemporaryDirectory() as profile:
            count = await save_session_cookies(context, profile, 1_000)
            self.assertEqual(count, 1)
            with open(os.path.join(profile, FILE), encoding="utf-8") as handle:
                saved = json.load(handle)
        self.assertEqual(saved["saved_ms"], 1_000)
        self.assertEqual(saved["cookies"], [session])

    async def test_save_file_mode_0600_and_atomic(self):
        context = FakeContext([_session("JSESSIONID")])
        with tempfile.TemporaryDirectory() as profile:
            count = await save_session_cookies(context, profile, 1_000)
            self.assertEqual(count, 1)
            path = os.path.join(profile, FILE)
            mode = stat.S_IMODE(os.stat(path).st_mode)
            self.assertEqual(mode, 0o600)
            self.assertEqual(os.listdir(profile), [FILE])

    async def test_save_none_removes_old_file(self):
        with tempfile.TemporaryDirectory() as profile:
            path = os.path.join(profile, FILE)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("{}\n")
            context = FakeContext([_session("other", domain=".example.com")])
            count = await save_session_cookies(context, profile, 1_000)
            self.assertEqual(count, 0)
            self.assertFalse(os.path.exists(path))

    async def test_save_swallows_context_error(self):
        context = FakeContext(error=RuntimeError("cookies failed"))
        with tempfile.TemporaryDirectory() as profile:
            count = await save_session_cookies(context, profile, 1_000)
            self.assertEqual(count, 0)
            self.assertEqual(os.listdir(profile), [])

    async def test_restore_adds_saved_cookies(self):
        session = _session("JSESSIONID")
        source = FakeContext([session])
        with tempfile.TemporaryDirectory() as profile:
            self.assertEqual(await save_session_cookies(source, profile, 5_000), 1)
            target = FakeContext()
            count = await restore_session_cookies(target, profile, 5_000)
            self.assertEqual(count, 1)
        self.assertEqual(len(target.added), 1)
        restored = target.added[0]
        self.assertEqual(len(restored), 1)
        self.assertEqual(restored[0]["name"], session["name"])
        self.assertEqual(restored[0]["domain"], session["domain"])
        self.assertEqual(restored[0]["path"], session["path"])

    async def test_restore_skips_stale_file(self):
        now = 20_000_000
        with tempfile.TemporaryDirectory() as profile:
            path = os.path.join(profile, FILE)
            payload = {
                "saved_ms": now - MAX_AGE_MS - 1,
                "cookies": [_session("JSESSIONID")],
            }
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(payload, handle)
            target = FakeContext()
            count = await restore_session_cookies(target, profile, now)
            self.assertEqual(count, 0)
            self.assertEqual(target.added, [])
            self.assertFalse(os.path.exists(path))

    async def test_restore_skips_malformed_file(self):
        with tempfile.TemporaryDirectory() as profile:
            path = os.path.join(profile, FILE)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("{not json")
            target = FakeContext()
            count = await restore_session_cookies(target, profile, 1_000)
            self.assertEqual(count, 0)
            self.assertEqual(target.added, [])
            self.assertFalse(os.path.exists(path))

    async def test_restore_drops_non_coto_entries(self):
        with tempfile.TemporaryDirectory() as profile:
            path = os.path.join(profile, FILE)
            payload = {
                "saved_ms": 1_000,
                "cookies": [
                    _session("kept"),
                    _session("foreign", domain=".example.com"),
                ],
            }
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(payload, handle)
            target = FakeContext()
            count = await restore_session_cookies(target, profile, 1_000)
            self.assertEqual(count, 1)
        passed = [cookie for batch in target.added for cookie in batch]
        self.assertEqual([cookie["name"] for cookie in passed], ["kept"])
        self.assertTrue(all(str(cookie["domain"]).endswith("coto.com.ar") for cookie in passed))

    async def test_no_cookie_value_in_output(self):
        stdout = io.StringIO()
        stderr = io.StringIO()
        session = _session("JSESSIONID")
        with tempfile.TemporaryDirectory() as profile:
            with redirect_stdout(stdout), redirect_stderr(stderr):
                source = FakeContext([session])
                await save_session_cookies(source, profile, 5_000)
                await restore_session_cookies(FakeContext(), profile, 5_000)
        leaked = stdout.getvalue() + stderr.getvalue()
        self.assertNotIn(_VALUE, leaked)
        self.assertNotIn(session["name"], leaked)


if __name__ == "__main__":
    unittest.main()
