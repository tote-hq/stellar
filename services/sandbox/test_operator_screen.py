"""LV-01…LV-08. LV-09 is the web status test."""

import asyncio
import os
import time
import unittest

from coto_live import LiveCotoDriver
from coto_real import (
    BANK_PUSH_POLL_S,
    consume_screen_ticket,
    issue_screen_ticket,
    request_resume,
    run_coto_real,
)


class Loc:
    def __init__(self, page, names):
        self.page = page
        self.names = names
        self.first = self

    def _matches(self):
        return bool(self.names)

    async def count(self):
        return 1 if self._matches() else 0

    async def is_visible(self):
        return self._matches()

    async def click(self):
        self.page.clicks.append(self.names[0] if self.names else "click")

    async def fill(self, _value):
        self.page.clicks.append("fill")


class Body:
    def __init__(self, page):
        self.page = page
        self.first = self

    async def inner_text(self):
        self.page.text_reads += 1
        return self.page.text

    async def count(self):
        return 1

    async def is_visible(self):
        return True


class Tracing:
    def __init__(self, page):
        self.page = page

    async def start(self, **_kwargs):
        self.page.trace += 1

    async def stop(self, **_kwargs):
        self.page.trace += 1


class Page:
    def __init__(self, labels=(), radios=(), buttons=(), text="", textboxes=()):
        self.labels = tuple(labels)
        self.radios = tuple(radios)
        self.buttons = tuple(buttons)
        self.textboxes = tuple(textboxes)
        self.text = text
        self.frames = []
        self.url = "https://www.coto.com.ar/"
        self.clicks = []
        self.text_reads = 0
        self.screenshot_calls = 0
        self.trace = 0
        self.record = 0
        self.context = type("Context", (), {"tracing": Tracing(self)})()

    def get_by_label(self, pattern):
        return Loc(self, tuple(name for name in self.labels if pattern.search(name)))

    def get_by_role(self, role, name=None):
        if role == "radio":
            names = self.radios
        elif role == "button":
            names = self.buttons
        elif role == "textbox":
            names = self.textboxes
        else:
            names = ()
        if name is not None:
            names = tuple(label for label in names if name.search(label))
        return Loc(self, names)

    def locator(self, _selector):
        return Body(self)

    async def screenshot(self, **_kwargs):
        self.screenshot_calls += 1

    async def start_trace(self):
        self.trace += 1

    async def start_recording(self):
        self.record += 1

    async def goto(self, url, wait_until=None):
        self.url = url

    async def wait_for_timeout(self, _ms):
        return None


class LiveWrap:
    """The steps before pay are stubs. Pay and the wait use the live driver."""

    def __init__(self, page):
        self.page = page
        self.live = LiveCotoDriver(page, "ops-user", "x")
        self.payments = 0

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
        self.payments += 1
        return await self.live.payment()

    async def poll(self, where=None):
        return await self.live.poll(where)

    async def classify(self):
        return await self.live.classify()

    async def observe_bank(self):
        return await self.live.observe_bank()

    async def apply_answer(self, _field, _value):
        return {"ok": True}


class ResumeDriver:
    """classify is the first thing resume does. poll is the look after that."""

    def __init__(self):
        self.kind = "captcha"
        self.order = None
        self.events = []
        self.clicks = []
        self.payments = 0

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
        self.payments += 1
        return {"needs_human": True}

    async def classify(self):
        self.events.append("classify")
        return self.kind

    async def poll(self, _where=None):
        self.events.append("poll")
        if self.order:
            return {"placed": self.order}
        return {"waiting": True}

    async def apply_answer(self, _field, _value):
        return {"ok": True}

    def click(self):
        self.clicks.append("click")


def _basket():
    return {
        "job_id": "job-screen",
        "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
        "delivery": {"postalCode": "1425", "street": "Calle", "city": "CABA"},
    }


def _open(kind):
    return {
        "job_id": "ab" * 16,
        "status": "running",
        "phase": "needs_human",
        "mode": "coto_real",
        "challenge": {
            "id": "ch-1",
            "kind": kind,
            "audience": "operator",
            "expires_at": 9_000_000_000_000,
            "label": "x",
        },
    }


class OperatorScreenTest(unittest.TestCase):
    def test_lv01_captcha_ticket_is_single_use_and_job_bound(self):
        job = _open("captcha")
        token = issue_screen_ticket(job, 1_000)
        self.assertRegex(token, r"^[A-Za-z0-9_-]{40,64}$")
        self.assertFalse(consume_screen_ticket(token, "other-job", 1_001))
        self.assertTrue(consume_screen_ticket(token, job["job_id"], 1_001))
        self.assertFalse(consume_screen_ticket(token, job["job_id"], 1_001))

    def test_lv02_otp_and_bank_push_are_refused_and_a_quiet_job_is_not(self):
        for kind in ("otp", "bank_push"):
            with self.subTest(kind=kind):
                self.assertIsNone(issue_screen_ticket(_open(kind), 1_000))
        quiet = {
            "job_id": "cd" * 16,
            "status": "done",
            "phase": "placed",
            "mode": "coto_real",
        }
        token = issue_screen_ticket(quiet, 1_000)
        self.assertRegex(token, r"^[A-Za-z0-9_-]{40,64}$")
        self.assertTrue(consume_screen_ticket(token, quiet["job_id"], 1_001))

    def test_lv03_a_card_challenge_reads_nothing_while_it_is_open(self):
        page = Page(labels=("Código de seguridad",))
        driver = LiveWrap(page)
        clock = {"t": 0}
        job = _basket()

        async def sleep(_seconds):
            clock["t"] = job["challenge"]["expires_at"] + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertEqual(page.screenshot_calls, 0)
        self.assertEqual(page.trace, 0)
        self.assertEqual(page.record, 0)
        self.assertEqual(page.text_reads, 0)
        self.assertEqual(page.clicks, [])

    def test_lv04_bank_push_places_after_three_polls_without_a_click(self):
        page = Page(text="Aprobá el pago en la app del banco")
        driver = LiveWrap(page)
        clock = {"t": 0}
        waits = {"n": 0}
        job = _basket()

        async def sleep(seconds):
            self.assertEqual(seconds, BANK_PUSH_POLL_S)
            waits["n"] += 1
            if waits["n"] == 3:
                page.text = "Pedido 445566"

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(waits["n"], 3)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["store_order_id"], "445566")
        self.assertEqual(page.clicks, [])

    def test_lv05_a_bank_push_that_never_advances_times_out(self):
        page = Page(text="Aprobá el pago en la app del banco")
        driver = LiveWrap(page)
        clock = {"t": 0}
        job = _basket()

        async def sleep(_seconds):
            clock["t"] = job["challenge"]["expires_at"] + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertNotEqual(out["result"].get("payment"), "placed")
        self.assertEqual(page.clicks, [])

    def test_lv06_a_bank_decline_ends_the_job_and_does_not_retry(self):
        page = Page(text="Aprobá el pago en la app del banco")
        driver = LiveWrap(page)
        clock = {"t": 0}
        job = _basket()

        async def sleep(_seconds):
            page.text = "El pago fue rechazado"

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(out["status"], "failed")
        self.assertEqual(out["result"]["payment"], "declined")
        self.assertEqual(out["result"]["code"], "payment_declined")
        self.assertEqual(driver.payments, 1)
        self.assertEqual(page.clicks, [])

    def test_lv07_resume_reclassifies_before_it_continues(self):
        driver = ResumeDriver()
        clock = {"t": 0}
        sent = {"done": False}
        job = _basket()

        async def sleep(_seconds):
            if not sent["done"]:
                driver.kind = "unknown"
                driver.order = "778899"
                self.assertEqual(request_resume(job), "accepted")
                sent["done"] = True
                return
            clock["t"] = job["challenge"]["expires_at"] + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(driver.events[-2:], ["classify", "poll"])
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["store_order_id"], "778899")
        self.assertEqual(driver.payments, 1)
        self.assertEqual(driver.clicks, [])

    def test_lv08_resume_on_the_same_captcha_does_not_click(self):
        driver = ResumeDriver()
        clock = {"t": 0}
        sent = {"done": False}
        opened = {}
        job = _basket()

        async def sleep(_seconds):
            if not sent["done"]:
                opened["id"] = job["challenge"]["id"]
                self.assertEqual(request_resume(job), "accepted")
                sent["done"] = True
                return
            self.assertEqual(job["phase"], "needs_human")
            self.assertEqual(job["challenge"]["id"], opened["id"])
            self.assertEqual(job["challenge"]["kind"], "captcha")
            # The resume looks once. A look is a poll, and it does not click.
            self.assertEqual(driver.events.count("poll"), 1)
            self.assertEqual(driver.clicks, [])
            clock["t"] = job["challenge"]["expires_at"] + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertEqual(driver.payments, 1)
        self.assertEqual(driver.clicks, [])


def _deps() -> bool:
    try:
        import fastapi  # noqa: F401
        import server  # noqa: F401
    except ModuleNotFoundError:
        return False
    return True


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class ResumeRouteTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        import server

        self.server = server
        self._token = server.TOKEN
        server.TOKEN = "screen-test-token"
        self.job_id = "job-resume"
        server.jobs.pop(self.job_id, None)

    def tearDown(self):
        self.server.jobs.pop(self.job_id, None)
        self.server.TOKEN = self._token

    def _job(self, kind):
        job = {
            "job_id": self.job_id,
            "status": "running",
            "phase": "needs_human",
            "mode": "coto_real",
            "challenge": {
                "id": "ch-r",
                "kind": kind,
                "audience": "operator",
                "expires_at": 9_000_000_000_000,
                "label": "x",
            },
        }
        self.server.jobs[self.job_id] = job
        return job

    async def test_resume_accepts_captcha_and_refuses_otp(self):
        job = self._job("captcha")
        accepted = await self.server.resume(self.job_id, authorization=f"Bearer {self.server.TOKEN}")
        self.assertEqual(accepted, {"result": "accepted"})
        self.assertTrue(job["resume_requested"])
        job["challenge"]["kind"] = "otp"
        job["resume_requested"] = False
        refused = await self.server.resume(self.job_id, authorization=f"Bearer {self.server.TOKEN}")
        self.assertEqual(refused, {"result": "rejected"})
        self.assertFalse(job.get("resume_requested"))

    async def test_resume_without_a_bearer_is_401(self):
        from fastapi import HTTPException

        self._job("card")
        with self.assertRaises(HTTPException) as caught:
            await self.server.resume(self.job_id, authorization="")
        self.assertEqual(caught.exception.status_code, 401)


class _Pw:
    def __init__(self, chromium):
        self.chromium = chromium

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


class _Chromium:
    def __init__(self):
        self.calls = []
        self.executable_path = "/tmp/chromium-binary"

    async def launch(self, **kwargs):
        self.calls.append(("launch", kwargs))
        return _Launched()

    async def launch_persistent_context(self, user_data_dir, **kwargs):
        self.calls.append(("persistent", user_data_dir, kwargs))
        return _Launched()


class _Launched:
    pages: list = []

    async def new_page(self):
        return object()

    async def close(self):
        return None


_PW_PREV: dict = {}


def _install_playwright(chromium):
    import sys
    from types import ModuleType

    global _PW_PREV
    _PW_PREV = {name: sys.modules.get(name) for name in ("playwright", "playwright.async_api")}
    package = _PW_PREV["playwright"] or ModuleType("playwright")
    api = ModuleType("playwright.async_api")
    api.async_playwright = lambda: _Pw(chromium)
    sys.modules["playwright"] = package
    sys.modules["playwright.async_api"] = api
    return api


def _restore_playwright():
    import sys

    for name, module in _PW_PREV.items():
        if module is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = module


class ViewerAuditTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        if not _deps():
            self.skipTest("sandbox dependencies are not installed; uv run python -m unittest")
        import server
        from coto_real import _SCREEN_TICKETS

        self.server = server
        self._token = server.TOKEN
        server.TOKEN = "screen-audit-token"
        self._tickets = dict(_SCREEN_TICKETS)
        _SCREEN_TICKETS.clear()
        self.job_id = "ab" * 16
        server.jobs.pop(self.job_id, None)

    def tearDown(self):
        from coto_real import _SCREEN_TICKETS

        self.server.jobs.pop(self.job_id, None)
        self.server.TOKEN = self._token
        _SCREEN_TICKETS.clear()
        _SCREEN_TICKETS.update(self._tickets)

    def _job(self):
        job = {
            "job_id": self.job_id,
            "status": "running",
            "phase": "needs_human",
            "mode": "coto_real",
            "challenge": {"id": "ch", "kind": "captcha", "audience": "operator"},
        }
        self.server.jobs[self.job_id] = job
        return job

    async def test_lv_aud_1_admin_is_stored_with_the_ticket_and_a_bad_one_is_422(self):
        import hashlib

        from fastapi import HTTPException

        from coto_real import _SCREEN_TICKETS

        self._job()
        body = await self.server.job_viewer(self.job_id, admin="abcdef012345")
        digest = hashlib.sha256(body["ticket"].encode()).hexdigest()
        self.assertEqual(_SCREEN_TICKETS[digest][2], "abcdef012345")
        with self.assertRaises(HTTPException) as caught:
            await self.server.job_viewer(self.job_id, admin="not-an-admin")
        self.assertEqual(caught.exception.status_code, 422)

    async def test_lv_aud_2_open_and_close_name_the_admin_and_not_the_ticket(self):
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch

        from coto_real import issue_screen_ticket
        from manual import ManualSessions

        job = self._job()
        ticket = issue_screen_ticket(job, int(time.time() * 1000), "abcdef012345")
        ws = _Socket(ticket)

        async def down(*_args, **_kwargs):
            raise OSError("no vnc")

        buf = io.StringIO()
        with patch.dict(os.environ, {"SANDBOX_PUBLIC_URL": "https://sandbox.example"}):
            with patch("manual.asyncio.open_connection", down):
                with redirect_stdout(buf):
                    await ManualSessions()._relay_coto(ws, job)
        text = buf.getvalue()
        self.assertIn(f"viewer=open job={self.job_id} admin=abcdef012345", text)
        self.assertIn(f"viewer=close job={self.job_id} admin=abcdef012345", text)
        self.assertIn("secs=", text)
        self.assertNotIn(ticket, text)

    # changuito-tasks#268: several admins watch one job. test_lv_one_1 used to
    # pin "a second socket closes the first"; that eviction was what kept two
    # sockets from both driving. The lease in screen_lease does that now, so
    # the test changed on purpose.
    async def _viewers(self, job, admins):
        """Open one relay per admin. Returns sockets, writers and tasks."""
        from unittest.mock import patch

        from coto_real import issue_screen_ticket
        from manual import ManualSessions
        from test_control_routes import _Reader, _Socket as _PushSocket, _Writer

        sessions = ManualSessions()
        writers = []

        async def open_connection(*_args, **_kwargs):
            writer = _Writer()
            writers.append(writer)
            return _Reader(), writer

        now = int(time.time() * 1000)
        socks, tasks = [], []
        env = patch.dict(os.environ, {"SANDBOX_PUBLIC_URL": "https://sandbox.example"})
        conn = patch("manual.asyncio.open_connection", open_connection)
        env.start()
        conn.start()
        self.addCleanup(env.stop)
        self.addCleanup(conn.stop)
        for admin in admins:
            sock = _PushSocket(issue_screen_ticket(job, now, admin))
            socks.append(sock)
            tasks.append(asyncio.create_task(sessions._relay_coto(sock, job)))
            for _ in range(200):
                if len(writers) == len(socks) or sock.closed:
                    break
                await asyncio.sleep(0.005)

        async def stop():
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

        self.addAsyncCleanup(stop)
        return sessions, socks, writers, tasks

    async def _settle(self, check, timeout=2.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not check():
            await asyncio.sleep(0.01)
        return check()

    async def test_lv_one_1_a_second_socket_keeps_the_first(self):
        job = self._job()
        sessions, socks, writers, _ = await self._viewers(job, ["abcdef012345", "0123456789ab"])
        self.assertEqual(len(writers), 2)
        self.assertEqual(sessions.viewers.count(self.job_id), 2)
        self.assertEqual(socks[0].closed, [])
        self.assertEqual(socks[1].closed, [])

    async def test_lv_one_2_only_the_holder_input_reaches_x11vnc(self):
        from test_control_routes import HANDSHAKE, _pointer

        job = self._job()
        job["control_log"] = [{"to": "human", "at": 1, "admin": "abcdef012345"}]
        _, socks, writers, _ = await self._viewers(job, ["abcdef012345", "0123456789ab"])
        for sock in socks:
            sock.push(HANDSHAKE + _pointer())
        self.assertTrue(await self._settle(lambda: bytes(writers[0].written) == HANDSHAKE + _pointer()))
        self.assertTrue(await self._settle(lambda: bytes(writers[1].written) == HANDSHAKE))
        await asyncio.sleep(0.05)
        self.assertEqual(bytes(writers[1].written), HANDSHAKE)

    async def test_lv_one_3_a_takeover_by_another_admin_moves_input_without_a_reconnect(self):
        from coto_control import request_takeover
        from test_control_routes import HANDSHAKE, _pointer

        job = self._job()
        job["control_log"] = [{"to": "human", "at": 1, "admin": "abcdef012345"}]
        _, socks, writers, _ = await self._viewers(job, ["abcdef012345", "0123456789ab"])
        for sock in socks:
            sock.push(HANDSHAKE)
        self.assertTrue(await self._settle(lambda: all(bytes(w.written) == HANDSHAKE for w in writers)))
        self.assertEqual(request_takeover(job, admin="0123456789ab"), "accepted")
        for sock in socks:
            sock.push(_pointer())
        self.assertTrue(await self._settle(lambda: bytes(writers[1].written) == HANDSHAKE + _pointer()))
        self.assertEqual(bytes(writers[0].written), HANDSHAKE)
        self.assertEqual(socks[0].closed, [])
        self.assertEqual(job["control_log"][-1]["admin"], "0123456789ab")

    async def test_lv_one_4_a_card_challenge_closes_watchers_with_4001(self):
        job = self._job()
        job["control_log"] = [{"to": "human", "at": 1, "admin": "abcdef012345"}]
        sessions, socks, _, tasks = await self._viewers(job, ["abcdef012345", "0123456789ab"])
        job["challenge"] = {"id": "ch-card", "kind": "card", "audience": "operator"}
        self.assertTrue(await self._settle(lambda: 4001 in socks[1].closed))
        await asyncio.wait_for(tasks[1], 2)
        self.assertEqual(socks[0].closed, [])
        self.assertEqual(sessions.viewers.count(self.job_id), 1)
        # A new watcher is refused while the card is open, and holds nothing.
        _, late, late_writers, _ = await self._viewers(job, ["0123456789ab"])
        self.assertEqual(late[0].closed, [4001])
        self.assertEqual(late_writers, [])

    async def test_lv_one_5_past_the_cap_closes_with_1013(self):
        from screen_lease import MAX_VIEWERS

        job = self._job()
        sessions, socks, writers, _ = await self._viewers(job, ["abcdef012345"] * (MAX_VIEWERS + 1))
        self.assertEqual(len(writers), MAX_VIEWERS)
        self.assertEqual(socks[-1].closed, [1013])
        self.assertEqual(sessions.viewers.count(self.job_id), MAX_VIEWERS)

    def test_lv_one_6_viewer_asks_x11vnc_for_a_shared_session(self):
        from pathlib import Path

        source = (Path(__file__).parent / "viewer" / "viewer.js").read_text()
        self.assertIn("shared: true", source)
        self.assertNotIn("shared: false", source)
        start = (Path(__file__).parent / "start.sh").read_text()
        self.assertIn("-shared", start)

    async def test_resume_logs_the_admin_and_the_result(self):
        import io
        from contextlib import redirect_stdout

        self._job()
        buf = io.StringIO()
        with redirect_stdout(buf):
            out = await self.server.resume(
                self.job_id, admin="abcdef012345", authorization=f"Bearer {self.server.TOKEN}",
            )
        self.assertEqual(out, {"result": "accepted"})
        self.assertIn(
            f"viewer=resume job={self.job_id} admin=abcdef012345 result=accepted",
            buf.getvalue(),
        )
        self.assertNotIn("http", buf.getvalue())


class _Socket:
    def __init__(self, ticket, origin="https://sandbox.example"):
        self.scope = {"subprotocols": ["changuito.viewer", ticket]}
        self.headers = {"origin": origin}
        self.closed = []

    async def accept(self, subprotocol=None):
        self.accepted = subprotocol

    async def close(self, code=1000):
        self.closed.append(code)

    async def receive_bytes(self):
        await asyncio.Event().wait()

    async def send_bytes(self, _data):
        return None


class ViewerIsolationTest(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        _restore_playwright()

    async def test_lv_dead_1_viewer_url_is_gone(self):
        import inspect

        import coto_real

        self.assertFalse(hasattr(coto_real, "viewer_url"))
        source = inspect.getsource(coto_real._human)
        self.assertNotIn("admin_viewer_url", source)
        self.assertNotIn("viewer_url", source)
        self.assertIn("code=needs_human", source)

    async def test_lv_iso_1_chromium_gets_the_wrapper_and_a_narrow_env(self):
        import tempfile
        from unittest.mock import patch

        from coto_live import run_live

        chromium = _Chromium()
        _install_playwright(chromium)
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = os.path.join(tmp, "browser.sh")
            open(wrapper, "w").close()
            job = {"job_id": "job-iso", "account_id": "coto-1", "items": [], "delivery": {}}
            with patch.dict(os.environ, {"MANUAL_CHROMIUM_WRAPPER": wrapper, "DISPLAY": ":99"}, clear=False):
                os.environ.pop("SANDBOX_DATA_DIR", None)
                with patch("coto_live.run_coto_real", _done):
                    await run_live(job, user="ops-user", password="ops-secret", token="t", origin="https://sandbox.example")
        self.assertEqual(len(chromium.calls), 1)
        kind, kwargs = chromium.calls[0]
        self.assertEqual(kind, "launch")
        self.assertEqual(kwargs["executable_path"], wrapper)
        self.assertEqual(set(kwargs["env"]), {"PATH", "DISPLAY", "CHROMIUM_BINARY"})

    async def test_lv_iso_1_a_profile_uses_the_same_narrow_env(self):
        import tempfile
        from unittest.mock import patch

        from coto_live import run_live

        chromium = _Chromium()
        _install_playwright(chromium)
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = os.path.join(tmp, "browser.sh")
            open(wrapper, "w").close()
            job = {"job_id": "job-iso", "account_id": "coto-1", "items": [], "delivery": {}}
            env = {"MANUAL_CHROMIUM_WRAPPER": wrapper, "SANDBOX_DATA_DIR": tmp, "DISPLAY": ":99"}
            with patch.dict(os.environ, env, clear=False):
                with patch("coto_live.run_coto_real", _done):
                    await run_live(job, user="ops-user", password="ops-secret", token="t", origin="https://sandbox.example")
        kind, user_data_dir, kwargs = chromium.calls[0]
        self.assertEqual(kind, "persistent")
        self.assertTrue(user_data_dir.endswith("/coto-profiles/coto-1"))
        self.assertEqual(kwargs["executable_path"], wrapper)
        self.assertEqual(set(kwargs["env"]), {"PATH", "DISPLAY", "CHROMIUM_BINARY"})

    async def test_lv_iso_2_a_missing_wrapper_does_not_launch(self):
        import tempfile
        from unittest.mock import patch

        from coto_live import run_live
        from coto_real import coto_real_worker

        chromium = _Chromium()
        _install_playwright(chromium)
        with tempfile.TemporaryDirectory() as tmp:
            missing = os.path.join(tmp, "missing.sh")
            job = {
                "job_id": "job-iso",
                "account_id": "coto-1",
                "items": [{"name": "Leche", "quantity": 1}],
                "delivery": {"postalCode": "1425", "street": "Calle", "city": "CABA"},
                "city": "CABA",
                "fulfillment": "home",
            }
            env = {
                "MANUAL_CHROMIUM_WRAPPER": missing,
                "COTO_REAL_LIVE": "1",
                "OPERATOR_COTO_1_USER": "ops-user",
                "OPERATOR_COTO_1_PASSWORD": "ops-secret",
            }
            with patch.dict(os.environ, env, clear=False):
                out = await run_live(job, user="ops-user", password="ops-secret", token="", origin="https://sandbox.example")
                await coto_real_worker(job)
        self.assertEqual(out["phase"], "login")
        self.assertEqual(out["result"]["code"], "ops_unavailable")
        self.assertEqual(job["phase"], "login")
        self.assertEqual(job["result"]["code"], "ops_unavailable")
        self.assertEqual(chromium.calls, [])


async def _done(*_args, **_kwargs):
    return {"status": "done", "phase": "placed", "result": {"payment": "placed"}}


if __name__ == "__main__":
    unittest.main()
