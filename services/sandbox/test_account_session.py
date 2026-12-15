"""Account screen: the profile lock, the session read, and the viewer ticket."""

import asyncio
import json
import os
import tempfile
import unittest
from contextlib import contextmanager
from urllib.parse import parse_qs, urlsplit

HANDSHAKE = b"RFB 003.008\n" + bytes([1, 1])
_STREET = "STREET-SENTINEL"
_COOKIE = "COOKIE-SENTINEL"
_SECRET = "PASS-SENTINEL"


def _pointer() -> bytes:
    return bytes([5, 1]) + (15).to_bytes(2, "big") + (25).to_bytes(2, "big")


def _deps() -> bool:
    try:
        import fastapi  # noqa: F401
        import server  # noqa: F401
    except ModuleNotFoundError:
        return False
    return True


class FakeClock:
    """Sleep and a millisecond clock the idle task can run against."""

    def __init__(self) -> None:
        self.now_s = 0.0
        self._waiters: list[tuple[float, asyncio.Future]] = []

    def now_ms(self) -> int:
        return int(self.now_s * 1000)

    async def sleep(self, seconds: float) -> None:
        if seconds <= 0:
            return
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._waiters.append((self.now_s + float(seconds), fut))
        await fut

    def advance(self, seconds: float) -> None:
        self.now_s += seconds
        still = []
        for deadline, fut in self._waiters:
            if fut.done():
                continue
            if deadline <= self.now_s:
                fut.set_result(None)
            else:
                still.append((deadline, fut))
        self._waiters = still


class _Box:
    def __init__(self, value):
        self.value = value


class FakePage:
    def __init__(self, box: _Box, order: list | None = None):
        self.box = box
        self.order = order if order is not None else []
        self.urls: list[str] = []
        self.url = f"https://www.coto.com.ar/ingresar?cookie={_COOKIE}&password={_SECRET}"

    async def goto(self, url, **_kwargs):
        self.order.append("goto")
        self.urls.append(url)

    async def evaluate(self, _script, _url=None):
        await asyncio.sleep(0)
        value = self.box.value
        if isinstance(value, BaseException):
            raise value
        return value


class FakeContext:
    def __init__(self, page: FakePage, order: list | None = None):
        self.page = page
        self.order = order if order is not None else []
        self.closed = False
        self.added: list[list] = []

    async def cookies(self):
        self.order.append("cookies")
        return [
            {
                "name": "JSESSIONID",
                "value": _COOKIE,
                "domain": ".coto.com.ar",
                "path": "/",
                "expires": -1,
                "httpOnly": True,
                "secure": True,
                "sameSite": "Lax",
            }
        ]

    async def add_cookies(self, cookies):
        self.order.append("add_cookies")
        self.added.append(list(cookies))

    async def close(self):
        self.order.append("close")
        self.closed = True


class FakeLaunch:
    def __init__(self, box: _Box):
        self.box = box
        self.profiles: list[str] = []
        self.order: list[str] = []
        self.context: FakeContext | None = None
        self.page: FakePage | None = None

    async def __call__(self, profile: str):
        self.profiles.append(profile)
        self.page = FakePage(self.box, self.order)
        self.context = FakeContext(self.page, self.order)
        return self.context, self.page


def _in_payload() -> dict:
    return {"domicilios": [{"DSCALLELARGA": _STREET}]}


def _out_payload() -> dict:
    return {"error": {"messageCode": "USER_NOT_AUTHENTICATED"}}


@contextmanager
def _profile_env():
    with tempfile.TemporaryDirectory() as tmp:
        previous = os.environ.get("SANDBOX_DATA_DIR")
        os.environ["SANDBOX_DATA_DIR"] = tmp
        try:
            yield tmp
        finally:
            if previous is None:
                os.environ.pop("SANDBOX_DATA_DIR", None)
            else:
                os.environ["SANDBOX_DATA_DIR"] = previous


async def _pump(clock: FakeClock, seconds: float) -> None:
    from account_session import _POLL_S

    left = float(seconds)
    while left > 0:
        step = min(_POLL_S, left)
        clock.advance(step)
        left -= step
        for _ in range(6):
            await asyncio.sleep(0)


async def _settle() -> None:
    for _ in range(8):
        await asyncio.sleep(0)


def _blob(*parts) -> str:
    return "\n".join(parts).lower()


async def _call(app, method, path, *, headers=None):
    raw = [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()]
    sent = {"body": b"", "headers": []}

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        if message["type"] == "http.response.start":
            sent["status"] = message["status"]
            sent["headers"] = message.get("headers") or []
        elif message["type"] == "http.response.body":
            sent["body"] += message.get("body") or b""

    scope = {
        "type": "http",
        "asgi": {"spec_version": "2.3", "version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": raw,
        "client": ("127.0.0.1", 50000),
        "server": ("sandbox", 80),
    }
    await app(scope, receive, send)
    return sent


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class AccountSessionTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        import server

        self.server = server
        self._token = server.TOKEN
        server.TOKEN = "account-session-test-token"
        self.account = "t4-coto-1"
        self.box = _Box(_in_payload())
        self.launch = FakeLaunch(self.box)

    async def asyncTearDown(self):
        from account_session import _SESSIONS, close_session
        from coto_live import _account_lock

        for account_id in list(_SESSIONS):
            await close_session(account_id)
        lock = _account_lock(self.account)
        if lock.locked():
            lock.release()
        self.server.TOKEN = self._token

    def _headers(self, token=True):
        if not token:
            return {}
        return {"authorization": f"Bearer {self.server.TOKEN}"}

    async def test_open_takes_the_lock_and_a_second_open_is_409(self):
        import time

        from account_session import SessionHeld, open_session
        from coto_live import _account_lock

        with _profile_env():
            first = await open_session(self.account, launch=self.launch)
            self.assertEqual(first["open"], True)
            self.assertEqual(self.launch.page.urls, ["https://www.coto.com.ar/ingresar"])
            self.assertTrue(_account_lock(self.account).locked())
            started = time.monotonic()
            with self.assertRaises(SessionHeld):
                await open_session(self.account, launch=self.launch)
            self.assertLess(time.monotonic() - started, 0.2)
        self.assertEqual(len(self.launch.profiles), 1)
        from unittest.mock import patch

        reported = {
            "OPERATOR_T4_COTO_1_USER": "screen-user",
            "OPERATOR_T4_COTO_1_PASSWORD": "screen-pass",
        }
        with patch.dict(os.environ, reported):
            denied = await asyncio.wait_for(
                _call(
                    self.server.app,
                    "POST",
                    f"/accounts/{self.account}/session",
                    headers=self._headers(),
                ),
                1,
            )
        self.assertEqual(denied["status"], 409)
        self.assertEqual(json.loads(denied["body"]), {"detail": "account busy"})
        self.assertEqual(len(self.launch.profiles), 1)

    async def test_open_while_a_job_holds_the_lock_is_409(self):
        from unittest.mock import patch

        from coto_live import _account_lock

        lock = _account_lock(self.account)
        await lock.acquire()
        try:
            with patch("account_session._launch", self.launch):
                denied = await asyncio.wait_for(
                    _call(
                        self.server.app,
                        "POST",
                        f"/accounts/{self.account}/session",
                        headers=self._headers(),
                    ),
                    1,
                )
            self.assertEqual(denied["status"], 409)
            self.assertEqual(self.launch.profiles, [])
            self.assertTrue(lock.locked())
        finally:
            lock.release()

    async def test_state_reports_in_out_or_unknown(self):
        from account_session import session_state

        with _profile_env():
            opened = await self._open_inside()
            self.assertEqual(opened, {"open": True, "session": "in", "since": opened["since"]})
            self.assertIsInstance(opened["since"], int)
            self.assertNotIn(_STREET, json.dumps(opened))

            self.box.value = _out_payload()
            self.assertEqual((await session_state(self.account))["session"], "out")

            self.box.value = None
            self.assertEqual((await session_state(self.account))["session"], "unknown")

            self.box.value = RuntimeError(_COOKIE)
            unknown = await session_state(self.account)
            self.assertEqual(unknown["session"], "unknown")
            self.assertNotIn(_COOKIE, json.dumps(unknown))

    async def _open_inside(self):
        from account_session import open_session

        return await open_session(self.account, launch=self.launch)

    async def test_close_releases_the_lock(self):
        from account_session import close_session, open_session
        from coto_live import _account_lock

        entered = asyncio.Event()

        async def job():
            async with _account_lock(self.account):
                entered.set()

        with _profile_env():
            await open_session(self.account, launch=self.launch)
            waiter = asyncio.create_task(job())
            await asyncio.sleep(0.05)
            self.assertFalse(entered.is_set())
            closed = await close_session(self.account)
            await asyncio.wait_for(entered.wait(), 1)
            await waiter
        self.assertEqual(
            closed,
            {"open": False, "session": "unknown", "since": None,
             "last": {"session": "in", "at": closed["last"]["at"]}},
        )
        self.assertFalse(_account_lock(self.account).locked())
        self.assertTrue(self.launch.context.closed)

    async def test_idle_close_after_20_min(self):
        from account_session import IDLE_MS, close_session, open_session, session_state
        from coto_live import _account_lock

        clock = FakeClock()
        with _profile_env():
            await open_session(
                self.account,
                launch=self.launch,
                sleep=clock.sleep,
                now_ms=clock.now_ms,
            )
            await _pump(clock, (IDLE_MS / 1000) - 60)
            still = await session_state(self.account)
            self.assertTrue(still["open"])
            # A connected viewer (`viewer_seen`) is input. It postpones the close.
            from account_session import screen_for_key, session_key

            screen_for_key(session_key(self.account))["viewer_seen"] = clock.now_ms()
            await _pump(clock, (IDLE_MS / 1000) - 60)
            self.assertTrue((await session_state(self.account))["open"])
            await _pump(clock, 60)
            await _settle()
            closed = await session_state(self.account)
            again = await close_session(self.account)
        self.assertEqual(closed["open"], False)
        self.assertFalse(_account_lock(self.account).locked())
        self.assertTrue(self.launch.context.closed)
        # close_session is idempotent once the timer has released the lock.
        self.assertEqual(again["session"], "unknown")
        self.assertEqual(again["last"]["session"], "in")

    async def test_routes_need_auth(self):
        paths = [
            ("POST", f"/accounts/{self.account}/session"),
            ("GET", f"/accounts/{self.account}/session"),
            ("DELETE", f"/accounts/{self.account}/session"),
            ("GET", f"/jobs/acct-{self.account}/viewer"),
        ]
        for method, path in paths:
            missing = await _call(self.server.app, method, path, headers={})
            self.assertEqual(missing["status"], 401, path)
            wrong = await _call(
                self.server.app,
                method,
                path,
                headers={"authorization": "Bearer wrong-token"},
            )
            self.assertEqual(wrong["status"], 401, path)

    async def test_responses_carry_no_cookie_credential_or_extra_query(self):
        import io
        from contextlib import redirect_stdout

        from account_session import open_session
        from coto_control import control_state
        from coto_real import screen_url
        from manual import _LiveInput
        from rfb_gate import RfbInputGate

        origin = "https://sandbox.example"
        previous = os.environ.get("SANDBOX_PUBLIC_URL")
        os.environ["SANDBOX_PUBLIC_URL"] = origin
        buf = io.StringIO()
        try:
            with _profile_env():
                with redirect_stdout(buf):
                    await open_session(self.account, launch=self.launch)
                    state = await _call(
                        self.server.app,
                        "GET",
                        f"/accounts/{self.account}/session",
                        headers=self._headers(),
                    )
                    viewer = await _call(
                        self.server.app,
                        "GET",
                        f"/jobs/acct-{self.account}/viewer",
                        headers=self._headers(),
                    )
                    job = await _call(
                        self.server.app,
                        "GET",
                        f"/jobs/acct-{self.account}",
                        headers=self._headers(),
                    )
        finally:
            if previous is None:
                os.environ.pop("SANDBOX_PUBLIC_URL", None)
            else:
                os.environ["SANDBOX_PUBLIC_URL"] = previous

        self.assertEqual(state["status"], 200)
        body = json.loads(state["body"])
        self.assertEqual(set(body), {"open", "session", "since"})
        self.assertEqual(body["session"], "in")
        self.assertEqual(viewer["status"], 200)
        shown = json.loads(viewer["body"])
        self.assertEqual(set(shown), {"url", "ticket", "job_id"})
        self.assertEqual(shown["job_id"], f"acct-{self.account}")
        self.assertEqual(shown["url"], screen_url(shown["job_id"], origin))
        query = parse_qs(urlsplit(shown["url"]).query)
        self.assertEqual(set(query), {"job", "part"})
        self.assertNotIn(shown["ticket"], shown["url"])
        self.assertNotIn("?", json.dumps({k: v for k, v in shown.items() if k != "url"}))
        # The screen is operator control, so the same gate forwards a pointer.
        from account_session import screen_for_key

        screen = screen_for_key(f"acct-{self.account}")
        self.assertEqual(control_state(screen), "human")
        gate = RfbInputGate(allow_input=bool(_LiveInput(screen)))
        forwarded = gate.feed(HANDSHAKE + _pointer())
        self.assertIn(_pointer(), forwarded)
        leaked = _blob(state["body"].decode(), viewer["body"].decode(), job["body"].decode(), buf.getvalue())
        for secret in (_STREET.lower(), _COOKIE.lower(), _SECRET.lower(), "set-cookie", "credential"):
            self.assertNotIn(secret, leaked)
        for headers in (state["headers"], viewer["headers"]):
            names = [key.decode().lower() for key, _value in headers]
            self.assertNotIn("set-cookie", names)

    async def test_close_logs_session_state_and_carried_count(self):
        import io
        from contextlib import redirect_stdout

        from account_session import close_session, open_session

        buf = io.StringIO()
        with _profile_env():
            await open_session(self.account, launch=self.launch)
            with redirect_stdout(buf):
                await close_session(self.account)
        line = buf.getvalue()
        self.assertIn(f"account-session close account={self.account}", line)
        self.assertIn("session=in", line)
        self.assertIn("carried=1", line)
        self.assertNotIn(_COOKIE, line)
        self.assertNotIn("JSESSIONID", line)

    async def test_ls_01_a_later_read_returns_the_state_seen_at_close(self):
        from account_session import close_session, session_state

        with _profile_env():
            await self._open_inside()
            self.assertNotIn("last", await session_state(self.account))
            await close_session(self.account)
            read = await session_state(self.account)
        self.assertFalse(read["open"])
        self.assertEqual(read["session"], "unknown")
        self.assertEqual(read["last"]["session"], "in")
        self.assertIsInstance(read["last"]["at"], int)
        self.assertNotIn(_COOKIE, json.dumps(read))

    async def test_ls_02_an_unknown_close_keeps_the_previous_state(self):
        from account_session import close_session, session_state

        with _profile_env():
            self.box.value = _out_payload()
            await self._open_inside()
            await close_session(self.account)
            before = (await session_state(self.account))["last"]
            self.box.value = None
            await self._open_inside()
            await close_session(self.account)
            after = (await session_state(self.account))["last"]
        self.assertEqual(before["session"], "out")
        self.assertEqual(after, before)

    async def test_reading_an_account_does_not_create_its_profile(self):
        from account_session import session_state

        with _profile_env() as tmp:
            read = await session_state(self.account)
            self.assertEqual(os.listdir(tmp), [])
        self.assertEqual(read, {"open": False, "session": "unknown", "since": None})

    async def test_close_saves_before_context_close(self):
        from unittest.mock import patch

        import account_session
        from account_session import close_session, open_session

        order = []
        real = account_session.save_session_cookies

        async def wrapped(context, profile, now_ms):
            order.append("save")
            return await real(context, profile, now_ms)

        with _profile_env():
            await open_session(self.account, launch=self.launch)
            orig = self.launch.context.close

            async def wrapped_close():
                order.append("close")
                await orig()

            self.launch.context.close = wrapped_close
            with patch.object(account_session, "save_session_cookies", wrapped):
                await close_session(self.account)
        self.assertEqual(order, ["save", "close"])

    async def test_open_restores_before_goto(self):
        import time

        from account_session import open_session
        from coto_cookies import FILE
        from coto_live import coto_profile_dir

        now = int(time.time() * 1000)
        cookie = {
            "name": "JSESSIONID",
            "value": _COOKIE,
            "domain": ".coto.com.ar",
            "path": "/",
            "expires": -1,
            "httpOnly": True,
            "secure": True,
            "sameSite": "Lax",
        }
        with _profile_env():
            profile = coto_profile_dir(self.account, os.environ)
            with open(os.path.join(profile, FILE), "w", encoding="utf-8") as handle:
                json.dump({"saved_ms": now, "cookies": [cookie]}, handle)
            await open_session(self.account, launch=self.launch)
        self.assertLess(self.launch.order.index("add_cookies"), self.launch.order.index("goto"))
        self.assertEqual(len(self.launch.context.added), 1)
        restored = self.launch.context.added[0][0]
        self.assertEqual(restored["name"], cookie["name"])
        self.assertEqual(restored["domain"], cookie["domain"])
        self.assertEqual(restored["path"], cookie["path"])
        self.assertNotIn(_COOKIE, "\n".join(self.launch.order))



# ---- T4: the account screen fills the login form -----------------------------

_FORM_USER = "SCREEN-USER-SENTINEL"
_FORM_PASS = "SCREEN-PASS-SENTINEL"
_NO_CREDS = {
    "OPERATOR_COTO_1_USER": "",
    "OPERATOR_COTO_1_PASSWORD": "",
    "COTO_OPS_USER": "",
    "COTO_OPS_PASSWORD": "",
}
_CREDS = {**_NO_CREDS, "OPERATOR_COTO_1_USER": _FORM_USER, "OPERATOR_COTO_1_PASSWORD": _FORM_PASS}


class _FormField:
    def __init__(self, page, name):
        self.page = page
        self.name = name
        self.first = self

    async def count(self):
        return 1 if self.name in self.page.values else 0

    async def is_visible(self):
        return self.name in self.page.values

    async def input_value(self):
        return self.page.values[self.name]

    async def fill(self, value):
        self.page.fills.append(self.name)
        self.page.values[self.name] = value


class FormPage(FakePage):
    """/ingresar with both fields. Ingresar is counted and must stay at zero."""

    def __init__(self, box, order=None):
        super().__init__(box, order)
        self.values = {"user": "", "password": ""}
        self.fills: list[str] = []
        self.clicks: list[str] = []

    def get_by_label(self, pattern):
        if pattern.search("Contraseña"):
            return _FormField(self, "password")
        if pattern.search("Usuario"):
            return _FormField(self, "user")
        return _FormField(self, None)

    def get_by_role(self, role, name=None):
        page = self

        class _Button:
            first = None

            async def count(self):
                return 1

            async def click(self):
                page.clicks.append("Ingresar")

        button = _Button()
        button.first = button
        return button


class FormLaunch(FakeLaunch):
    async def __call__(self, profile: str):
        self.profiles.append(profile)
        self.page = FormPage(self.box, self.order)
        self.context = FakeContext(self.page, self.order)
        return self.context, self.page


class AccountScreenFillTest(unittest.IsolatedAsyncioTestCase):
    _printed: list[str] = []

    async def asyncSetUp(self):
        self.account = "coto-1"
        self.box = _Box(_out_payload())
        self.launch = FormLaunch(self.box)

    async def asyncTearDown(self):
        from account_session import _SESSIONS, close_session
        from coto_live import _account_lock

        import io
        from contextlib import redirect_stdout

        buf = io.StringIO()
        with redirect_stdout(buf):
            for account_id in list(_SESSIONS):
                await close_session(account_id)
        AccountScreenFillTest._printed.append(buf.getvalue())
        lock = _account_lock(self.account)
        if lock.locked():
            lock.release()

    async def _open(self, env, clock=None):
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch

        from account_session import open_session

        buf = io.StringIO()
        with patch.dict(os.environ, env), redirect_stdout(buf):
            kwargs = {"launch": self.launch}
            if clock is not None:
                kwargs.update(sleep=clock.sleep, now_ms=clock.now_ms)
            view = await open_session(self.account, **kwargs)
        text = buf.getvalue()
        AccountScreenFillTest._printed.append(text)
        return view, text

    async def test_open_session_fills_form_when_out(self):
        with _profile_env():
            view, _text = await self._open(_CREDS)
        page = self.launch.page
        self.assertEqual(page.values, {"user": _FORM_USER, "password": _FORM_PASS})
        self.assertEqual(page.clicks, [])
        self.assertEqual(set(view), {"open", "session", "since"})
        blob = json.dumps(view)
        self.assertNotIn(_FORM_USER, blob)
        self.assertNotIn(_FORM_PASS, blob)

    async def test_open_session_without_credentials_opens_as_today(self):
        with _profile_env():
            view, text = await self._open(_NO_CREDS)
        self.assertTrue(view["open"])
        self.assertIn("account-session fill=missing account=coto-1", text)
        self.assertEqual(self.launch.page.fills, [])

    async def test_open_session_skips_fill_when_in(self):
        self.box.value = _in_payload()
        with _profile_env():
            view, text = await self._open(_CREDS)
        self.assertEqual(view["session"], "in")
        self.assertEqual(self.launch.page.fills, [])
        self.assertNotIn("fill=missing", text)

    async def test_idle_loop_refills_only_empty_fields(self):
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch

        clock = FakeClock()
        with _profile_env():
            await self._open(_CREDS, clock)
            page = self.launch.page
            page.values = {"user": "typed-by-operator", "password": ""}
            page.fills.clear()
            buf = io.StringIO()
            with patch.dict(os.environ, _CREDS), redirect_stdout(buf):
                await _pump(clock, 5)
            AccountScreenFillTest._printed.append(buf.getvalue())
        self.assertEqual(page.values, {"user": "typed-by-operator", "password": _FORM_PASS})
        self.assertEqual(page.fills, ["password"])
        self.assertEqual(page.clicks, [])

    async def test_idle_loop_fill_error_does_not_close_screen(self):
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch

        from account_session import session_state

        async def boom(*_args, **_kwargs):
            raise RuntimeError(f"detail {_FORM_PASS}")

        clock = FakeClock()
        with _profile_env():
            await self._open(_CREDS, clock)
            buf = io.StringIO()
            with patch.dict(os.environ, _CREDS), patch("account_session.fill_login_form", boom), redirect_stdout(buf):
                await _pump(clock, 5)
            text = buf.getvalue()
            AccountScreenFillTest._printed.append(text)
            self.assertTrue((await session_state(self.account))["open"])
        self.assertIn("account-session refill failed account=coto-1 error=RuntimeError", text)
        self.assertNotIn("detail", text)
        self.assertNotIn(_FORM_PASS, text)

    async def test_account_session_logs_no_values(self):
        # Reruns 16-20 here so the check does not depend on test order.
        for name in (
            "test_open_session_fills_form_when_out",
            "test_open_session_without_credentials_opens_as_today",
            "test_open_session_skips_fill_when_in",
            "test_idle_loop_refills_only_empty_fields",
            "test_idle_loop_fill_error_does_not_close_screen",
        ):
            await self.asyncSetUp()
            await getattr(self, name)()
            await self.asyncTearDown()
        blob = "".join(AccountScreenFillTest._printed)
        self.assertIn("account-session open account=coto-1", blob)
        self.assertNotIn(_FORM_USER, blob)
        self.assertNotIn(_FORM_PASS, blob)


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class AccountScreenProfileLockTest(unittest.IsolatedAsyncioTestCase):
    """#276: a stale profile lock is cleared before the account screen launches."""

    async def asyncTearDown(self):
        from account_session import _SESSIONS, close_session
        from coto_live import _account_lock

        for account_id in list(_SESSIONS):
            await close_session(account_id)
        lock = _account_lock("coto-1")
        if lock.locked():
            lock.release()

    async def test_account_screen_clears_before_launch(self):
        import io
        from contextlib import redirect_stdout
        from account_session import open_session
        from coto_live import coto_profile_dir

        seen = {}
        box = _Box(_in_payload())
        inner = FakeLaunch(box)

        async def launch(profile):
            seen["lock"] = os.path.lexists(os.path.join(profile, "SingletonLock"))
            return await inner(profile)

        out = io.StringIO()
        with _profile_env() as tmp:
            profile = coto_profile_dir("coto-1", os.environ)
            os.symlink("gone-host-4242", os.path.join(profile, "SingletonLock"))
            with redirect_stdout(out):
                await open_session("coto-1", launch=launch)
            text = out.getvalue()
            self.assertFalse(seen["lock"])
            self.assertIn("coto-profile lock=cleared account=coto-1", text)
            self.assertNotIn("gone-host", text)
            self.assertNotIn(tmp, text)

    async def test_account_screen_failure_line_has_lock_field(self):
        import io
        from contextlib import redirect_stdout
        from account_session import ScreenUnavailable, open_session
        from coto_live import coto_profile_dir

        class TargetClosedError(Exception):
            pass

        async def launch(_profile):
            raise TargetClosedError("Target page, context or browser has been closed /data/x host-1")

        out = io.StringIO()
        with _profile_env() as tmp:
            profile = coto_profile_dir("coto-1", os.environ)
            os.symlink("gone-host-4242", os.path.join(profile, "SingletonLock"))
            with redirect_stdout(out):
                with self.assertRaises(ScreenUnavailable):
                    await open_session("coto-1", launch=launch)
            text = out.getvalue()
            self.assertIn(
                "account-session open failed account=coto-1 error=TargetClosedError lock=cleared", text
            )
            self.assertNotIn("gone-host", text)
            self.assertNotIn("/data/x", text)
            self.assertNotIn(tmp, text)


class AccountScreenPasswordGuardTest(unittest.IsolatedAsyncioTestCase):
    """#279: the account screen's Chromium hides Coto's show-password eye."""

    async def test_account_launch_guards_before_ingresar(self):
        import io
        import sys
        from contextlib import redirect_stdout
        from types import ModuleType
        from account_session import _launch
        from coto_live import PASSWORD_GUARD_JS, coto_profile_dir

        events = []

        class _Page:
            pass

        class _Ctx:
            pages = [_Page()]

            async def add_init_script(self, script=None, path=None):
                events.append(("init_script", script))

            async def add_cookies(self, _cookies):
                events.append(("add_cookies", None))

            async def close(self):
                events.append(("close", None))

        class _Chromium:
            executable_path = "/nowhere/chrome"

            async def launch_persistent_context(self, profile, **_kwargs):
                events.append(("launch", None))
                return _Ctx()

        class _Pw:
            chromium = _Chromium()

            async def start(self):
                return self

            async def stop(self):
                events.append(("stop", None))

        previous = {name: sys.modules.get(name) for name in ("playwright", "playwright.async_api")}
        api = ModuleType("playwright.async_api")
        api.async_playwright = lambda: _Pw()
        sys.modules["playwright"] = previous["playwright"] or ModuleType("playwright")
        sys.modules["playwright.async_api"] = api
        out = io.StringIO()
        try:
            with _profile_env() as tmp:
                wrapper = os.path.join(tmp, "browser.sh")
                open(wrapper, "w").close()
                os.environ["MANUAL_CHROMIUM_WRAPPER"] = wrapper
                try:
                    profile = coto_profile_dir("coto-1", os.environ)
                    with redirect_stdout(out):
                        hold, _page = await _launch(profile)
                    await hold.close()
                finally:
                    os.environ.pop("MANUAL_CHROMIUM_WRAPPER", None)
                self.assertNotIn(tmp, out.getvalue())
        finally:
            for name, module in previous.items():
                if module is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = module
        names = [name for name, _ in events]
        self.assertEqual(names[:2], ["launch", "init_script"])
        self.assertEqual(events[1][1], PASSWORD_GUARD_JS)
        self.assertIn("coto-guard password=on account=coto-1", out.getvalue())


if __name__ == "__main__":
    unittest.main()
