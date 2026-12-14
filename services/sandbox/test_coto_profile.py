"""PROF-1…PROF-5. A Coto profile survives between jobs, and a live session skips the form."""

import asyncio
import io
import json
import os
import stat
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from coto_live import LiveCotoDriver, coto_profile_dir, run_live


class ProfileDirTest(unittest.TestCase):
    def test_prof_1_the_directory_is_private_and_a_bad_id_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            got = coto_profile_dir("coto-1", {"SANDBOX_DATA_DIR": tmp})
            self.assertEqual(Path(got), Path(tmp) / "coto-profiles" / "coto-1")
            self.assertEqual(stat.S_IMODE(os.stat(got).st_mode), 0o700)
        self.assertIsNone(coto_profile_dir("coto-1", {}))
        self.assertIsNone(coto_profile_dir("../x", {"SANDBOX_DATA_DIR": "/tmp"}))
        self.assertIsNone(coto_profile_dir("A B", {"SANDBOX_DATA_DIR": "/tmp"}))
        self.assertIsNone(coto_profile_dir("", {"SANDBOX_DATA_DIR": "/tmp"}))


class _Form:
    """The login form is already on screen. A header-user locator is absent."""

    def __init__(self):
        self.urls = []
        self.fills = []
        self.clicks = []

    async def goto(self, url, wait_until=None):
        self.urls.append(url)

    async def wait_for_timeout(self, _ms):
        return None

    def locator(self, _selector):
        raise AttributeError("no header")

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


class LoginSessionTest(unittest.TestCase):
    def test_prof_2_a_live_session_does_not_open_the_form(self):
        page = _Form()
        driver = LiveCotoDriver(page, "USER-SENTINEL", "PASS-SENTINEL")

        async def logged_in():
            return True

        driver._logged_in = logged_in
        out = asyncio.run(driver.login())
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.urls, [])
        self.assertEqual(page.fills, [])
        self.assertNotIn("USER-SENTINEL", str(page.urls))

    def test_prof_3_a_logged_out_page_still_submits_the_form(self):
        page = _Form()
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")

        async def logged_out():
            return False

        driver._logged_in = logged_out
        out = asyncio.run(driver.login())
        self.assertEqual(out, {"ok": True})
        self.assertIn("https://www.coto.com.ar/ingresar", page.urls)
        self.assertEqual(page.fills.count("ops-user"), 1)
        self.assertEqual(page.fills.count("ops-secret"), 1)
        self.assertEqual(page.clicks, ["Ingresar"])


class _Pw:
    def __init__(self, chromium):
        self.chromium = chromium

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


class _Chromium:
    def __init__(self, gate, context=None):
        self.gate = gate
        self.context = context
        self.inside = 0
        self.max_inside = 0
        self.entries = 0
        self.executable_path = "/tmp/chromium-binary"

    async def launch(self, **_kwargs):
        self.entries += 1
        self.inside += 1
        self.max_inside = max(self.max_inside, self.inside)
        if self.inside == 1:
            self.gate["started"].set()
            await self.gate["release"].wait()
        self.inside -= 1
        return _Browser()

    async def launch_persistent_context(self, *_args, **_kwargs):
        if self.context is None:
            raise AssertionError("this test has no profile directory")
        return self.context


class _Browser:
    async def new_page(self):
        return object()

    async def close(self):
        return None


class ProfileRunTest(unittest.IsolatedAsyncioTestCase):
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

    async def test_prof_4_two_runs_on_one_account_do_not_overlap(self):
        from unittest.mock import patch

        gate = {"started": asyncio.Event(), "release": asyncio.Event()}
        chromium = _Chromium(gate)
        self._playwright(chromium)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                wrapper = os.path.join(tmp, "browser.sh")
                open(wrapper, "w").close()
                job = {"job_id": "job-prof", "account_id": "coto-1", "items": [], "delivery": {}}
                env = {"MANUAL_CHROMIUM_WRAPPER": wrapper, "DISPLAY": ":99"}

                async def once():
                    await run_live(
                        job, user="ops-user", password="ops-secret", token="", origin="https://sandbox.example",
                    )

                with patch.dict(os.environ, env, clear=False):
                    os.environ.pop("SANDBOX_DATA_DIR", None)
                    with patch("coto_live.run_coto_real", _done):
                        first = asyncio.create_task(once())
                        await asyncio.wait_for(gate["started"].wait(), 2)
                        second = asyncio.create_task(once())
                        await asyncio.sleep(0.05)
                        self.assertEqual(chromium.entries, 1)
                        self.assertEqual(chromium.inside, 1)
                        self.assertFalse(second.done())
                        gate["release"].set()
                        await first
                        await second
                        self.assertEqual(chromium.entries, 2)
                        self.assertEqual(chromium.max_inside, 1)
        finally:
            self._restore()

    async def test_prof_5_the_session_line_names_neither_secret(self):
        from unittest.mock import patch

        chromium = _Chromium({"started": asyncio.Event(), "release": asyncio.Event()})

        async def launch_now(**_kwargs):
            return _Browser()

        chromium.launch = launch_now
        self._playwright(chromium)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                wrapper = os.path.join(tmp, "browser.sh")
                open(wrapper, "w").close()
                job = {"job_id": "job-prof", "account_id": "coto-1", "items": [], "delivery": {}}
                env = {"MANUAL_CHROMIUM_WRAPPER": wrapper, "DISPLAY": ":99"}
                buf = io.StringIO()
                with patch.dict(os.environ, env, clear=False):
                    os.environ.pop("SANDBOX_DATA_DIR", None)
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
            self.assertTrue("session=fresh" in text or "session=reused" in text)
            self.assertIn("account=coto-1", text)
            self.assertNotIn("USER-SENTINEL", text)
            self.assertNotIn("PASS-SENTINEL", text)
        finally:
            self._restore()

    async def test_prof_6_restore_runs_before_goto_and_save_runs_before_close(self):
        events = []
        context = _CookieContext(events)
        chromium = _Chromium(
            {"started": asyncio.Event(), "release": asyncio.Event()},
            context=context,
        )
        self._playwright(chromium)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                wrapper = os.path.join(tmp, "browser.sh")
                open(wrapper, "w").close()
                profile = Path(tmp) / "coto-profiles" / "coto-1"
                profile.mkdir(parents=True)
                cookie_file = profile / "session-cookies.json"
                cookie_file.write_text(json.dumps({
                    "saved_ms": int(time.time() * 1000),
                    "cookies": [{
                        "name": "JSESSIONID",
                        "value": "COOKIE-SENTINEL",
                        "domain": ".coto.com.ar",
                        "path": "/",
                        "expires": -1,
                    }],
                }))
                os.chmod(cookie_file, 0o600)
                job = {"job_id": "job-carry", "account_id": "coto-1", "items": [], "delivery": {}}
                env = {
                    "MANUAL_CHROMIUM_WRAPPER": wrapper,
                    "DISPLAY": ":99",
                    "SANDBOX_DATA_DIR": tmp,
                }
                out = io.StringIO()
                err = io.StringIO()
                with patch.dict(os.environ, env, clear=False):
                    with patch("coto_live.run_coto_real", _done):
                        with redirect_stdout(out), redirect_stderr(err):
                            await run_live(
                                job,
                                user="USER-SENTINEL",
                                password="PASS-SENTINEL",
                                token="",
                                origin="https://sandbox.example",
                            )
            text = out.getvalue() + err.getvalue()
            self.assertLess(events.index("add_cookies"), events.index("goto"))
            self.assertLess(events.index("cookies"), events.index("close"))
            self.assertEqual(events.count("goto"), 1)
            self.assertRegex(text, r"coto-pay session=\S+ account=coto-1 restored=1")
            self.assertNotIn("COOKIE-SENTINEL", text)
            self.assertNotIn("USER-SENTINEL", text)
            self.assertNotIn("PASS-SENTINEL", text)
        finally:
            self._restore()


    async def test_run_live_clears_before_launch(self):
        """#276: a stale lock planted in the profile is gone before launch."""
        from unittest.mock import patch

        events = []
        context = _CookieContext(events)
        seen = {}

        class _Seeing(_Chromium):
            async def launch_persistent_context(self, profile, **_kwargs):
                seen["lock"] = os.path.lexists(os.path.join(profile, "SingletonLock"))
                return context

        chromium = _Seeing({"started": asyncio.Event(), "release": asyncio.Event()}, context=context)
        self._playwright(chromium)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                wrapper = os.path.join(tmp, "browser.sh")
                open(wrapper, "w").close()
                profile = Path(tmp) / "coto-profiles" / "coto-1"
                profile.mkdir(parents=True)
                os.symlink("gone-host-4242", profile / "SingletonLock")
                job = {"job_id": "job-lock", "account_id": "coto-1", "items": [], "delivery": {}}
                env = {"MANUAL_CHROMIUM_WRAPPER": wrapper, "DISPLAY": ":99", "SANDBOX_DATA_DIR": tmp}
                out = io.StringIO()
                with patch.dict(os.environ, env, clear=False):
                    with patch("coto_live.run_coto_real", _done):
                        with redirect_stdout(out):
                            await run_live(
                                job, user="u", password="p", token="", origin="https://sandbox.example",
                            )
                text = out.getvalue()
                self.assertFalse(seen["lock"])
                self.assertIn("coto-profile lock=cleared account=coto-1", text)
                self.assertNotIn("gone-host", text)
                self.assertNotIn(tmp, text)
        finally:
            self._restore()


    async def test_run_live_guards_before_goto(self):
        """#279: the password guard is on the context before the first page load."""
        from unittest.mock import patch

        events = []

        class _Guarded(_CookieContext):
            async def add_init_script(self, script=None, path=None):
                self.events.append("init_script")

        context = _Guarded(events)

        class _Seeing(_Chromium):
            async def launch_persistent_context(self, profile, **_kwargs):
                return context

        chromium = _Seeing({"started": asyncio.Event(), "release": asyncio.Event()}, context=context)
        self._playwright(chromium)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                wrapper = os.path.join(tmp, "browser.sh")
                open(wrapper, "w").close()
                job = {"job_id": "job-guard", "account_id": "coto-1", "items": [], "delivery": {}}
                env = {"MANUAL_CHROMIUM_WRAPPER": wrapper, "DISPLAY": ":99", "SANDBOX_DATA_DIR": tmp}
                out = io.StringIO()

                async def _goes(*args, **kwargs):
                    await context.pages[0].goto("https://www.coto.com.ar/")
                    return await _done()

                with patch.dict(os.environ, env, clear=False):
                    with patch("coto_live.run_coto_real", _goes):
                        with redirect_stdout(out):
                            await run_live(
                                job, user="u", password="p", token="", origin="https://sandbox.example",
                            )
                self.assertIn("init_script", events)
                self.assertIn("goto", events)
                self.assertLess(events.index("init_script"), events.index("goto"))
                self.assertIn("coto-guard password=on account=coto-1", out.getvalue())
        finally:
            self._restore()

class DataRootTraverseTest(unittest.TestCase):
    """#277: the browser user must reach its profile under SANDBOX_DATA_DIR."""

    def setUp(self):
        import coto_live

        coto_live._PATH_REPAIRED = False

    def _mode(self, path):
        return stat.S_IMODE(os.stat(path).st_mode)

    def test_profile_dir_repairs_a_locked_data_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.chmod(tmp, 0o700)
            out = io.StringIO()
            with redirect_stdout(out):
                got = coto_profile_dir("coto-1", {"SANDBOX_DATA_DIR": tmp})
            # The locked root gains execute bits only: 0700 becomes 0711.
            self.assertEqual(self._mode(tmp), 0o711)
            self.assertEqual(self._mode(os.path.join(tmp, "coto-profiles")) & 0o011, 0o011)
            self.assertEqual(self._mode(got), 0o700)
            self.assertIn("coto-profile path=repaired", out.getvalue())
            self.assertNotIn(tmp, out.getvalue())

    def test_profile_dir_leaves_a_traversable_root_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.chmod(tmp, 0o755)
            os.makedirs(os.path.join(tmp, "coto-profiles"), mode=0o755)
            os.chmod(os.path.join(tmp, "coto-profiles"), 0o755)
            out = io.StringIO()
            with redirect_stdout(out):
                coto_profile_dir("coto-1", {"SANDBOX_DATA_DIR": tmp})
            self.assertEqual(self._mode(tmp), 0o755)
            self.assertEqual(out.getvalue(), "")

    def test_store_then_profile_keeps_profile_reachable(self):
        from job_store import JobStore

        with tempfile.TemporaryDirectory() as tmp:
            os.chmod(tmp, 0o755)
            store = JobStore(os.path.join(tmp, "jobs.sqlite3"))
            try:
                with redirect_stdout(io.StringIO()):
                    coto_profile_dir("coto-1", {"SANDBOX_DATA_DIR": tmp})
                self.assertEqual(self._mode(tmp) & 0o001, 0o001)
            finally:
                store.db.close()


class _CookiePage:
    """A page that can answer the delivery read, so the job opens the store."""

    def __init__(self, events):
        self.events = events

    async def goto(self, url, wait_until=None):
        self.events.append("goto")

    async def evaluate(self, _script, _url):
        return None


class _CookieContext:
    """Records restore (`add_cookies`), save (`cookies`) and `close`."""

    def __init__(self, events):
        self.events = events
        self.pages = [_CookiePage(events)]

    async def add_cookies(self, _cookies):
        self.events.append("add_cookies")

    async def cookies(self):
        self.events.append("cookies")
        return [{
            "name": "JSESSIONID",
            "value": "COOKIE-SENTINEL",
            "domain": ".coto.com.ar",
            "path": "/",
            "expires": -1,
        }]

    async def close(self):
        self.events.append("close")


async def _done(*_args, **_kwargs):
    return {"status": "done", "phase": "placed", "result": {"payment": "placed"}}


if __name__ == "__main__":
    unittest.main()
