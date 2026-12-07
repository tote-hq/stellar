"""LV-01…LV-08. LV-09 is the web status test."""

import asyncio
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


if __name__ == "__main__":
    unittest.main()
