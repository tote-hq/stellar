"""A person ends a stopped Coto purchase by hand (tote-hq/changuito-tasks#286)."""

import asyncio
import os
import tempfile
import time
import unittest

from coto_control import request_takeover
from coto_real import run_coto_real
from manual_finish import finish_view, number_in, request_finish
from pay_journal import open_journal

ADMIN = "abcdef012345"
OTHER = "0123456789ab"
NUMBER = "12345678"


class Driver:
    """Stops at one phase, with the answers the live driver can give."""

    def __init__(self, stop="checkout", *, kind="unknown", cart=(0,), found=True):
        self.stop = stop
        self.kind = kind
        self.cart = list(cart)
        self.found = found
        self.looked = []

    async def _step(self, name):
        return {"needs_human": True} if name == self.stop else {"ok": True}

    async def login(self):
        return await self._step("login")

    async def delivery(self, _address):
        return await self._step("delivery")

    async def empty_cart(self):
        return await self._step("empty_cart")

    async def shop(self, _items):
        return await self._step("shop")

    async def checkout(self):
        return await self._step("checkout")

    async def prepare_payment(self):
        return await self._step("payment")

    async def read_totals(self):
        raise AssertionError("the robot must not go on to pay")

    async def press_pay(self):
        raise AssertionError("the robot must not press pay")

    async def read_orders(self):
        return {}

    async def poll(self, _where=None):
        return {"waiting": True}

    async def classify(self):
        return self.kind

    async def code_on_screen(self):
        return False

    async def cart_lines(self):
        return self.cart.pop(0) if len(self.cart) > 1 else self.cart[0]

    async def find_order(self, number):
        self.looked.append(number)
        return self.found


def _job(**over):
    job = {
        "job_id": "job1", "order_id": "ab" * 32, "mode": "coto_real", "status": "running",
        "items": [{"sku": "1", "name": "Leche", "quantity": 1}],
        "delivery": {"postalCode": "1425", "street": "Calle", "city": "CABA"},
        "approved_goods_centavos": 247_400, "shipping_provision_centavos": 100_000,
        "operator_wait_ms": 120_000,
    }
    job.update(over)
    return job


class ManualFinishTest(unittest.TestCase):
    def setUp(self):
        self.prev = os.environ.get("SANDBOX_DATA_DIR")
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["SANDBOX_DATA_DIR"] = self.tmp.name

    def tearDown(self):
        if self.prev is None:
            os.environ.pop("SANDBOX_DATA_DIR", None)
        else:
            os.environ["SANDBOX_DATA_DIR"] = self.prev
        self.tmp.cleanup()

    def _run(self, driver, job, act):
        """`act(job)` runs on every tick of a clock that moves one second per sleep."""
        clock = {"t": int(time.time() * 1000)}

        async def sleep(seconds):
            clock["t"] += int(seconds * 1000)
            if job.get("phase") == "needs_human":
                act(job)

        return asyncio.run(asyncio.wait_for(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
        ), 20))

    def _finish_once(self, seen):
        def act(job):
            if "asked" not in seen:
                seen["asked"] = request_finish(job, NUMBER, ADMIN)
            elif job.get("manual_state") not in (None, "checking") and "state" not in seen:
                seen["state"] = job["manual_state"]
        return act

    def test_mf_01_a_checked_number_ends_the_job_as_placed(self):
        for stop in ("login", "shop", "checkout", "payment"):
            with self.subTest(stop=stop):
                seen = {}
                job = _job(job_id=f"job-{stop}")
                out = self._run(Driver(stop), job, self._finish_once(seen))
                self.assertEqual(seen["asked"], "accepted")
                self.assertEqual(out["status"], "done")
                self.assertEqual(out["result"]["payment"], "placed")
                self.assertEqual(out["result"]["store_order_id"], NUMBER)
                self.assertEqual(finish_view(job)["finish"], "placed")
                os.remove(os.path.join(self.tmp.name, "pay_journal.sqlite3"))

    def test_mf_02_a_refusal_keeps_the_wait_and_names_its_cause(self):
        cases = {
            "not_found": Driver(found=False),
            "orders_unread": Driver(found=None),
            "cart_full": Driver(cart=(1,)),
            "cart_unread": Driver(cart=(None,)),
            "open_screen": Driver(kind="card"),
        }
        for state, driver in cases.items():
            with self.subTest(state=state):
                seen = {}
                out = self._run(driver, _job(), self._finish_once(seen))
                self.assertEqual(seen["state"], state)
                # Someone said they bought it, so running out of time is not a refund.
                self.assertEqual(out["result"]["payment"], "unknown")
                if state in ("cart_full", "cart_unread", "open_screen"):
                    self.assertEqual(driver.looked, [])

    def test_mf_02_a_number_of_another_job_is_refused(self):
        journal = open_journal()
        journal.start("older", "cd" * 32, 1)
        journal.note_order("older", NUMBER)
        seen = {}
        driver = Driver()
        self._run(driver, _job(), self._finish_once(seen))
        self.assertEqual(seen["state"], "used")
        self.assertEqual(driver.looked, [])

    def test_mf_02_a_cart_that_empties_late_is_read_again(self):
        seen = {}
        out = self._run(Driver(cart=(1, 1, 0)), _job(), self._finish_once(seen))
        self.assertEqual(out["result"]["payment"], "placed")

    def test_mf_02_who_may_ask_and_when(self):
        job = _job(phase="shop")
        self.assertEqual(request_finish(job, NUMBER, ADMIN), "rejected")
        job["phase"] = "needs_human"
        for bad in ("", "1234", "12345a", "1" * 21, None, 12345678):
            self.assertEqual(request_finish(job, bad, ADMIN), "rejected")
        request_takeover(job, OTHER)
        self.assertEqual(request_finish(job, NUMBER, ADMIN), "rejected")
        self.assertNotIn("manual_order", job)
        self.assertEqual(request_finish(job, NUMBER, OTHER), "accepted")

    def test_mf_03_only_the_whole_number_matches(self):
        self.assertTrue(number_in("Pedido N° 12345, en preparación", "12345"))
        for text in ("912345", "123456", "", None):
            self.assertFalse(number_in(text, "12345"))

    def _timeout(self, driver, *, take):
        def act(job):
            if take and not job.get("control_log"):
                self.assertEqual(request_takeover(job, ADMIN), "accepted")
        return self._run(driver, _job(), act)["result"]

    def test_mf_04_after_a_takeover_a_refund_needs_the_cart_to_be_there(self):
        self.assertEqual(self._timeout(Driver(cart=(1,)), take=True)["payment"], "not_attempted")
        for cart in ((0,), (None,)):
            with self.subTest(cart=cart):
                result = self._timeout(Driver(cart=cart), take=True)
                self.assertEqual(result["payment"], "unknown")
                self.assertIsNone(result["store_order_id"])

    def test_mf_04_with_no_takeover_the_result_is_the_same_as_before(self):
        result = self._timeout(Driver(cart=(0,)), take=False)
        self.assertEqual((result["payment"], result["code"]), ("not_attempted", "needs_human_timeout"))

    def test_mf_04_using_the_screen_counts_without_a_takeover(self):
        def act(job):
            job["person_input"] = True
        for cart, payment in (((0,), "unknown"), ((1,), "not_attempted")):
            self.assertEqual(self._run(Driver(cart=cart), _job(), act)["result"]["payment"], payment)

    def test_mf_05_a_cart_never_seen_with_lines_refunds_before_the_checkout(self):
        for stop in ("login", "delivery", "empty_cart", "shop"):
            with self.subTest(stop=stop):
                self.assertEqual(self._timeout(Driver(stop, cart=(0,)), take=True)["payment"], "not_attempted")
                self.assertEqual(self._timeout(Driver(stop, cart=(0, 2, 0)), take=True)["payment"], "unknown")
                self.assertEqual(self._timeout(Driver(stop, cart=(None,)), take=True)["payment"], "unknown")

    def test_the_view_has_the_step_and_the_most_to_pay_and_not_the_number(self):
        job = _job(phase="needs_human", stopped_at="checkout")
        request_finish(job, NUMBER, ADMIN)
        view = finish_view(job)
        self.assertEqual(view, {"step": "checkout", "finish": "checking", "limit_centavos": 347_400})
        self.assertNotIn(NUMBER, str(view))


class FindOrderTest(unittest.TestCase):
    """The live search, over pages that change only when the driver navigates."""

    def _find(self, pages, start, links):
        from coto_live import LiveCotoDriver

        class Body:
            def __init__(self, page):
                self.page = page

            async def inner_text(self):
                return pages[self.page.url]

        class Page:
            url = start
            gotos = []

            def locator(self, _selector):
                return Body(self)

            async def evaluate(self, _script):
                return [{"name": "Mis pedidos", "href": links[self.url]}] if self.url in links else []

            async def goto(self, url, wait_until=None):
                self.gotos = [*self.gotos, url]
                self.url = url

            async def wait_for_timeout(self, _ms):
                return None

        page = Page()
        return asyncio.run(LiveCotoDriver(page, "u", "p").find_order(NUMBER)), page.gotos

    def test_the_confirmation_page_needs_no_navigation(self):
        found, gotos = self._find({"c": f"Tu pedido {NUMBER}"}, "c", {})
        self.assertEqual((found, gotos), (True, []))

    def test_caja_goes_home_and_then_to_the_list(self):
        home, orders = "https://www.coto.com.ar/", "https://www.coto.com.ar/pedidos"
        for text, want in ((f"N {NUMBER}", True), ("N 99999", False)):
            found, gotos = self._find({"caja": "", home: "", orders: text}, "caja", {home: "/pedidos"})
            self.assertIs(found, want)
            self.assertEqual(gotos, [home, orders])

    def test_a_list_that_never_opens_is_not_a_missing_order(self):
        home = "https://www.coto.com.ar/"
        self.assertIsNone(self._find({"caja": "", home: ""}, "caja", {})[0])


if __name__ == "__main__":
    unittest.main()
