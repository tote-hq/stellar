"""Coto real worker: phase order, AV5 log, 60s refund, no card in the result."""

import asyncio
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from coto_live import LiveCotoDriver, _is_name_search
from coto_real import (
    NEEDS_HUMAN_MS,
    NEEDS_SHOPPER_MS,
    OPERATOR_WAIT_MS,
    consume_screen_ticket,
    issue_screen_ticket,
    phase_order_ok,
    public_job,
    request_resume,
    run_coto_real,
    screen_url,
    watch_coto_viewer,
)


class Scripted:
    def __init__(self, steps=None, polls=None):
        self.steps = steps or {}
        self.polls = list(polls or [])
        self.calls = []

    async def _step(self, name):
        self.calls.append(name)
        return self.steps.get(name, {"ok": True})

    async def login(self):
        return await self._step("login")

    async def delivery(self, address):
        self.address = address
        self.delivery_calls = getattr(self, "delivery_calls", 0) + 1
        if self.delivery_calls > 1 and getattr(self, "answer", None):
            return {"ok": True}
        return await self._step("delivery")

    async def empty_cart(self):
        return await self._step("empty_cart")

    async def shop(self, items):
        self.items = items
        return await self._step("shop")

    async def checkout(self):
        return await self._step("checkout")

    async def payment(self):
        return await self._step("payment")

    async def poll(self, where=None):
        self.poll_where = where
        if self.polls:
            return self.polls.pop(0)
        return {"waiting": True}

    async def apply_answer(self, field_ref, value):
        self.answer = (field_ref, value)
        return {"ok": True}


def run(driver, logs, clock):
    async def sleep(_seconds):
        clock["t"] += 1_000

    job = {"job_id": "job1", "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
           "delivery": {"postalCode": "1425", "street": "Calle", "city": "CABA"}}
    out = asyncio.run(run_coto_real(
        job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=logs.append,
        token="tok", origin="https://sandbox.example",
    ))
    return job, out


class CotoRealTest(unittest.TestCase):
    def test_delivery_runs_before_shop_and_a_placed_id_settles_the_shape(self):
        driver = Scripted({"payment": {"placed": "C-100"}})
        logs = []
        _job, out = run(driver, logs, {"t": 0})
        self.assertLess(driver.calls.index("delivery"), driver.calls.index("shop"))
        self.assertTrue(phase_order_ok(out["result"]["phases"]))
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["store_order_id"], "C-100")
        self.assertNotIn("4242424242424242", json.dumps(out))
        self.assertNotIn("Calle", json.dumps(out))
        self.assertEqual(logs, [])

    def test_shop_without_delivery_is_phase_order(self):
        self.assertFalse(phase_order_ok(["login", "shop"]))
        self.assertTrue(phase_order_ok(["login", "delivery", "shop"]))

    def test_needs_human_logs_the_url_and_a_timeout_refunds(self):
        driver = Scripted({"payment": {"needs_human": True}})
        logs = []
        clock = {"t": 0}

        async def jump(_seconds):
            clock["t"] += NEEDS_HUMAN_MS + 1

        job = {"job_id": "job1", "items": [{"sku": "1"}], "delivery": {"street": "Calle"}}
        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=jump, log=logs.append,
            token="tok", origin="https://sandbox.example",
        ))
        self.assertIn("phase=payment code=needs_human", logs)
        self.assertFalse(any("admin_viewer_url" in line for line in logs))
        self.assertFalse(any("sig=" in line for line in logs))
        self.assertTrue(any("code=needs_human_timeout" in line for line in logs))
        self.assertNotIn("admin_viewer_url", json.dumps(out))
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        shown = public_job({"job_id": "job1", "status": "failed", "phase": "payment", "result": {
            "code": "needs_human_timeout", "admin_viewer_url": "https://sandbox.example/viewer/?job=job1",
            "payment": "not_attempted", "street": "Calle", "pan": "4111111111111111",
        }})
        blob = json.dumps(shown)
        self.assertNotIn("viewer", blob)
        self.assertNotIn("Calle", blob)
        self.assertNotIn("4111", blob)
        self.assertIn("needs_human_timeout", blob)

    def test_a_cleared_challenge_can_still_place(self):
        # A cleared login runs that phase once more, then the basket can still place.
        driver = Scripted({"payment": {"placed": "C-7"}}, polls=[{"cleared": True}])
        logins = {"n": 0}

        async def login():
            logins["n"] += 1
            driver.calls.append("login")
            if logins["n"] == 1:
                return {"needs_human": True}
            return {"ok": True}

        driver.login = login
        logs = []
        _job, out = run(driver, logs, {"t": 0})
        self.assertEqual(logins["n"], 2)
        self.assertEqual(out["result"]["store_order_id"], "C-7")
        self.assertEqual(logs[0], "phase=login code=needs_human")
        self.assertFalse(any("admin_viewer_url" in line for line in logs))

    def test_a_job_without_a_card_reaches_payment_and_places(self):
        driver = Scripted({"payment": {"placed": "C-100"}})
        logs = []
        _job, out = run(driver, logs, {"t": 0})
        self.assertIn("payment", driver.calls)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["payment"], "placed")
        self.assertEqual(out["result"]["store_order_id"], "C-100")
        self.assertNotIn("ops_unavailable", json.dumps(out))
        self.assertNotIn("fail", out["phase"])

    def test_a_job_card_stays_off_the_public_job(self):
        shown = public_job({
            "job_id": "job1",
            "status": "running",
            "phase": "needs_shopper",
            "card": {"pan": "4242424242424242"},
            "prompt": {"label": "¿Celular?", "fieldRef": "phone", "options": None},
        })
        blob = json.dumps(shown)
        self.assertNotIn("4242", blob)
        self.assertEqual(shown["prompt"]["label"], "¿Celular?")
        self.assertNotIn("card", shown)

    def test_coto_chromium_uses_the_vnc_display(self):
        from coto_live import browser_env

        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("DISPLAY", None)
            self.assertEqual(browser_env()["DISPLAY"], ":99")
            os.environ["DISPLAY"] = ":7"
            self.assertEqual(browser_env()["DISPLAY"], ":7")

    def test_the_deadline_renews_past_sixty_seconds_while_someone_is_watching(self):
        driver = Scripted({"payment": {"needs_human": True}})
        clock = {"t": 0}
        job = {"job_id": "job1", "items": [{"sku": "1"}], "delivery": {"street": "Calle"}}

        async def tick(_seconds):
            clock["t"] += 1_000
            if clock["t"] == 30_000:
                job["viewer_seen"] = 30_000
            if clock["t"] >= 70_000:
                driver.polls.append({"cleared": True})

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=tick, log=lambda _line: None,
            token="tok", origin="https://sandbox.example",
        ))
        self.assertGreaterEqual(clock["t"], 61_000)
        self.assertNotEqual(out["result"]["code"], "needs_human_timeout")

    def test_a_watched_screen_still_stops_at_thirty_minutes(self):
        # A viewer no longer renews a screen challenge. The ceiling is the
        # operator wait, not the shopper-question cap.
        driver = Scripted({"payment": {"needs_human": True}})
        clock = {"t": 0}
        steps = {"n": 0}
        job = {
            "job_id": "job1", "items": [{"sku": "1"}], "delivery": {"street": "Calle"},
            "viewer_seen": 10**12,
        }

        async def jump(_seconds):
            steps["n"] += 1
            if steps["n"] > 3:
                raise AssertionError("deadline was not capped")
            clock["t"] = OPERATOR_WAIT_MS + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=jump, log=lambda _line: None,
            token="tok", origin="https://sandbox.example",
        ))
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertLessEqual(steps["n"], 3)

    def test_a_screen_ticket_is_single_use_job_bound_and_stays_out_of_the_log(self):
        open_job = {"job_id": "ab" * 16, "status": "running", "phase": "needs_human", "mode": "coto_real"}
        token = issue_screen_ticket(open_job, 1_000)
        self.assertRegex(token, r"^[A-Za-z0-9_-]{40,64}$")
        self.assertFalse(consume_screen_ticket(token, "other-job", 1_001))
        self.assertTrue(consume_screen_ticket(token, open_job["job_id"], 1_001))
        self.assertFalse(consume_screen_ticket(token, open_job["job_id"], 1_001))
        done = {"job_id": "cd" * 16, "status": "done", "phase": "placed", "mode": "coto_real"}
        done_token = issue_screen_ticket(done, 1_000)
        self.assertRegex(done_token, r"^[A-Za-z0-9_-]{40,64}$")
        self.assertTrue(consume_screen_ticket(done_token, done["job_id"], 1_001))
        self.assertIsNone(issue_screen_ticket({"status": "done", "phase": "placed"}, 1_000))
        leaked = issue_screen_ticket(open_job, 2_000)
        logs = []
        driver = Scripted({"payment": {"needs_human": True}})
        clock = {"t": 0}

        async def jump(_seconds):
            clock["t"] += NEEDS_HUMAN_MS + 1

        out = asyncio.run(run_coto_real(
            {"job_id": "job1", "items": [{"sku": "1"}], "delivery": {"street": "Calle"}},
            driver, now_ms=lambda: clock["t"], sleep=jump, log=logs.append,
            token="tok", origin="https://sandbox.example",
        ))
        blob = "\n".join(logs) + json.dumps(out) + json.dumps(public_job(open_job))
        self.assertNotIn(leaked, blob)
        self.assertNotIn("ticket=", blob)

    def test_watching_stops_when_the_job_closes(self):
        job = {"job_id": "ab" * 16, "status": "running", "phase": "needs_human", "mode": "coto_real"}
        clock = {"t": 0}

        async def tick(_seconds):
            clock["t"] += 1_000
            if clock["t"] >= 2_000:
                job["status"] = "failed"
                # screen_open ignores status. The watcher returns only when
                # the job is no longer coto_real.
                job["mode"] = "closed"

        asyncio.run(watch_coto_viewer(job, tick, lambda: clock["t"]))
        self.assertEqual(job["viewer_seen"], 1_000)
        self.assertEqual(job["status"], "failed")

    def test_screen_url_names_the_job_and_carries_no_expiry(self):
        url = screen_url("abc", "https://sandbox.example")
        query = parse_qs(urlsplit(url).query)
        self.assertEqual(query["job"], ["abc"])
        self.assertEqual(query["part"], ["screen"])
        self.assertNotIn("exp", query)
        self.assertNotIn("sig", query)
        self.assertNotIn("exp=", url)
        self.assertNotIn("sig=", url)

    def test_watch_leaves_viewer_seen_alone_after_needs_human_and_stays_while_coto_real(self):
        job = {
            "job_id": "ab" * 16,
            "status": "done",
            "phase": "placed",
            "mode": "coto_real",
            "viewer_seen": 7,
        }
        sleeps = {"n": 0}

        async def tick(_seconds):
            sleeps["n"] += 1
            if sleeps["n"] >= 3:
                job.pop("mode")

        asyncio.run(watch_coto_viewer(job, tick, lambda: 9_000))
        self.assertEqual(job["viewer_seen"], 7)
        self.assertGreaterEqual(sleeps["n"], 3)

    def test_viewer_js_does_not_open_a_socket_without_a_connect_message(self):
        src = (Path(__file__).parent / "viewer" / "viewer.js").read_text()
        before, after = src.split("if (event.data?.type !== 'changuito-viewer-connect') return;", 1)
        self.assertNotIn("new RFB", before)
        self.assertIn("new RFB", after)
        self.assertNotIn("new WebSocket", src)

    def test_needs_shopper_timeout_refunds_and_a_matching_answer_resumes(self):
        driver = Scripted({"checkout": {"needs_shopper": {
            "label": "Notas para la carnicería",
            "field_ref": "butcher_notes",
            "options": None,
        }}})
        clock = {"t": 0}

        async def jump(_seconds):
            clock["t"] += NEEDS_SHOPPER_MS + 1

        job = {"job_id": "job1", "items": [{"sku": "1"}], "delivery": {"street": "Calle", "city": "CABA"}}
        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=jump, log=lambda _line: None,
            token="tok", origin="https://sandbox.example",
        ))
        self.assertEqual(out["result"]["code"], "needs_shopper_timeout")
        self.assertNotIn("4242", json.dumps(out))

        answered = Scripted({"checkout": {"needs_shopper": {
            "label": "Notas para la carnicería",
            "field_ref": "butcher_notes",
            "options": None,
        }}, "payment": {"placed": "C-9"}})
        clock2 = {"t": 0}
        job2 = {"job_id": "job2", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}

        async def reply(_seconds):
            job2["shopper_answer"] = {"field_ref": "butcher_notes", "value": "picada"}
            clock2["t"] += 1_000

        out2 = asyncio.run(run_coto_real(
            job2, answered, now_ms=lambda: clock2["t"], sleep=reply, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(answered.answer, ("butcher_notes", "picada"))
        self.assertEqual(out2["result"]["store_order_id"], "C-9")

    def test_pickup_sends_the_city_without_a_street(self):
        driver = Scripted()
        clock = {"t": 0}
        job = {"job_id": "job4", "fulfillment": "pickup", "city": "CABA", "items": [{"sku": "1"}]}

        async def pause(_seconds):
            clock["t"] += 1_000

        asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=pause, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(driver.address.get("city"), "CABA")
        self.assertEqual(driver.address.get("fulfillment"), "pickup")
        self.assertNotIn("street", driver.address)
        self.assertNotIn("city", public_job(job))

    def test_a_delivery_answer_runs_delivery_again_before_shop(self):
        driver = Scripted({"delivery": {"needs_shopper": {
            "label": "¿En qué sucursal retirás?",
            "field_ref": "pickup_branch",
            "options": [{"label": "ABASTO", "value": "ABASTO"}],
        }}, "payment": {"placed": "C-3"}})
        clock = {"t": 0}
        job = {"job_id": "job3", "fulfillment": "pickup", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}

        async def reply(_seconds):
            job["shopper_answer"] = {"field_ref": "pickup_branch", "value": "ABASTO"}
            clock["t"] += 1_000

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=reply, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(driver.address.get("city"), "CABA")
        self.assertGreaterEqual(driver.delivery_calls, 2)
        self.assertEqual(driver.address.get("pickup_branch"), "ABASTO")
        self.assertLess(driver.calls.index("delivery"), driver.calls.index("shop"))
        self.assertEqual(out["result"]["store_order_id"], "C-3")


    def test_worker_prints_one_gate_line_each_and_still_fails_closed(self):
        import io
        import os
        from contextlib import redirect_stdout
        from unittest.mock import patch

        from coto_real import coto_real_worker

        job = {"job_id": "job-gates", "items": []}
        buf = io.StringIO()
        env = {"COTO_REAL_LIVE": "0", "OPERATOR_COTO_1_USER": "", "OPERATOR_COTO_1_PASSWORD": "present"}
        with patch.dict(os.environ, env, clear=False):
            with redirect_stdout(buf):
                asyncio.run(coto_real_worker(job))
        text = buf.getvalue()
        self.assertEqual(text.count("coto-pay gate=COTO_REAL_LIVE"), 1)
        self.assertEqual(text.count("coto-pay gate=OPERATOR_COTO_1_USER"), 1)
        self.assertNotIn("coto-pay gate=job_card", text)
        self.assertNotIn("coto-pay gate=OPERATOR_COTO_1_PASSWORD", text)
        self.assertNotIn("ops_unavailable", text)
        self.assertNotIn("present", text)
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["result"]["code"], "ops_unavailable")
        self.assertIsNone(job["result"]["store_order_id"])

    def test_worker_crash_logs_class_and_frame_without_the_message(self):
        import io
        import os
        from contextlib import redirect_stdout
        from unittest.mock import patch

        from coto_real import coto_real_worker

        async def crashing_run_live(*_args, **_kwargs):
            raise RuntimeError("secret-ish text")

        job = {"job_id": "job-crash", "items": [{"name": "Leche", "sku": "1"}]}
        env = {"COTO_REAL_LIVE": "1", "OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-secret"}
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=False):
            with patch("coto_live.run_live", crashing_run_live):
                with redirect_stdout(buf):
                    asyncio.run(coto_real_worker(job))
        text = buf.getvalue()
        self.assertIn("coto-pay crash=RuntimeError at=test_coto_real.py:", text)
        self.assertIn("in crashing_run_live", text)
        self.assertNotIn("secret-ish", text)
        self.assertNotIn("ops-secret", text)
        self.assertEqual(job["result"]["code"], "ops_unavailable")

    def test_live_off_never_calls_run_live(self):
        import os
        from unittest.mock import patch

        from coto_real import coto_real_worker

        called = {"n": 0}

        async def fake_run_live(*_args, **_kwargs):
            called["n"] += 1
            return {}

        job = {"job_id": "job-off", "items": [{"sku": "1"}]}
        env = {"COTO_REAL_LIVE": "0", "OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-secret"}
        with patch.dict(os.environ, env, clear=False):
            with patch("coto_live.run_live", fake_run_live):
                asyncio.run(coto_real_worker(job))
        self.assertEqual(called["n"], 0)
        self.assertEqual(job["result"]["code"], "ops_unavailable")
        self.assertNotIn("ops-secret", json.dumps(public_job(job)))

    def test_worker_places_without_a_job_card_when_live(self):
        import os
        from unittest.mock import patch

        from coto_real import coto_real_worker

        seen = {}

        async def fake_run_live(job, **kwargs):
            seen["launched"] = True
            seen["kwargs"] = kwargs
            return {
                "status": "done",
                "phase": "placed",
                "result": {
                    "payment": "placed",
                    "store_order_id": "C-100",
                    "code": None,
                    "phases": ["login", "delivery", "empty_cart", "shop", "checkout", "payment"],
                    "reached_payment": True,
                    "items_added": 1,
                },
            }

        job = {"job_id": "job-live", "items": [{"name": "Leche", "quantity": 1, "sku": "1"}]}
        env = {"COTO_REAL_LIVE": "1", "OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-secret"}
        with patch.dict(os.environ, env, clear=False):
            with patch("coto_live.run_live", fake_run_live):
                asyncio.run(coto_real_worker(job))
        self.assertTrue(seen.get("launched"))
        self.assertNotIn("card", seen["kwargs"])
        self.assertEqual(job["status"], "done")
        self.assertEqual(job["result"]["store_order_id"], "C-100")
        self.assertNotIn("card", job)
        self.assertNotIn("ops-secret", json.dumps(public_job(job)))

    def test_a_sentinel_card_never_appears_in_logs_or_the_public_job(self):
        sentinel = "SENTINEL-CARD-VALUE"
        driver = Scripted({"payment": {"placed": "C-100"}})
        logs = []
        clock = {"t": 0}

        async def sleep(_seconds):
            clock["t"] += 1_000

        job = {
            "job_id": "job-sentinel",
            "items": [{"sku": "1"}],
            "delivery": {"city": "CABA", "street": "Calle"},
            "card": {"pan": sentinel, "cvv": sentinel, "holder": sentinel},
        }
        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=logs.append,
            token="tok", origin="https://sandbox.example",
        ))
        blob = "\n".join(logs) + json.dumps(out) + json.dumps(public_job(job))
        self.assertNotIn(sentinel, blob)
        self.assertEqual(out["result"]["store_order_id"], "C-100")

    def test_payment_does_not_fill_a_card_number(self):
        import inspect
        import re

        from coto_live import LiveCotoDriver

        source = inspect.getsource(LiveCotoDriver.payment)
        self.assertNotIn("pan", source)
        self.assertNotIn(".fill(", source)

        class Loc:
            def __init__(self, page, kind, pattern, names):
                self.page = page
                self.kind = kind
                self.pattern = pattern
                self.names = names
                self.first = self

            def _matches(self):
                if self.pattern is None:
                    return bool(self.names)
                return any(self.pattern.search(name) for name in self.names)

            async def count(self):
                return 1 if self._matches() else 0

            async def is_visible(self):
                return self._matches()

            async def fill(self, value):
                label = self.pattern.pattern if hasattr(self.pattern, "pattern") else str(self.pattern)
                self.page.fills.append((label, value))

            async def click(self):
                self.page.clicks.append(self.kind)

        class Page:
            def __init__(self, labels=(), radios=(), options=()):
                self.labels = tuple(labels)
                self.radios = tuple(radios)
                self.options = tuple(options)
                self.fills = []
                self.clicks = []

            def get_by_label(self, pattern):
                return Loc(self, "label", pattern, self.labels)

            def get_by_role(self, role, name=None):
                names = self.radios if role == "radio" else self.options if role == "option" else ()
                return Loc(self, role, name, names)

        async def pay(page):
            driver = LiveCotoDriver(page, "ops-user", "ops-secret")

            class Boom(dict):
                def __getitem__(self, key):
                    raise AssertionError(key)

            driver.card = Boom()
            return await driver.payment()

        empty = Page()
        empty_out = asyncio.run(pay(empty))
        self.assertEqual(empty_out, {"needs_human": True})
        self.assertEqual(empty.fills, [])

        cvv = Page(labels=("CVV",))
        cvv_out = asyncio.run(pay(cvv))
        self.assertEqual(cvv_out, {"needs_human": True})
        self.assertEqual(cvv.fills, [])
        for label, _value in cvv.fills:
            self.assertIsNone(re.search(r"n[uú]mero de tarjeta", label, re.I))

    def test_WAIT_1_a_screen_challenge_waits_thirty_minutes_without_a_viewer(self):
        driver = Scripted({"login": {"needs_human": True}})
        opened = 5_000
        clock = {"t": opened}
        job = {"job_id": "job-wait-1", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}
        marks = {}

        async def sleep(_seconds):
            if "waiting" not in marks:
                clock["t"] = opened + 29 * 60_000
                marks["waiting"] = (job.get("status"), job.get("phase"))
                return
            clock["t"] = opened + OPERATOR_WAIT_MS

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(marks["waiting"], ("running", "needs_human"))
        self.assertNotIn("viewer_seen", job)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_WAIT_2_an_otp_challenge_still_ends_at_the_store_expiry(self):
        driver = Scripted({"login": {"needs_human": True}})

        async def classify():
            return "otp"

        driver.classify = classify
        clock = {"t": 0}
        job = {"job_id": "job-wait-2", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}
        sleeps = {"n": 0}

        async def sleep(_seconds):
            sleeps["n"] += 1
            if sleeps["n"] > 2:
                raise AssertionError("otp waited past the store expiry")
            expires = job["challenge"]["expires_at"]
            if sleeps["n"] == 1:
                self.assertEqual(expires, 5 * 60_000)
                self.assertEqual(job.get("phase"), "needs_human")
                clock["t"] = expires - 60_000
                return
            self.assertEqual(job.get("phase"), "needs_human")
            clock["t"] = expires

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(sleeps["n"], 2)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_WAIT_3_an_unknown_challenge_expires_in_thirty_minutes(self):
        driver = Scripted({"login": {"needs_human": True}})
        clock = {"t": 8_000}
        job = {"job_id": "job-wait-3", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}
        seen = {}

        async def sleep(_seconds):
            seen["expires_at"] = job["challenge"]["expires_at"]
            seen["kind"] = job["challenge"]["kind"]
            clock["t"] = seen["expires_at"] + 1

        asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(seen["kind"], "unknown")
        self.assertEqual(seen["expires_at"], 8_000 + OPERATOR_WAIT_MS)

    def test_WAIT_4_a_configured_screen_stays_open_at_44_minutes_and_times_out_at_45(self):
        wait = 45 * 60_000
        driver = Scripted({"login": {"needs_human": True}})
        opened = 5_000
        clock = {"t": opened}
        job = {
            "job_id": "job-wait-4",
            "items": [{"sku": "1"}],
            "delivery": {"city": "CABA"},
            "operator_wait_ms": wait,
        }
        marks = {}

        async def sleep(_seconds):
            if "open" not in marks:
                clock["t"] = opened + 44 * 60_000
                marks["open"] = (
                    job.get("status"),
                    job.get("phase"),
                    job["challenge"]["expires_at"],
                )
                return
            clock["t"] = opened + wait

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(marks["open"][:2], ("running", "needs_human"))
        self.assertEqual(marks["open"][2], opened + wait)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_WAIT_5_a_job_without_operator_wait_uses_thirty_minutes(self):
        driver = Scripted({"login": {"needs_human": True}})
        opened = 8_000
        clock = {"t": opened}
        job = {"job_id": "job-wait-5", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}
        seen = {}

        async def sleep(_seconds):
            seen["expires_at"] = job["challenge"]["expires_at"]
            clock["t"] = opened + OPERATOR_WAIT_MS

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertNotIn("operator_wait_ms", job)
        self.assertEqual(seen["expires_at"], opened + OPERATOR_WAIT_MS)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_RESUME_1_the_same_unknown_on_login_runs_login_again(self):
        driver = Scripted()
        logins = {"n": 0}
        challenge_on_second = {}

        async def login():
            logins["n"] += 1
            driver.calls.append("login")
            if logins["n"] == 1:
                return {"needs_human": True}
            challenge_on_second["value"] = job.get("challenge")
            return {"ok": True}

        async def classify():
            return "unknown"

        driver.login = login
        driver.classify = classify
        clock = {"t": 0}
        job = {"job_id": "job-resume-1", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}
        armed = {"done": False}

        async def sleep(_seconds):
            if not armed["done"]:
                self.assertEqual(request_resume(job), "accepted")
                armed["done"] = True
                return
            clock["t"] += 1_000

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(logins["n"], 2)
        self.assertIsNone(challenge_on_second["value"])
        self.assertNotEqual(out["result"]["code"], "needs_human_timeout")

    def test_RESUME_2_payment_keeps_waiting_when_the_look_reports_nothing(self):
        driver = Scripted()
        pays = {"n": 0}

        async def payment():
            pays["n"] += 1
            driver.calls.append("payment")
            return {"needs_human": True}

        async def classify():
            return "unknown"

        async def poll(_where=None):
            driver.poll_where = _where
            return {"waiting": True}

        driver.payment = payment
        driver.classify = classify
        driver.poll = poll
        clock = {"t": 0}
        job = {"job_id": "job-resume-2", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}
        armed = {"done": False}

        async def sleep(_seconds):
            if not armed["done"]:
                self.assertEqual(request_resume(job), "accepted")
                armed["done"] = True
                return
            self.assertEqual(job.get("phase"), "needs_human")
            self.assertEqual(job.get("challenge", {}).get("kind"), "unknown")
            clock["t"] = OPERATOR_WAIT_MS + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(pays["n"], 1)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_RESUME_3_payment_places_when_the_look_reports_placed(self):
        driver = Scripted()
        pays = {"n": 0}

        async def payment():
            pays["n"] += 1
            driver.calls.append("payment")
            return {"needs_human": True}

        async def classify():
            return "unknown"

        async def poll(_where=None):
            return {"placed": "C-42"}

        driver.payment = payment
        driver.classify = classify
        driver.poll = poll
        clock = {"t": 0}
        job = {"job_id": "job-resume-3", "items": [{"sku": "1"}], "delivery": {"city": "CABA"}}
        armed = {"done": False}

        async def sleep(_seconds):
            if not armed["done"]:
                self.assertEqual(request_resume(job), "accepted")
                armed["done"] = True
            clock["t"] += 1_000

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(pays["n"], 1)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["store_order_id"], "C-42")
        self.assertEqual(out["result"]["payment"], "placed")

    def test_coto_real_post_does_not_require_or_store_a_card(self):
        from pathlib import Path

        source = Path("server.py").read_text()
        branch = source.split("if body.mode == 'coto_real':", 1)[1].split("if body.shopper is None:", 1)[0]
        self.assertNotIn("card", branch)


def _sandbox_deps():
    try:
        import fastapi  # noqa: F401
    except ModuleNotFoundError:
        return False
    return True


@unittest.skipUnless(_sandbox_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class CotoRealPostTest(unittest.IsolatedAsyncioTestCase):
    async def test_post_accepts_a_job_without_a_card_and_discards_one(self):
        from server import JobIn, create, jobs

        no_card = JobIn(
            order_id="order-no-card-128",
            items=[{"name": "Leche", "quantity": 1, "sku": "1"}],
            mode="coto_real",
            fulfillment="pickup",
            city="CABA",
            account_id="coto-1",
        )
        with patch.dict(os.environ, {"OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-pass"}):
            created = await create(no_card)
            self.assertIn("job_id", created)
            stored = jobs[created["job_id"]]
            self.assertEqual(stored["mode"], "coto_real")
            self.assertNotIn("card", stored)

            sent = "0000000000000001"
            with_card = JobIn(
                order_id="order-discard-card-128",
                items=[{"name": "Leche", "quantity": 1, "sku": "1"}],
                mode="coto_real",
                fulfillment="pickup",
                city="CABA",
                account_id="coto-1",
                card={
                    "pan": sent,
                    "cvv": "000",
                    "exp_month": "01",
                    "exp_year": "30",
                    "holder": "SENTINEL",
                    "kind": "debit",
                },
            )
            created2 = await create(with_card)
            stored2 = jobs[created2["job_id"]]
            self.assertNotEqual(created2["job_id"], created["job_id"])
            self.assertNotIn("card", stored2)
            blob = json.dumps(stored2)
            self.assertNotIn(sent, blob)
            self.assertNotIn("SENTINEL", blob)
            jobs.pop(created["job_id"], None)
            jobs.pop(created2["job_id"], None)

    async def test_a_catalog_url_is_kept_and_a_missing_one_is_left_out(self):
        from server import JobIn, create, jobs

        body = JobIn(
            order_id="order-catalog-url-146",
            items=[
                {"name": "Leche", "quantity": 1, "sku": "1", "url": "https://www.coto.com.ar/product/leche"},
                {"name": "Manteca TONADITA 100 g", "quantity": 1, "sku": "2"},
            ],
            mode="coto_real",
            fulfillment="pickup",
            city="CABA",
            account_id="coto-1",
        )
        with patch.dict(os.environ, {"OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-pass"}):
            created = await create(body)
        try:
            stored = jobs[created["job_id"]]
            self.assertEqual(stored["items"][0]["url"], "https://www.coto.com.ar/product/leche")
            self.assertNotIn("url", stored["items"][1])
            self.assertNotIn("/producto/", json.dumps(stored["items"]))
        finally:
            jobs.pop(created["job_id"], None)

    async def test_operator_wait_is_stored_and_out_of_range_is_rejected(self):
        from pydantic import ValidationError

        from server import JobIn, create, jobs

        base = {
            "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
            "mode": "coto_real",
            "fulfillment": "pickup",
            "city": "CABA",
            "account_id": "coto-1",
        }
        with self.assertRaises(ValidationError):
            JobIn(order_id="order-wait-low-226", operator_wait_ms=60_000, **base)
        with self.assertRaises(ValidationError):
            JobIn(order_id="order-wait-high-226", operator_wait_ms=7_200_000, **base)

        body = JobIn(order_id="order-wait-ok-226", operator_wait_ms=45 * 60_000, **base)
        with patch.dict(os.environ, {"OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-pass"}):
            created = await create(body)
            try:
                self.assertEqual(jobs[created["job_id"]]["operator_wait_ms"], 45 * 60_000)
            finally:
                jobs.pop(created["job_id"], None)

            missing = JobIn(order_id="order-wait-absent-226", **base)
            created_missing = await create(missing)
            try:
                self.assertNotIn("operator_wait_ms", jobs[created_missing["job_id"]])
            finally:
                jobs.pop(created_missing["job_id"], None)


@unittest.skipUnless(_sandbox_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class CotoViewerRouteTest(unittest.IsolatedAsyncioTestCase):
    async def test_job_viewer_opens_a_placed_coto_job_and_404s_an_unknown_one(self):
        import io
        from contextlib import redirect_stdout

        from fastapi import HTTPException

        import server

        job_id = "cd" * 16
        server.jobs[job_id] = {
            "job_id": job_id,
            "mode": "coto_real",
            "status": "done",
            "phase": "placed",
        }
        try:
            with patch.dict(os.environ, {"SANDBOX_PUBLIC_URL": "https://sandbox.example"}):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    body = await server.job_viewer(job_id)
                query = parse_qs(urlsplit(body["url"]).query)
                self.assertEqual(query["job"], [job_id])
                self.assertEqual(query["part"], ["screen"])
                self.assertNotIn("exp", query)
                self.assertNotIn("sig", query)
                self.assertEqual(body["job_id"], job_id)
                self.assertTrue(body["url"].startswith("https://sandbox.example/viewer/"))
                self.assertRegex(body["ticket"], r"^[A-Za-z0-9_-]{40,64}$")
                self.assertNotIn(body["ticket"], body["url"])
                self.assertNotIn(body["ticket"], buf.getvalue())
                self.assertNotIn("viewer_seen", server.jobs[job_id])
                self.assertNotIn("viewer_exp", server.jobs[job_id])
                live_id = "ef" * 16
                server.jobs[live_id] = {
                    "job_id": live_id,
                    "mode": "coto_real",
                    "status": "running",
                    "phase": "needs_human",
                }
                live = await server.job_viewer(live_id)
                self.assertNotIn("exp=", live["url"])
                self.assertNotIn("sig=", live["url"])
                self.assertGreater(server.jobs[live_id]["viewer_seen"], 1)
                with self.assertRaises(HTTPException) as caught:
                    await server.job_viewer("missing-job")
                self.assertEqual(caught.exception.status_code, 404)
        finally:
            server.jobs.pop(job_id, None)
            server.jobs.pop("ef" * 16, None)


class _GotoPage:
    async def goto(self, *_args, **_kwargs):
        return None


class _BranchDriver(LiveCotoDriver):
    def __init__(self, rows):
        super().__init__(_GotoPage(), "ops-user", "ops-secret")
        self.rows = rows

    async def _branch_rows(self):
        return self.rows


VILLA_CRESPO_BRANCHES = [
    {"name": "Villa Crespo", "address": "Thames 100, Villa Crespo"},
    {"name": "Abasto", "address": "Av. Corrientes 3200"},
]


class LivePickupScreenTest(unittest.TestCase):
    def test_pickup_uses_branch_rows_and_an_empty_list_needs_a_person(self):
        driver = _BranchDriver(VILLA_CRESPO_BRANCHES)
        plan = asyncio.run(driver.delivery({"fulfillment": "pickup", "city": "Villa Crespo"}))
        options = plan["needs_shopper"]["options"]
        self.assertEqual(plan["needs_shopper"]["label"], "¿En qué sucursal retirás?")
        self.assertEqual(len(options), 2)
        self.assertTrue(options[0]["suggested"])
        self.assertFalse(options[1]["suggested"])

        empty = asyncio.run(_BranchDriver([]).delivery({"fulfillment": "pickup", "city": "Villa Crespo"}))
        self.assertTrue(empty.get("needs_human"))
        self.assertNotIn("needs_shopper", empty)
        self.assertNotIn("Villa Crespo", str(empty))
        self.assertNotIn("Abasto", str(empty))


class _Role:
    def __init__(self, names, page):
        self.names = list(names)
        self.page = page
        self.first = self

    async def count(self):
        return 1 if self.names else 0

    async def click(self):
        if self.names:
            self.page.remember_add(self.names[0])

    async def wait_for(self, state="visible", timeout=None):
        if not self.names:
            raise TimeoutError("add control")


class _BodyText:
    def __init__(self, page):
        self.page = page

    async def inner_text(self):
        return self.page.text


class _DetailTitle:
    def __init__(self, text):
        self.text = text
        self.first = self

    async def inner_text(self):
        return self.text


class _DetailMain:
    def __init__(self, page):
        self.page = page

    def get_by_role(self, role, name=None):
        return self.page.get_by_role(role, name=name)


class _Detail:
    """app-product-detail on a product page. Its h1 is the page's product name."""

    def __init__(self, page):
        self.page = page
        self.first = self

    async def wait_for(self, state="visible", timeout=None):
        if _is_name_search(self.page.url) or self.page._name_on_this_page() is None:
            raise TimeoutError("app-product-detail")

    def locator(self, selector):
        if selector == "h1":
            return _DetailTitle(self.page._name_on_this_page() or "")
        return _DetailMain(self.page)


class _ResultLink:
    def __init__(self, link):
        self.link = link
        self.first = self

    async def count(self):
        return 0 if self.link is None else 1

    async def inner_text(self):
        return self.link["name"]

    async def get_attribute(self, key):
        return self.link["href"]


class _ResultRow:
    def __init__(self, link):
        self.link = link

    def locator(self, selector):
        if "/_/R-" not in selector:
            return _ResultLink(None)
        return _ResultLink(self.link)


class _ResultList:
    def __init__(self, page):
        self.page = page
        self.first = self

    async def wait_for(self, state="visible", timeout=None):
        if not self.page.links:
            raise TimeoutError("constructor-result-item")

    async def count(self):
        return len(self.page.links)

    def nth(self, index):
        return _ResultRow(self.page.links[index])


# Catalog pages in LiveShopTest. A search result's name comes from its link.
_CATALOG_NAMES = {
    "https://www.coto.com.ar/product/leche": "Leche",
    "https://www.coto.com.ar/product/manteca": "Manteca TONADITA 100 g",
    "https://www.coto.com.ar/product/pan": "Pan lactal",
}


class _ShopPage:
    """Name searches list `constructor-result-item`. The cart API lists a click.

    A line whose Agregar was never clicked stays out of getCarrito. `admit`
    is the later read that shows a line the wait was holding for.
    """

    def __init__(self, buttons, links=None, late=False):
        # One screen reused, or one list of labels per product page.
        if buttons and isinstance(buttons[0], (list, tuple)):
            self.screens = [list(screen) for screen in buttons]
        else:
            self.screens = [list(buttons)]
        self.links = list(links or [])
        self.late = late
        self.revealed = not late
        self.gotos = []
        self.clicks = []
        self.added = []
        self.cart_reads = []
        self.url = ""
        self.text = ""

    async def goto(self, url, wait_until=None):
        self.gotos.append(url)
        self.url = url

    def locator(self, selector):
        if selector == "constructor-result-item" and _is_name_search(self.url):
            return _ResultList(self)
        if selector == "app-product-detail":
            return _Detail(self)
        return _BodyText(self)

    def _name_on_this_page(self):
        for link in self.links:
            if link.get("href") == self.url:
                return link.get("name")
        return _CATALOG_NAMES.get(self.url)

    def remember_add(self, label):
        self.clicks.append(label)
        name = self._name_on_this_page()
        if isinstance(name, str) and name:
            self.added.append(name)

    def admit(self, name):
        """getCarrito starts listing `name` without another click."""
        self.added.append(name)

    def _cart(self):
        items = {}
        for index, name in enumerate(self.added):
            items[f"id{index}"] = {
                "cantidad": 1,
                "total": 10,
                "producto": {"nombre": name, "skuId": f"sku{index}"},
            }
        return {"output": {"totalCarro": len(self.added), "productoItems": items}}

    async def evaluate(self, script, url=None):
        if not isinstance(url, str):
            return []
        self.cart_reads.append(url)
        if "getCarrito" not in url:
            return None
        return self._cart()

    def _labels(self):
        if self.late and not self.revealed:
            return []
        if len(self.screens) == 1:
            return self.screens[0]
        index = len(self.gotos) - 1
        if index < 0 or index >= len(self.screens):
            return []
        return self.screens[index]

    def get_by_role(self, role, name=None):
        if role != "button":
            return _Role([], self)
        if self.late and not self.revealed:
            role_obj = _Role([], self)

            async def wait_for(state="visible", timeout=None):
                self.revealed = True
                if not any(self.screens):
                    self.screens = [["Agregar"]]
                role_obj.names = [label for label in self._labels() if name is None or name.search(label)]
                if not role_obj.names:
                    raise TimeoutError("add control")

            role_obj.wait_for = wait_for
            return role_obj
        matched = [label for label in self._labels() if name is None or name.search(label)]
        return _Role(matched, self)


class _FlowDriver(LiveCotoDriver):
    """Real shop and delivery poll, with the other phases scripted."""

    def __init__(self, page, rows=None):
        super().__init__(page, "ops-user", "ops-secret")
        self.calls = []
        self.rows = rows

    async def login(self):
        self.calls.append("login")
        return {"ok": True}

    async def delivery(self, address):
        self.calls.append("delivery")
        if self.rows is not None:
            return await LiveCotoDriver.delivery(self, address)
        return {"ok": True}

    async def _branch_rows(self):
        if self.rows is not None:
            return self.rows
        return await super()._branch_rows()

    async def empty_cart(self):
        self.calls.append("empty_cart")
        return {"ok": True}

    async def shop(self, items):
        self.calls.append("shop")
        return await LiveCotoDriver.shop(self, items)

    async def checkout(self):
        self.calls.append("checkout")
        return {"ok": True}

    async def payment(self):
        self.calls.append("payment")
        return {"placed": "C-100"}


def _run_job(driver, job, sleep):
    clock = {"t": 0}

    async def tick(seconds):
        clock["t"] = await sleep(clock["t"], seconds)

    return asyncio.run(run_coto_real(
        job, driver, now_ms=lambda: clock["t"], sleep=tick, log=lambda _line: None,
        token="", origin="https://sandbox.example",
    ))


MANTECA = "Manteca TONADITA 100 g"


class LiveShopTest(unittest.TestCase):
    def test_shop_opens_a_catalog_url_and_searches_by_name_otherwise(self):
        page = _ShopPage(["Agregar"])
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        opened = asyncio.run(driver.shop([
            {"name": "Leche", "sku": "111", "url": "https://www.coto.com.ar/product/leche"},
        ]))
        self.assertEqual(opened, {"ok": True})
        self.assertEqual(page.gotos, ["https://www.coto.com.ar/product/leche"])
        self.assertEqual(page.clicks, ["Agregar"])
        self.assertEqual(page.added, ["Leche"])
        self.assertTrue(all("getCarrito" in url for url in page.cart_reads))

        missing = _ShopPage(["Agregar"])
        asyncio.run(LiveCotoDriver(missing, "ops-user", "ops-secret").shop([
            {"name": MANTECA, "sku": "222"},
        ]))
        self.assertEqual(missing.gotos, ["https://www.coto.com.ar/productos/manteca-tonadita-100-g"])
        self.assertNotIn("222", missing.gotos[0])
        self.assertNotIn("Ntt=", missing.gotos[0])
        self.assertNotIn("/producto/", missing.gotos[0])

        foreign = _ShopPage(
            ["Agregar al carrito"],
            links=[{"name": "Pan lactal", "href": "https://www.coto.com.ar/product/pan-lactal"}],
        )
        added = asyncio.run(LiveCotoDriver(foreign, "ops-user", "ops-secret").shop([
            {"name": "Pan lactal", "sku": "333", "url": "https://evil.example/product/pan"},
        ]))
        self.assertEqual(added, {"ok": True})
        self.assertEqual(foreign.gotos[0], "https://www.coto.com.ar/productos/pan-lactal")
        self.assertEqual(foreign.gotos[1], "https://www.coto.com.ar/product/pan-lactal")
        self.assertNotIn("333", foreign.gotos[0])
        self.assertNotIn("evil.example", " ".join(foreign.gotos))
        self.assertEqual(foreign.clicks, ["Agregar al carrito"])
        self.assertEqual(foreign.added, ["Pan lactal"])
        self.assertTrue(all("getCarrito" in url for url in foreign.cart_reads))

    def test_one_failing_line_names_that_line_and_does_not_attempt_payment(self):
        page = _ShopPage([["Agregar"], []])
        driver = _FlowDriver(page)
        job = {
            "job_id": "job-fail-line",
            "fulfillment": "pickup",
            "city": "CABA",
            "items": [
                {"name": "Leche", "sku": "1", "url": "https://www.coto.com.ar/product/leche"},
                {"name": MANTECA, "sku": "2", "url": "https://www.coto.com.ar/product/manteca"},
            ],
        }

        async def step(now, _seconds):
            return now + 1_000

        out = _run_job(driver, job, step)
        self.assertEqual(out["result"]["code"], "sku_rejected")
        self.assertEqual(out["result"]["failed_line"], MANTECA)
        self.assertEqual(out["result"]["payment"], "not_attempted")
        self.assertNotIn("payment", out["result"]["phases"])
        self.assertNotIn("checkout", driver.calls)
        self.assertNotIn("/producto/", " ".join(page.gotos))
        self.assertEqual(page.added, ["Leche"])
        self.assertNotIn(MANTECA, page.added)
        self.assertTrue(all("getCarrito" in url for url in page.cart_reads))

    def test_an_empty_branch_list_times_out_as_needs_human_and_never_shops(self):
        class Leaving(_GotoPage):
            def __init__(self):
                self.url = "https://www.coto.com.ar/agregar-domicilio"

            async def goto(self, url, wait_until=None):
                self.url = url

        page = Leaving()
        driver = _FlowDriver(page, rows=[])
        job = {
            "job_id": "job-empty-branches",
            "fulfillment": "pickup",
            "city": "Villa Crespo",
            "items": [{"name": MANTECA, "sku": "2", "url": "https://www.coto.com.ar/product/manteca"}],
        }

        async def jump(now, _seconds):
            # The address page redirects away with no branch checked.
            page.url = "https://www.coto.com.ar/carrito"
            return now + NEEDS_HUMAN_MS + 1

        out = _run_job(driver, job, jump)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertNotEqual(out["result"]["code"], "sku_rejected")
        self.assertNotIn("shop", driver.calls)
        self.assertNotIn("shop", out["result"]["phases"])

    def test_delivery_poll_clears_only_when_the_screen_is_done(self):
        # Home delivery still clears when the page is left. Pickup does not:
        # leaving agregar-domicilio with no chosen branch must keep waiting.
        class Still(_GotoPage):
            url = "https://www.coto.com.ar/agregar-domicilio"

        class Left(_GotoPage):
            url = "https://www.coto.com.ar/carrito"

        class Chosen(Still):
            async def evaluate(self, _script):
                return True

        waiting = asyncio.run(LiveCotoDriver(Still(), "ops-user", "ops-secret").poll("delivery"))
        self.assertEqual(waiting, {"waiting": True})
        home = LiveCotoDriver(Left(), "ops-user", "ops-secret")
        self.assertEqual(home._fulfillment, "home")
        cleared = asyncio.run(home.poll("delivery"))
        self.assertEqual(cleared, {"cleared": True})
        chosen = asyncio.run(LiveCotoDriver(Chosen(), "ops-user", "ops-secret").poll("delivery"))
        self.assertEqual(chosen, {"cleared": True})

        pickup = LiveCotoDriver(Left(), "ops-user", "ops-secret")
        pickup._fulfillment = "pickup"
        self.assertEqual(asyncio.run(pickup.poll("delivery")), {"waiting": True})

        class SeenThenLeft:
            def __init__(self):
                self.url = "https://www.coto.com.ar/agregar-domicilio"
                self.checked = True

            async def evaluate(self, _script):
                return self.checked

        page = SeenThenLeft()
        seen = LiveCotoDriver(page, "ops-user", "ops-secret")
        seen._fulfillment = "pickup"
        self.assertEqual(asyncio.run(seen.poll("delivery")), {"cleared": True})
        page.url = "https://www.coto.com.ar/carrito"
        page.checked = False
        self.assertEqual(asyncio.run(seen.poll("delivery")), {"cleared": True})

    def test_all_lines_added_goes_on_to_checkout_and_does_not_refund(self):
        page = _ShopPage(
            ["Agregar"],
            links=[{"name": MANTECA, "href": "https://www.coto.com.ar/product/manteca-tonadita"}],
        )
        driver = _FlowDriver(page)
        job = {
            "job_id": "job-all-lines",
            "fulfillment": "pickup",
            "city": "CABA",
            "items": [
                {"name": "Leche", "sku": "1", "url": "https://www.coto.com.ar/product/leche"},
                {"name": "Pan lactal", "sku": "3", "url": "https://www.coto.com.ar/product/pan"},
                {"name": MANTECA, "sku": "2"},
            ],
        }

        async def step(now, _seconds):
            return now + 1_000

        out = _run_job(driver, job, step)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["payment"], "placed")
        self.assertIsNone(out["result"]["code"])
        self.assertIn("checkout", driver.calls)
        self.assertEqual(page.gotos[2], "https://www.coto.com.ar/productos/manteca-tonadita-100-g")
        self.assertEqual(page.gotos[3], "https://www.coto.com.ar/product/manteca-tonadita")
        self.assertNotIn("Ntt=", " ".join(page.gotos))
        self.assertNotIn("/producto/", " ".join(page.gotos))
        self.assertEqual(page.added, ["Leche", "Pan lactal", MANTECA])
        self.assertTrue(all("getCarrito" in url for url in page.cart_reads))

    def test_a_late_add_control_is_still_clicked(self):
        page = _ShopPage([], late=True)
        added = asyncio.run(LiveCotoDriver(page, "ops-user", "ops-secret").shop([
            {"name": "Leche", "sku": "1", "url": "https://www.coto.com.ar/product/leche"},
        ]))
        self.assertEqual(added, {"ok": True})
        self.assertEqual(page.clicks, ["Agregar"])

    def test_favorites_listed_before_agregar_is_not_the_cart_click(self):
        page = _ShopPage(["Agregar a favoritos", "Agregar"])
        added = asyncio.run(LiveCotoDriver(page, "ops-user", "ops-secret").shop([
            {"name": "Leche", "sku": "1", "url": "https://www.coto.com.ar/product/leche"},
        ]))
        self.assertEqual(added, {"ok": True})
        self.assertEqual(page.clicks, ["Agregar"])
        self.assertNotIn("Agregar a favoritos", page.clicks)

    def test_search_opens_the_named_result_and_not_a_different_one(self):
        # Accent only. open_result matches through _normalize, which keeps "1 l" and "1l" apart.
        result = "Leche Larga Vida Parcialmente Descremada Liviana 1% La Serenísima 1l"
        line = "Leche Larga Vida Parcialmente Descremada Liviana 1% La Serenisima 1l"
        page = _ShopPage(
            [[], ["Agregar"]],
            links=[
                {"name": "Yogur bebible 1 l", "href": "https://www.coto.com.ar/product/yogur"},
                {"name": result, "href": "https://www.coto.com.ar/product/leche-serenisima"},
            ],
        )
        added = asyncio.run(LiveCotoDriver(page, "ops-user", "ops-secret").shop([
            {"name": line, "sku": "9"},
        ]))
        self.assertEqual(added, {"ok": True})
        self.assertEqual(
            page.gotos[0],
            "https://www.coto.com.ar/productos/leche-larga-vida-parcialmente-descremada-liviana-1-la-serenisima-1l",
        )
        self.assertNotIn("Ntt=", page.gotos[0])
        self.assertEqual(page.gotos[1], "https://www.coto.com.ar/product/leche-serenisima")
        self.assertNotIn("yogur", page.gotos[1])
        self.assertEqual(page.clicks, ["Agregar"])
        self.assertEqual(page.added, [result])
        self.assertTrue(all("getCarrito" in url for url in page.cart_reads))

    def test_a_search_with_no_matching_name_asks_a_person(self):
        page = _ShopPage(
            ["Agregar"],
            links=[{"name": "Yogur bebible 1 l", "href": "https://www.coto.com.ar/product/yogur"}],
        )
        line = "Leche Larga Vida Parcialmente Descremada Liviana 1% La Serenisima 1l"
        missed = asyncio.run(LiveCotoDriver(page, "ops-user", "ops-secret").shop([
            {"name": line, "sku": "9"},
        ]))
        self.assertEqual(missed, {"needs_human": True})
        self.assertNotIn("fail", missed)
        self.assertEqual(page.clicks, [])
        self.assertEqual(len(page.gotos), 1)

    def test_a_product_page_without_an_add_control_names_the_line(self):
        page = _ShopPage(["Comprar ahora"])
        rejected = asyncio.run(LiveCotoDriver(page, "ops-user", "ops-secret").shop([
            {"name": "Leche", "sku": "1", "url": "https://www.coto.com.ar/product/leche"},
        ]))
        self.assertEqual(rejected, {"fail": "sku_rejected", "line": "Leche"})
        self.assertEqual(page.clicks, [])

    def test_shop_poll_clears_only_on_the_cart_and_the_rest_is_added_once(self):
        line = "Leche Larga Vida Parcialmente Descremada Liviana 1% La Serenisima 1l"
        page = _ShopPage(
            ["Agregar"],
            links=[{"name": "Pan lactal", "href": "https://www.coto.com.ar/product/pan"}],
        )
        driver = _FlowDriver(page)
        job = {
            "job_id": "job-shop-wait",
            "fulfillment": "pickup",
            "city": "CABA",
            "items": [
                {"name": "Leche", "sku": "1", "url": "https://www.coto.com.ar/product/leche"},
                {"name": line, "sku": "9"},
                {"name": "Pan lactal", "sku": "3", "url": "https://www.coto.com.ar/product/pan"},
            ],
        }
        polls = {"n": 0}

        async def step(now, _seconds):
            polls["n"] += 1
            if polls["n"] == 1:
                self.assertEqual(await driver.poll("shop"), {"waiting": True})
                # Page text is not the cart. A payment sentence and the product name stay waiting.
                page.url = "https://www.coto.com.ar/checkout/ok"
                page.text = "pedido n° 12345678\n" + line
                self.assertEqual(await driver.poll("shop"), {"waiting": True})
                page.url = "https://www.coto.com.ar/carrito"
                page.text = "Leche\n" + line
                self.assertEqual(await driver.poll("shop"), {"waiting": True})
                self.assertNotIn(line, page.added)
                page.admit(line)
            return now + 1_000

        out = _run_job(driver, job, step)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["payment"], "placed")
        self.assertEqual(driver.calls.count("shop"), 2)
        self.assertEqual(page.clicks, ["Agregar", "Agregar"])
        self.assertIn(line, page.added)
        self.assertTrue(all("getCarrito" in url for url in page.cart_reads))
        self.assertNotIn("sku_rejected", str(out))

    def test_a_shop_wait_that_times_out_is_not_a_rejected_line(self):
        page = _ShopPage(["Agregar"], links=[])
        driver = _FlowDriver(page)
        line = "Leche Larga Vida Parcialmente Descremada Liviana 1% La Serenisima 1l"
        job = {
            "job_id": "job-shop-timeout",
            "fulfillment": "home",
            "items": [{"name": line, "sku": "9"}],
        }

        async def jump(now, _seconds):
            return now + NEEDS_HUMAN_MS + 1

        out = _run_job(driver, job, jump)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertNotIn("failed_line", out["result"])
        self.assertNotIn("payment", out["result"]["phases"])


class _LoginLocator:
    """Labels stay at count 0 until wait_for, or never appear."""

    def __init__(self, page, kind, pattern):
        self.page = page
        self.kind = kind
        self.pattern = pattern
        self.first = self

    def _pattern_text(self):
        pattern = self.pattern
        if hasattr(pattern, "pattern"):
            return pattern.pattern
        return "" if pattern is None else str(pattern)

    def _matches(self):
        if self.pattern is None:
            return False
        if self.kind == "label":
            labels = ("Documento / E-mail / Usuario", "Contraseña")
            return any(self.pattern.search(label) for label in labels)
        if self.kind == "button":
            return self.pattern.search("Ingresar") is not None
        return False

    def _visible(self):
        return self.page.form_ready and self._matches()

    def _is_user_label(self):
        return self.kind == "label" and "Documento" in self._pattern_text()

    async def count(self):
        return 1 if self._visible() else 0

    async def is_visible(self):
        return self._visible()

    async def wait_for(self, state="visible", timeout=None):
        if self.page.mode == "timeout":
            raise TimeoutError("login form")
        if self._visible():
            return
        if self.page.mode == "late" and self._is_user_label():
            self.page.form_ready = True
            return
        raise TimeoutError("login form")

    async def fill(self, value):
        self.page.fills.append(value)

    async def click(self):
        self.page.clicks.append("Ingresar" if self.kind == "button" else self.kind)


class _LoginPage:
    def __init__(self, mode):
        self.mode = mode
        self.form_ready = False
        self.fills = []
        self.clicks = []

    async def goto(self, _url, wait_until=None):
        return None

    async def wait_for_timeout(self, _ms):
        return None

    def get_by_label(self, pattern):
        return _LoginLocator(self, "label", pattern)

    def get_by_role(self, role, name=None):
        return _LoginLocator(self, role, name)


class LiveLoginWaitTest(unittest.TestCase):
    def test_LOGIN_WAIT_1_labels_appear_after_wait_and_login_submits(self):
        import re

        page = _LoginPage("late")
        user = page.get_by_label(re.compile(r"Documento|E-mail|Usuario", re.I))
        password = page.get_by_label(re.compile(r"Contraseña", re.I))
        self.assertEqual(asyncio.run(user.count()), 0)
        self.assertEqual(asyncio.run(password.count()), 0)
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        out = asyncio.run(driver.login())
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.fills.count("ops-user"), 1)
        self.assertEqual(page.fills.count("ops-secret"), 1)
        self.assertEqual(page.clicks, ["Ingresar"])

    def test_LOGIN_WAIT_2_a_missing_form_still_needs_a_human(self):
        page = _LoginPage("timeout")
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        out = asyncio.run(driver.login())
        self.assertEqual(out, {"needs_human": True})
        self.assertEqual(page.fills, [])

    def test_LOGIN_WAIT_3_login_does_not_log_the_user_or_the_password(self):
        import inspect

        source = inspect.getsource(LiveCotoDriver.login)
        self.assertNotIn("log(", source)
        self.assertNotIn("print(", source)


class OperatorCotoCredentialsTest(unittest.TestCase):
    """Every Coto account reads OPERATOR_COTO_<N>_* only; COTO_OPS_* is ignored (#275)."""

    USER = "USER-VALUE-SENTINEL"
    PASSWORD = "PASSWORD-VALUE-SENTINEL"
    LEGACY_USER = "LEGACY-USER-SENTINEL"
    LEGACY_PASSWORD = "LEGACY-PASSWORD-SENTINEL"
    _seen = []

    def _run(self, fn):
        import io
        from contextlib import redirect_stdout

        buf = io.StringIO()
        with redirect_stdout(buf):
            out = fn()
        text = buf.getvalue()
        OperatorCotoCredentialsTest._seen.append(text)
        return out, text

    def _new(self):
        return {"OPERATOR_COTO_1_USER": self.USER, "OPERATOR_COTO_1_PASSWORD": self.PASSWORD}

    def _legacy(self):
        return {"COTO_OPS_USER": self.LEGACY_USER, "COTO_OPS_PASSWORD": self.LEGACY_PASSWORD}

    def test_coto_1_reads_operator_coto_1_pair(self):
        from coto_real import credentials_for

        out, text = self._run(lambda: credentials_for("coto-1", self._new()))
        self.assertEqual(out, ("coto-1", self.USER, self.PASSWORD))
        self.assertNotIn("source=legacy", text)

    def test_coto_1_ignores_legacy_pair(self):
        from coto_real import credentials_for

        out, text = self._run(lambda: credentials_for("coto-1", self._legacy()))
        self.assertEqual(out, ("coto-1", "", ""))
        self.assertEqual(text, "")

    def test_new_pair_wins_over_legacy(self):
        from coto_real import credentials_for

        env = {**self._legacy(), **self._new()}
        out, text = self._run(lambda: credentials_for("coto-1", env))
        self.assertEqual(out, ("coto-1", self.USER, self.PASSWORD))
        self.assertNotIn("coto-creds", text)

    def test_incomplete_new_pair_is_not_completed_from_legacy(self):
        from coto_real import credentials_for

        env = {**self._legacy(), "OPERATOR_COTO_1_USER": self.USER, "OPERATOR_COTO_1_PASSWORD": ""}
        out, _text = self._run(lambda: credentials_for("coto-1", env))
        self.assertEqual(out, ("coto-1", self.USER, ""))

    def test_reported_ids_list_coto_1_once(self):
        from coto_real import reported_account_ids

        env = {
            **self._legacy(),
            **self._new(),
            "OPERATOR_COTO_2_USER": "u2-sentinel",
            "OPERATOR_COTO_2_PASSWORD": "p2-sentinel",
        }
        out, _text = self._run(lambda: reported_account_ids(env))
        self.assertEqual(out, ["coto-1", "coto-2"])
        legacy_only, _ = self._run(lambda: reported_account_ids(self._legacy()))
        self.assertEqual(legacy_only, [])
        mixed = {"OPERATOR_COTO_1_USER": self.USER, "COTO_OPS_PASSWORD": self.LEGACY_PASSWORD}
        none, _ = self._run(lambda: reported_account_ids(mixed))
        self.assertEqual(none, [])

    def test_gate_names_the_new_variable(self):
        from coto_real import coto_real_worker

        job = {"job_id": "job-gate-new", "items": []}
        with patch.dict(os.environ, {"COTO_REAL_LIVE": "1"}, clear=True):
            _out, text = self._run(lambda: asyncio.run(coto_real_worker(job)))
        self.assertIn("coto-pay gate=OPERATOR_COTO_1_USER", text)
        self.assertIn("coto-pay gate=OPERATOR_COTO_1_PASSWORD", text)
        self.assertNotIn("COTO_OPS", text)
        self.assertEqual(job["result"]["code"], "ops_unavailable")

    def test_login_captcha_is_a_stop_reason(self):
        from coto_real import _STOP_REASON_LABELS, _STOP_REASONS

        self.assertIn("login_captcha", _STOP_REASONS)
        copy = _STOP_REASON_LABELS["login_captcha"]
        self.assertIn("Ingresar", copy)
        for value in (self.USER, self.PASSWORD, self.LEGACY_USER, self.LEGACY_PASSWORD):
            self.assertNotIn(value, copy)

    def test_no_value_in_any_log(self):
        # Reruns tests 1-6 and checks everything they printed.
        for name in (
            "test_coto_1_reads_operator_coto_1_pair",
            "test_coto_1_ignores_legacy_pair",
            "test_new_pair_wins_over_legacy",
            "test_incomplete_new_pair_is_not_completed_from_legacy",
            "test_reported_ids_list_coto_1_once",
            "test_gate_names_the_new_variable",
        ):
            getattr(self, name)()
        blob = "".join(OperatorCotoCredentialsTest._seen)
        for value in (self.USER, self.PASSWORD, self.LEGACY_USER, self.LEGACY_PASSWORD, "u2-sentinel", "p2-sentinel"):
            self.assertNotIn(value, blob)


    def test_no_coto_ops_outside_tests(self):
        from pathlib import Path

        here = Path(__file__).resolve().parent
        files = [p for p in here.glob("*.py") if not p.name.startswith("test_")]
        files += [p for p in (here / ".env.example", here.parents[1] / ".env.example") if p.exists()]
        self.assertTrue(files)
        for path in files:
            self.assertNotIn("COTO_OPS", path.read_text(encoding="utf-8"), path.name)

if __name__ == "__main__":
    unittest.main()
