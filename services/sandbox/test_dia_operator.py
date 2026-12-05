"""DO-01…DO-05 and DO-07. DO-06, DO-08 and DO-09 are web quote tests."""

import asyncio
import json
import os
import shutil
import tempfile
import unittest

from checkout import run_dia_operator
from coto_real import issue_screen_ticket, request_resume

NOW = 1_700_000_000_000
GOODS = 100_000
SHOPPER_EMAIL = "shopper@dia.example"
SHOPPER_PASSWORD = "shopper-secret"
OPERATOR_USER = "op-user-dia-1"
OPERATOR_PASSWORD = "op-secret-dia-1"


def pay_job(**extra):
    job = {
        "job_id": "dia-job-1",
        "order_id": "ab" * 32,
        "mode": "dia_operator",
        "account_id": "dia-1",
        "items": [{"sku": "sku-leche", "quantity": 2, "name": "Leche"}],
        "fulfillment": "pickup",
        "approved_goods_centavos": GOODS,
        "shipping_provision_centavos": 0,
        "locked_total_centavos": GOODS,
        "escrow_deadline": NOW // 1000 + 3600,
        "cap_remaining_centavos": 5_000_000,
    }
    job.update(extra)
    return job


class FakePage:
    def __init__(self, chk=False):
        self.chk = chk
        self.presses = 0
        self.cart = {"stale-sku": 9}
        self.address = None
        self.pickup = False
        self.user = None
        self.password = None

    async def login(self, user, password):
        self.user = user
        self.password = password
        return {"ok": True}

    async def set_address(self, address):
        self.address = dict(address)
        return {"ok": True}

    async def set_pickup(self):
        self.pickup = True
        return {"ok": True}

    async def empty_cart(self):
        self.cart = {}
        return {"ok": True}

    async def add_items(self, items):
        for item in items:
            self.cart[item["sku"]] = item["quantity"]
        return {"ok": True}

    async def read_totals(self):
        return {"goods_centavos": GOODS, "shipping_centavos": 0, "total_centavos": GOODS}

    async def press_pay(self):
        self.presses += 1
        if self.chk and self.presses == 1:
            return {"status": 403, "body": "403 CHK0082"}
        return {"placed": "DIA-900", "charged_total_centavos": GOODS}


class DiaOperatorTests(unittest.TestCase):
    def setUp(self):
        self._data = tempfile.mkdtemp(prefix="dia-pay-")
        self._prev = os.environ.get("SANDBOX_DATA_DIR")
        os.environ["SANDBOX_DATA_DIR"] = self._data
        self.env = {
            "OPERATOR_DIA_1_USER": OPERATOR_USER,
            "OPERATOR_DIA_1_PASSWORD": OPERATOR_PASSWORD,
        }

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("SANDBOX_DATA_DIR", None)
        else:
            os.environ["SANDBOX_DATA_DIR"] = self._prev
        shutil.rmtree(self._data, ignore_errors=True)

    def run_job(self, job, page):
        return asyncio.run(run_dia_operator(
            job,
            page,
            now_ms=lambda: NOW,
            sleep=self._sleep,
            log=lambda _line: None,
            env=self.env,
        ))

    async def _sleep(self, _seconds):
        return None

    def test_do01_login_uses_the_operator_account(self):
        page = FakePage()
        job = pay_job(shopper={"email": SHOPPER_EMAIL, "password": SHOPPER_PASSWORD})
        self.run_job(job, page)
        self.assertEqual(page.user, OPERATOR_USER)
        self.assertEqual(page.password, OPERATOR_PASSWORD)
        blob = json.dumps(job)
        self.assertNotIn(SHOPPER_EMAIL, blob)
        self.assertNotIn(SHOPPER_PASSWORD, blob)
        self.assertNotIn("shopper", job)

    def test_do02_shop_replaces_the_cart_with_the_basket(self):
        page = FakePage()
        job = pay_job()
        self.run_job(job, page)
        self.assertEqual(page.cart, {"sku-leche": 2})

    def test_do03_home_address_is_set_and_then_dropped(self):
        page = FakePage()
        street = "Lavalle"
        number = "1234"
        job = pay_job(fulfillment="home", delivery={"street": street, "number": number, "city": "CABA", "postalCode": "1425"})
        self.run_job(job, page)
        self.assertEqual(page.address["street"], street)
        self.assertEqual(page.address["number"], number)
        self.assertFalse(page.pickup)
        blob = json.dumps(job)
        self.assertNotIn(street, blob)
        self.assertNotIn(number, blob)
        self.assertNotIn("street", job)
        self.assertNotIn("number", job)
        self.assertNotIn("delivery", job)

    def test_do04_chk0082_is_a_captcha_and_does_not_press_again_until_resume(self):
        page = FakePage(chk=True)
        job = pay_job()
        self.run_job(job, page)
        self.assertEqual(page.presses, 1)
        self.assertEqual(job["phase"], "needs_human")
        self.assertEqual(job["challenge"]["kind"], "captcha")
        self.assertEqual(job["challenge"]["audience"], "operator")
        self.run_job(job, page)
        self.assertEqual(page.presses, 1)
        self.assertEqual(request_resume(job), "accepted")
        out = self.run_job(job, page)
        self.assertEqual(page.presses, 2)
        self.assertEqual(out["result"]["payment"], "placed")

    def test_do05_placed_order_records_the_settle_fields(self):
        page = FakePage()
        job = pay_job()
        out = self.run_job(job, page)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["result"]["payment"], "placed")
        self.assertEqual(out["result"]["store_order_id"], "DIA-900")
        self.assertEqual(out["result"]["charged_total_centavos"], GOODS)

    def test_do07_captcha_on_a_dia_operator_job_gets_a_screen_ticket(self):
        job = {
            "job_id": "cd" * 16,
            "mode": "dia_operator",
            "status": "running",
            "phase": "needs_human",
            "challenge": {"kind": "captcha", "audience": "operator"},
        }
        token = issue_screen_ticket(job, 1_000)
        self.assertRegex(token, r"^[A-Za-z0-9_-]{20,}$")
        self.assertIsNone(issue_screen_ticket({"mode": "legacy", "phase": "needs_human", "challenge": {"kind": "captcha"}}, 1_000))


if __name__ == "__main__":
    unittest.main()
