"""Product and operator events on job["events"] (#278).

Fake pages and drivers only. Events observe the run; they never change it.
"""

import asyncio
import json
import unittest
from unittest import mock

import obs
from coto_control import request_handback, request_takeover
from coto_real import NEEDS_SHOPPER_MS, OPERATOR_WAIT_MS, _note_basket_diff, relay_otp, run_coto_real
from test_coto_live_flow import ShopPage, _PRODUCT, _cart, _driver
from test_coto_real import Scripted

ADMIN = "0123456789ab"
CODE = "847291"


def _kinds(job, kind=None):
    events = job.get("events") or []
    return [e for e in events if kind is None or e["kind"] == kind]


def _run(job, driver, sleep):
    clock = {"t": 0}

    async def tick(seconds):
        await sleep(clock, seconds)

    return asyncio.run(run_coto_real(
        job, driver, now_ms=lambda: clock["t"], sleep=tick, log=lambda _line: None,
        token="tok", origin="https://sandbox.example",
    ))


def _job():
    return {
        "job_id": "job-ev",
        "mode": "coto_real",
        "status": "running",
        "items": [{"sku": "1", "name": "Leche", "quantity": 1}],
        "delivery": {"street": "Calle 123", "city": "CABA", "postalCode": "1425"},
    }


class LineResultTest(unittest.IsolatedAsyncioTestCase):
    async def test_line_result_per_line_added(self):
        job = _job()
        page = ShopPage([{"name": "Yerba Playadito", "href": _PRODUCT}], [_cart(["Yerba Playadito"])])
        driver = _driver(page)
        driver.on_line = lambda **fields: obs.event(job, "line_result", **fields)
        self.assertEqual(await driver.shop([{"name": "yerba playadito", "sku": "222"}]), {"ok": True})
        rows = _kinds(job, "line_result")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["outcome"], "added")
        self.assertEqual(rows[0]["sku"], "222")
        self.assertEqual(rows[0]["line"], "yerba playadito")

    async def test_line_result_rejected_and_needs_human(self):
        job = _job()
        page = ShopPage([{"name": "Yerba Playadito", "href": _PRODUCT}], [_cart(["Aceite"])])
        driver = _driver(page)
        driver.on_line = lambda **fields: obs.event(job, "line_result", **fields)
        out = await driver.shop([{"name": "yerba playadito"}])
        self.assertEqual(out, {"needs_human": True, "reason": "line_unverified"})
        rejected = await driver.shop(["not-a-dict"])
        self.assertEqual(rejected, {"fail": "sku_rejected"})
        rows = _kinds(job, "line_result")
        self.assertEqual([r["outcome"] for r in rows], ["needs_human", "rejected"])
        self.assertEqual(rows[0]["reason"], "line_unverified")
        self.assertEqual(rows[1]["reason"], "sku_rejected")


class BasketDiffTest(unittest.TestCase):
    def test_basket_diff_match_and_differs(self):
        job = _job()
        job["approved_goods_centavos"] = 247400
        _note_basket_diff(job, {"goods_centavos": 247400})
        _note_basket_diff(job, {"goods_centavos": 250000})
        rows = _kinds(job, "basket_diff")
        self.assertEqual(rows[0]["outcome"], "match")
        self.assertEqual(rows[0]["deltaCentavos"], 0)
        self.assertEqual(rows[1]["outcome"], "differs")
        self.assertEqual(rows[1]["deltaCentavos"], 2600)
        self.assertEqual(rows[1]["count"], 1)

    def test_basket_diff_unknown_when_reader_none(self):
        job = _job()
        job["approved_goods_centavos"] = 247400
        _note_basket_diff(job, None)
        self.assertEqual(_kinds(job, "basket_diff")[0]["outcome"], "unknown")


class _Captcha(Scripted):
    async def classify(self):
        return "captcha"


class OperatorEventsTest(unittest.TestCase):
    def test_operator_alerted_on_human_stop(self):
        job = _job()

        async def sleep(clock, _seconds):
            clock["t"] += OPERATOR_WAIT_MS + 1

        with mock.patch("coto_real.alerts.dispatch"):
            out = _run(job, _Captcha({"login": {"needs_human": True}}), sleep)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        alerted = _kinds(job, "operator_alerted")
        self.assertEqual(len(alerted), 1)
        self.assertEqual(alerted[0]["pageKind"], "captcha")
        outcome = _kinds(job, "operator_outcome")
        self.assertEqual(len(outcome), 1)
        self.assertGreater(outcome[0]["ms"], 0)

    def test_shopper_wait_is_not_operator_takeover(self):
        job = _job()

        async def sleep(clock, _seconds):
            clock["t"] += NEEDS_SHOPPER_MS + 1

        driver = Scripted({"checkout": {"needs_shopper": {"label": "Notas", "field_ref": "notes", "options": None}}})
        out = _run(job, driver, sleep)
        self.assertEqual(out["result"]["code"], "needs_shopper_timeout")
        self.assertFalse([e for e in _kinds(job) if e["kind"].startswith("operator_")])

    def test_takeover_and_handback_carry_admin_and_page_kind(self):
        job = _job()
        job["phase"] = "shop"
        self.assertEqual(request_takeover(job, ADMIN), "accepted")
        job["phase"] = "needs_human"
        job["challenge"] = {"kind": "takeover"}
        self.assertEqual(request_handback(job, ADMIN), "accepted")
        took, gave = _kinds(job, "operator_takeover"), _kinds(job, "operator_handback")
        self.assertEqual((took[0]["admin"], took[0]["phase"]), (ADMIN, "shop"))
        self.assertEqual((gave[0]["admin"], gave[0]["pageKind"]), (ADMIN, "takeover"))
        request_takeover(_job() | {"phase": "shop"}, "not-a-stamp")

    def test_input_counts_never_values(self):
        job = _job()
        obs.event(job, "operator_input", admin=ADMIN, ms=5000, clicks=3, keys=12, outcome="closed",
                  value="secret-typed", text="Calle 123", x=10, y=20)
        row = _kinds(job, "operator_input")[0]
        self.assertEqual(set(row) - {"seq", "at", "kind"}, {"admin", "ms", "clicks", "keys", "outcome"})
        src = open("manual.py").read()
        call = src[src.index('obs.event(job, "operator_input"'):]
        call = call[:call.index(")\n")]
        for word in ("value", "text", "key_code", "x=", "y="):
            self.assertNotIn(word, call)

    def test_otp_event_never_carries_code(self):
        job = _job() | {"phase": "needs_human", "challenge": {
            "id": "ch1", "kind": "otp", "audience": "operator", "expires_at": 1, "field_ref": "otp"}}
        self.assertEqual(asyncio.run(relay_otp(job, "ch1", CODE, now_ms=5)), "expired")
        self.assertEqual(asyncio.run(relay_otp(job, "other", CODE, now_ms=0)), "rejected")
        rows = _kinds(job, "operator_otp")
        self.assertEqual([r["outcome"] for r in rows], ["expired", "rejected"])
        self.assertNotIn(CODE, json.dumps(job))

    def test_event_failure_does_not_change_phase_result(self):
        async def sleep(clock, _seconds):
            clock["t"] += OPERATOR_WAIT_MS + 1

        def steps():
            return {"login": {"needs_human": True}, "payment": {"placed": "C-1"}}

        with mock.patch("coto_real.alerts.dispatch"):
            normal_job = _job()
            normal = _run(normal_job, _Captcha(steps()), sleep)
            broken_job = _job()
            with mock.patch("obs.event", side_effect=RuntimeError("boom")):
                broken = _run(broken_job, _Captcha(steps()), sleep)
        self.assertEqual(broken, normal)
        self.assertEqual(broken_job.get("phase"), normal_job.get("phase"))


if __name__ == "__main__":
    unittest.main()
