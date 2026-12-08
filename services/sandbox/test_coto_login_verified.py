"""Login is ok only after the delivery read says the session is in.

A logged-out delivery read stops as coto_logged_out. It is not an empty
branch list. The session line after the store opens is that same read.
"""

import asyncio
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from coto_live import LiveCotoDriver

_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "coto"
_HOME = "https://www.coto.com.ar/"


def _load(name):
    return json.loads((_FIXTURES / name).read_text())


class _Answers:
    """One api_session result per call, in order."""

    def __init__(self, states):
        self.states = list(states)
        self.calls = 0

    async def __call__(self, _page):
        state = self.states[self.calls]
        self.calls += 1
        return state


class _Page:
    """A form that is already on screen, and a page that can take the API read."""

    def __init__(self):
        self.urls = []
        self.fills = []
        self.clicks = []
        self.timeouts = []

    async def goto(self, url, wait_until=None):
        self.urls.append(url)

    async def wait_for_timeout(self, ms):
        self.timeouts.append(ms)

    async def evaluate(self, _script, _url):
        return None

    def get_by_label(self, pattern):
        return _Box(self, "label", pattern)

    def get_by_role(self, role, name=None):
        return _Box(self, role, name)


class _Box:
    def __init__(self, page, kind, pattern):
        self.page = page
        self.kind = kind
        self.pattern = pattern
        self.first = self

    def _text(self):
        pattern = self.pattern
        return pattern.pattern if hasattr(pattern, "pattern") else ""

    def _matches(self):
        if self.kind == "label":
            return "Documento" in self._text() or "Contraseña" in self._text() or "Contrase" in self._text()
        if self.kind == "button":
            return self.pattern is not None and self.pattern.search("Ingresar") is not None
        return False

    async def count(self):
        return 1 if self._matches() else 0

    async def is_visible(self):
        return self._matches()

    async def wait_for(self, state="visible", timeout=None):
        return None

    async def fill(self, value):
        self.page.fills.append(value)

    async def click(self):
        self.page.clicks.append("Ingresar")


def _login(page, session):
    driver = LiveCotoDriver(page, "ops-user", "ops-secret")
    with patch("coto_live.api_session", session):
        return asyncio.run(driver.login())


class LoginVerifiedTest(unittest.TestCase):
    def test_already_in_is_ok_and_the_form_is_never_filled(self):
        page = _Page()
        session = _Answers(["in"])
        out = _login(page, session)
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.fills, [])
        self.assertEqual(page.clicks, [])
        self.assertEqual(page.urls, [_HOME])
        self.assertEqual(session.calls, 1)

    def test_out_then_in_on_the_third_poll_is_ok(self):
        # The read before the form is out. The third poll after Ingresar is in.
        page = _Page()
        session = _Answers(["out", "out", "out", "in"])
        out = _login(page, session)
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.fills, ["ops-user", "ops-secret"])
        self.assertEqual(page.clicks, ["Ingresar"])
        self.assertEqual(page.urls[0], _HOME)
        self.assertIn("https://www.coto.com.ar/ingresar", page.urls)
        self.assertEqual(page.timeouts, [1000, 1000, 1000])
        self.assertEqual(session.calls, 4)

    def test_out_for_15_seconds_is_login_unverified(self):
        page = _Page()
        session = _Answers(["out"] * 16)
        out = _login(page, session)
        self.assertEqual(out, {"needs_human": True, "reason": "login_unverified"})
        self.assertEqual(page.timeouts, [1000] * 15)
        self.assertEqual(session.calls, 16)
        self.assertEqual(page.fills, ["ops-user", "ops-secret"])


class _EnvelopePage:
    """Every read returns the logged-out envelope. There is no branch list."""

    def __init__(self, payload):
        self.payload = payload
        self.reads = []

    async def goto(self, _url, wait_until=None):
        return None

    async def evaluate(self, _script, url):
        self.reads.append(url)
        return self.payload


class DeliveryLoggedOutTest(unittest.TestCase):
    def test_a_logged_out_delivery_read_is_not_no_branches(self):
        page = _EnvelopePage(_load("logged_out.json"))
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        out = asyncio.run(driver.delivery({"fulfillment": "pickup", "city": "CABA"}))
        self.assertEqual(out, {"needs_human": True, "reason": "coto_logged_out"})
        self.assertNotEqual(out.get("reason"), "no_branches")
        self.assertEqual(len(page.reads), 1)
        self.assertIn("getDireccionesEntrega", page.reads[0])


class _Pw:
    def __init__(self, chromium):
        self.chromium = chromium

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


class _Chromium:
    def __init__(self, page):
        self.page = page
        self.executable_path = "/tmp/chromium-binary"

    async def launch(self, **_kwargs):
        return _Browser(self.page)

    async def launch_persistent_context(self, *_args, **_kwargs):
        raise AssertionError("this test has no profile directory")


class _Browser:
    def __init__(self, page):
        self.page = page

    async def new_page(self):
        return self.page

    async def close(self):
        return None


class _StorePage:
    def __init__(self):
        self.urls = []

    async def goto(self, url, wait_until=None):
        self.urls.append(url)

    async def evaluate(self, _script, _url):
        return None


class SessionLineTest(unittest.IsolatedAsyncioTestCase):
    def _playwright(self, chromium):
        import sys
        from types import ModuleType

        self._previous = {name: sys.modules.get(name) for name in ("playwright", "playwright.async_api")}
        package = self._previous["playwright"] or ModuleType("playwright")
        api = ModuleType("playwright.async_api")
        api.async_playwright = lambda: _Pw(chromium)
        sys.modules["playwright"] = package
        sys.modules["playwright.async_api"] = api

    def _restore(self):
        import sys

        for name, module in self._previous.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module

    async def test_the_printed_session_uses_api_session_after_the_page_opens(self):
        from coto_live import run_live

        page = _StorePage()
        chromium = _Chromium(page)
        self._playwright(chromium)
        seen = {}

        async def fake_session(opened):
            seen["url"] = opened.urls[-1] if opened.urls else None
            return "out"

        try:
            with tempfile.TemporaryDirectory() as tmp:
                wrapper = os.path.join(tmp, "browser.sh")
                open(wrapper, "w").close()
                job = {"job_id": "job-session", "account_id": "coto-1", "items": [], "delivery": {}}
                env = {"MANUAL_CHROMIUM_WRAPPER": wrapper, "DISPLAY": ":99"}
                buf = io.StringIO()
                with patch.dict(os.environ, env, clear=False):
                    os.environ.pop("SANDBOX_DATA_DIR", None)
                    with patch("coto_live.api_session", fake_session):
                        with patch("coto_live.run_coto_real", _done):
                            with redirect_stdout(buf):
                                await run_live(
                                    job,
                                    user="USER-SENTINEL",
                                    password="PASS-SENTINEL",
                                    token="",
                                    origin="https://sandbox.example",
                                )
            text = buf.getvalue()
            self.assertEqual(seen["url"], _HOME)
            self.assertIn("session=out", text)
            self.assertNotIn("session=fresh", text)
            self.assertNotIn("session=reused", text)
            self.assertIn("account=coto-1", text)
            self.assertNotIn("USER-SENTINEL", text)
            self.assertNotIn("PASS-SENTINEL", text)
        finally:
            self._restore()


async def _done(*_args, **_kwargs):
    return {"status": "done", "phase": "placed", "result": {"payment": "placed"}}


if __name__ == "__main__":
    unittest.main()
