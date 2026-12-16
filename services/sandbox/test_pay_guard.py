"""TG-01…TG-11 and TG-16. The web cases are TG-12…TG-15."""

import asyncio
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from coto_real import NEEDS_SHOPPER_MS, request_resume, run_coto_real

NOW = 1_700_000_000_000
GOODS = 100_000
ORDER = "order-pay-guard"
CODE = "918273"


class GuardDriver:
    def __init__(self, totals, *, after="placed", throws=False, orders=None):
        self.totals = totals
        self.after = after
        self.throws = throws
        self.orders = orders or {}
        self.presses = 0
        self.order_reads = 0
        self.polls = []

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

    async def prepare_payment(self):
        return {"ok": True}

    async def read_totals(self):
        return self.totals

    async def press_pay(self):
        self.presses += 1
        if self.throws:
            raise RuntimeError("page down")
        if self.after == "needs_human":
            return {"needs_human": True}
        return {"placed": "C-100", "charged_total_centavos": self.totals["total_centavos"]}

    async def read_orders(self):
        self.order_reads += 1
        return self.orders

    async def poll(self, _where=None):
        if self.polls:
            return self.polls.pop(0)
        return {"waiting": True}

    async def classify(self):
        return "unknown"

    async def apply_answer(self, _field, _value):
        return {"ok": True}


class CvvDriver(GuardDriver):
    """prepare_payment stops with the security code on screen, as the live page does."""

    def __init__(self, totals, *, kind="card", **kw):
        super().__init__(totals, **kw)
        self.kind = kind
        self.prepares = 0

    async def prepare_payment(self):
        self.prepares += 1
        return {"needs_human": True}

    async def classify(self):
        return self.kind


def _job(**over):
    base = {
        "job_id": "job-pay",
        "order_id": ORDER,
        "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
        "delivery": {"postalCode": "1425", "street": "Calle", "city": "CABA"},
        "fulfillment": "pickup",
        "approved_goods_centavos": GOODS,
        "shipping_provision_centavos": 0,
        "locked_total_centavos": GOODS,
        "basket_hash": "ab" * 32,
        "escrow_deadline": NOW // 1000 + 3600,
        "cap_remaining_centavos": 500_000,
    }
    base.update(over)
    return base


def _totals(**over):
    base = {"goods_centavos": GOODS, "shipping_centavos": 0, "total_centavos": GOODS}
    base.update(over)
    return base


def _run(driver, job, sleep=None):
    clock = {"t": NOW}

    async def tick(_seconds):
        clock["t"] += 1_000

    logs = []
    out = asyncio.run(run_coto_real(
        job, driver, now_ms=lambda: clock["t"], sleep=sleep or tick, log=logs.append,
        token="tok", origin="https://sandbox.example",
    ))
    return out


class PayGuardTest(unittest.TestCase):
    def setUp(self):
        self._prev = os.environ.get("SANDBOX_DATA_DIR")
        self.tmp = tempfile.mkdtemp()
        os.environ["SANDBOX_DATA_DIR"] = self.tmp

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("SANDBOX_DATA_DIR", None)
        else:
            os.environ["SANDBOX_DATA_DIR"] = self._prev
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_tg01_equal_pickup_presses_pay_once(self):
        driver = GuardDriver(_totals())
        out = _run(driver, _job())
        self.assertEqual(driver.presses, 1)
        self.assertEqual(out["result"]["payment"], "placed")
        self.assertEqual(out["result"]["store_order_id"], "C-100")
        from pay_journal import open_journal

        row = open_journal().get("job-pay")
        self.assertEqual(row["order_id"], ORDER)
        self.assertIsInstance(row["started_at"], int)

    def test_tg02_goods_off_by_one_centavo_asks_and_does_not_press(self):
        for store in (GOODS + 1, GOODS - 1):
            with self.subTest(store=store):
                driver = GuardDriver(_totals(goods_centavos=store, total_centavos=store))
                job = _job(locked_total_centavos=max(store, GOODS))
                seen = []

                clock = {"t": NOW}

                async def sleep(_seconds, _clock=clock, _job=job, _seen=seen):
                    challenge = _job.get("challenge")
                    if isinstance(challenge, dict) and challenge.get("kind") == "question":
                        _seen.append(challenge.get("label"))
                        _clock["t"] += NEEDS_SHOPPER_MS
                    else:
                        _clock["t"] += 1_000

                out = asyncio.run(run_coto_real(
                    job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
                    token="tok", origin="https://sandbox.example",
                ))
                self.assertEqual(driver.presses, 0)
                self.assertTrue(seen, out)
                self.assertIn(str(store), seen[0])
                self.assertIn(str(GOODS), seen[0])
                self.assertEqual(job.get("challenge", {}).get("audience") or "shopper", "shopper")

    def test_tg03_home_shipping_within_provision_presses_once(self):
        provision = 400_000
        driver = GuardDriver(_totals(shipping_centavos=provision, total_centavos=GOODS + provision))
        job = _job(
            fulfillment="home",
            shipping_provision_centavos=provision,
            locked_total_centavos=GOODS + provision,
        )
        out = _run(driver, job)
        self.assertEqual(driver.presses, 1)
        self.assertEqual(out["result"]["payment"], "placed")

    def test_tg04_shipping_above_provision_asks_and_does_not_press(self):
        provision = 400_000
        store = provision + 1
        driver = GuardDriver(_totals(shipping_centavos=store, total_centavos=GOODS + store))
        job = _job(
            fulfillment="home",
            shipping_provision_centavos=provision,
            locked_total_centavos=GOODS + store,
        )
        seen = []
        clock = {"t": NOW}

        async def sleep(_seconds):
            challenge = job.get("challenge")
            if isinstance(challenge, dict) and challenge.get("kind") == "question":
                seen.append(challenge.get("label"))
                clock["t"] += NEEDS_SHOPPER_MS
            else:
                clock["t"] += 1_000

        asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="tok", origin="https://sandbox.example",
        ))
        self.assertEqual(driver.presses, 0)
        self.assertIn(str(store), seen[0])
        self.assertIn(str(provision), seen[0])

    def test_tg05_a_throw_after_the_press_is_unknown_and_pay_once(self):
        driver = GuardDriver(_totals(), throws=True)
        out = _run(driver, _job())
        self.assertEqual(driver.presses, 1)
        self.assertEqual(driver.order_reads, 1)
        self.assertEqual(out["result"]["payment"], "unknown")

    def test_tg06_an_order_on_the_list_stays_unknown(self):
        driver = GuardDriver(_totals(), throws=True, orders={"store_order_id": "C-555"})
        out = _run(driver, _job())
        self.assertEqual(out["result"]["store_order_id"], "C-555")
        self.assertEqual(out["result"]["payment"], "unknown")
        self.assertEqual(driver.presses, 1)
        self.assertEqual(driver.order_reads, 1)

    def _cleared_by_resume(self, driver, job):
        clock = {"t": NOW}
        seen = {}

        async def sleep(_seconds):
            clock["t"] += 1_000
            if job.get("phase") == "needs_human" and job.get("pay_started") and "resume" not in seen:
                seen["resume"] = request_resume(job)
                driver.polls.append({"cleared": True})

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="tok", origin="https://sandbox.example",
        ))
        return out, seen

    def test_tg07_resume_after_pay_started_does_not_press_again(self):
        driver = GuardDriver(_totals(), after="needs_human")
        out, seen = self._cleared_by_resume(driver, _job())
        self.assertEqual(seen.get("resume"), "accepted")
        self.assertEqual(driver.presses, 1)
        self.assertNotEqual(out["result"]["payment"], "placed")

    def test_oc_03_a_takeover_before_the_press_stops_it(self):
        # tote-hq/changuito-tasks#285
        from coto_control import request_takeover

        for moment in ("prepare_payment", "read_totals"):
            with self.subTest(moment=moment):
                job = _job(mode="coto_real", status="running")
                driver = GuardDriver(_totals(), orders={})
                real = getattr(driver, moment)

                async def taken(_real=real, _job=job):
                    self.assertEqual(request_takeover(_job, "abcdef012345"), "accepted")
                    return await _real()

                setattr(driver, moment, taken)
                out = _run(driver, job)
                self.assertEqual(driver.presses, 0)
                self.assertEqual(out["result"]["payment"], "unknown")

    def test_tg08_a_cleared_stop_with_no_order_is_unknown(self):
        driver = GuardDriver(_totals(), after="needs_human", orders={})
        out, _seen = self._cleared_by_resume(driver, _job())
        self.assertEqual(out["result"]["payment"], "unknown")
        self.assertNotEqual(out["result"]["payment"], "payment_failed")
        self.assertIsNone(out["result"]["store_order_id"])
        self.assertEqual(driver.presses, 1)

    def test_tg10_above_the_cap_asks_and_does_not_press(self):
        cap = 50_000
        driver = GuardDriver(_totals())
        job = _job(cap_remaining_centavos=cap)
        seen = []
        clock = {"t": NOW}

        async def sleep(_seconds):
            challenge = job.get("challenge")
            if isinstance(challenge, dict) and challenge.get("kind") == "question":
                seen.append(challenge.get("label"))
                clock["t"] += NEEDS_SHOPPER_MS
            else:
                clock["t"] += 1_000

        asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="tok", origin="https://sandbox.example",
        ))
        self.assertEqual(driver.presses, 0)
        self.assertIn(str(GOODS), seen[0])
        self.assertIn(str(cap), seen[0])

    def test_tg11_twenty_nine_minutes_left_does_not_press(self):
        driver = GuardDriver(_totals())
        job = _job(escrow_deadline=NOW // 1000 + 29 * 60)
        out = _run(driver, job)
        self.assertEqual(driver.presses, 0)
        self.assertEqual(out["status"], "failed")
        self.assertEqual(out["result"]["payment"], "not_attempted")

    def test_tg16_a_relayed_code_is_not_in_the_pay_journal(self):
        from coto_live import bind_job_page, unbind_job_page
        from coto_real import relay_otp

        class Box:
            def __init__(self, visible=True):
                self.visible = visible
                self.first = self
                self.values = []

            async def count(self):
                return 1 if self.visible else 0

            async def is_visible(self):
                return self.visible

            async def fill(self, value):
                self.values.append(value)

            async def click(self):
                return None

            async def press(self, _key):
                return None

        class Page:
            def __init__(self):
                self.box = Box()

            def get_by_label(self, _pattern):
                return self.box

            def get_by_role(self, _role, name=None):
                return Box(False)

        job = _job()
        job["status"] = "running"
        job["phase"] = "needs_human"
        job["challenge"] = {
            "id": "ch-pay",
            "kind": "otp",
            "audience": "operator",
            "expires_at": NOW + 60_000,
            "label": "Ingresá el código que te envió el banco.",
            "field_ref": "page",
        }
        page = Page()
        bind_job_page(job["job_id"], page)
        try:
            result = asyncio.run(relay_otp(job, "ch-pay", CODE, now_ms=NOW))
            self.assertEqual(result, "accepted")
            self.assertEqual(page.box.values, [CODE])
            driver = GuardDriver(_totals())
            out = _run(driver, job)
            self.assertEqual(driver.presses, 1)
            self.assertEqual(out["result"]["payment"], "placed")
            blob = b""
            for path in Path(self.tmp).rglob("*"):
                if path.is_file():
                    blob += path.read_bytes()
            self.assertNotIn(CODE.encode(), blob)
            self.assertNotIn(CODE, str(job.get("challenge_attempts")))
        finally:
            unbind_job_page(job["job_id"])

    def test_tg09_a_restarted_job_with_pay_started_is_unknown_not_404(self):
        try:
            from fastapi import HTTPException
            from server import jobs, read
        except ModuleNotFoundError:
            self.skipTest("sandbox dependencies are not installed")
        from pay_journal import open_journal

        journal = open_journal()
        journal.start("job-restarted", ORDER, NOW)
        jobs.pop("job-restarted", None)
        body = asyncio.run(read("job-restarted"))
        self.assertEqual(body["result"]["payment"], "unknown")
        self.assertNotIn("detail", body)
        with self.assertRaises(HTTPException) as caught:
            asyncio.run(read("job-never-pressed"))
        self.assertEqual(caught.exception.status_code, 404)

    def test_a_guard_with_no_journal_does_not_press(self):
        os.environ.pop("SANDBOX_DATA_DIR", None)
        driver = GuardDriver(_totals())
        out = _run(driver, _job())
        self.assertEqual(driver.presses, 0)
        self.assertEqual(out["result"]["payment"], "not_attempted")


    # tote-hq/changuito-tasks#270: a person may have paid in the viewer during the CVV wait.
    def test_cvv_wait_timeout_is_unknown_not_not_attempted(self):
        for kind in ("card", "unknown"):
            with self.subTest(kind=kind):
                driver = CvvDriver(_totals(), kind=kind, orders={})
                out = _run(driver, _job())
                self.assertEqual(out["status"], "failed")
                self.assertEqual(out["phase"], "payment")
                self.assertEqual(out["result"]["payment"], "unknown")
                self.assertNotEqual(out["result"]["payment"], "not_attempted")
                self.assertIsNone(out["result"]["store_order_id"])
                self.assertEqual(driver.order_reads, 1)

    def test_cvv_wait_timeout_with_an_order_carries_its_id(self):
        driver = CvvDriver(_totals(), orders={"store_order_id": "123456"})
        out = _run(driver, _job())
        self.assertEqual(out["result"]["payment"], "unknown")
        self.assertEqual(out["result"]["store_order_id"], "123456")

    def test_cvv_wait_timeout_never_presses_pay(self):
        driver = CvvDriver(_totals(), orders={"store_order_id": "123456"})
        _run(driver, _job())
        self.assertEqual(driver.presses, 0)
        self.assertEqual(driver.prepares, 1)


if __name__ == "__main__":
    unittest.main()
