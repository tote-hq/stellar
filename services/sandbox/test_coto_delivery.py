"""Home and pickup delivery on fake pages. No browser and no network."""

import asyncio
import json
import unittest
from unittest.mock import patch

from coto_live import LiveCotoDriver
from coto_overlays import clear_overlays
from test_coto_overlays import FakePage, Node, _popup

_BRANCHES = [{"name": "Abasto", "address": "Av. Corrientes 3200, Villa Crespo"}]
_QUESTION = "¿En qué sucursal retirás?"


class _WithFirst:
    """Playwright locators expose .first. The overlay fake clicks through nth."""

    def __init__(self, inner):
        self._inner = inner
        self.first = self

    async def count(self):
        return await self._inner.count()

    async def click(self):
        nth = getattr(self._inner, "nth", None)
        if callable(nth):
            await nth(0).click()
            return
        await self._inner.click()

    def __getattr__(self, name):
        return getattr(self._inner, name)


class _TextHit:
    def __init__(self, nodes):
        self.nodes = nodes
        self.first = self

    async def count(self):
        return len(self.nodes)

    async def click(self):
        self.nodes[0].click()

    async def fill(self, _value):
        return None


class _Guardar(Node):
    def __init__(self):
        super().__init__("button", name="Guardar")

    def click(self):
        super().click()
        page = self.page
        if page is None:
            return
        if page.leave_on_save:
            page.url = "https://www.coto.com.ar/carrito"
        if page.check_on_save:
            page.checked = True


class DeliveryPage(FakePage):
    def __init__(self, children, rows=None, leave_on_save=False, check_on_save=False):
        super().__init__(children)
        self.url = "https://www.coto.com.ar/agregar-domicilio"
        self.rows = [] if rows is None else rows
        self.checked = False
        self.leave_on_save = leave_on_save
        self.check_on_save = check_on_save
        self.waits = []
        self.evaluations = 0
        self.clears = 0

    async def goto(self, url, wait_until=None):
        self.url = url

    async def wait_for_timeout(self, ms):
        self.waits.append(ms)

    def get_by_role(self, role, name=None):
        return _WithFirst(super().get_by_role(role, name))

    def get_by_text(self, text, exact=True):
        found = []
        for node in self.walk():
            if not node.is_visible():
                continue
            value = node.text or node.name or ""
            matched = value == text if exact else text in value
            if matched:
                found.append(node)
        return _WithFirst(_TextHit(found))

    def get_by_label(self, _pattern):
        return _WithFirst(_TextHit([]))

    async def evaluate(self, script):
        self.evaluations += 1
        if "aria-checked" in script:
            return self.checked
        return list(self.rows)


def _driver(page):
    return LiveCotoDriver(page, "ops-user", "ops-secret")


def _run(page, address):
    return asyncio.run(_driver(page).delivery(address))


def _pauses(page, ms):
    return [item for item in page.waits if item == ms]


class _CountingClear:
    def __init__(self):
        self.calls = 0

    async def __call__(self, page, order):
        self.calls += 1
        page.clears += 1
        return await clear_overlays(page, order)


class CotoDeliveryTest(unittest.TestCase):
    def test_pickup_closes_the_address_popup_then_asks_for_a_branch(self):
        page = DeliveryPage([
            _popup("Montevideo 1951", "Confirmar", "Cambiar", "Cerrar"),
            Node("radio", name="Retiro en tienda"),
            Node("div", name="Abasto", text="Abasto"),
        ], rows=_BRANCHES)
        out = _run(page, {
            "fulfillment": "pickup",
            "street": "Montevideo",
            "number": "1951",
            "city": "Villa Crespo",
        })
        self.assertEqual(out["needs_shopper"]["label"], _QUESTION)
        self.assertGreaterEqual(len(out["needs_shopper"]["options"]), 1)
        self.assertEqual(page.clicks[:2], ["Cerrar", "Retiro en tienda"])
        self.assertNotIn("Confirmar", page.clicks)
        self.assertNotIn("Montevideo", json.dumps(out))
        self.assertGreater(page.evaluations, 0)

    def test_retiro_en_tienda_is_a_radio_and_a_tab(self):
        for role in ("radio", "tab"):
            page = DeliveryPage([
                Node(role, name="Retiro en tienda"),
                Node("div", name="Abasto", text="Abasto"),
            ], rows=_BRANCHES)
            out = _run(page, {"fulfillment": "pickup", "city": "Villa Crespo"})
            self.assertEqual(out["needs_shopper"]["label"], _QUESTION, role)
            self.assertIn("Retiro en tienda", page.clicks)
            self.assertIn(400, page.waits)

    def test_missing_pickup_control_does_not_read_branch_rows(self):
        page = DeliveryPage([
            Node("button", name="Guardar"),
            Node("div", name="Abasto", text="Abasto"),
        ], rows=_BRANCHES)
        out = _run(page, {"fulfillment": "pickup", "city": "Villa Crespo"})
        self.assertEqual(out, {"needs_human": True, "reason": "pickup_control_missing"})
        self.assertEqual(page.evaluations, 0)
        self.assertNotIn("Abasto", json.dumps(out))
        self.assertNotIn("Retiro en tienda", page.clicks)

    def test_chosen_control_with_no_branch_rows_names_no_branches(self):
        page = DeliveryPage([
            Node("radio", name="Retiro en tienda"),
            Node("div", name="Abasto", text="Abasto"),
        ], rows=[])
        out = _run(page, {"fulfillment": "pickup", "city": "Villa Crespo"})
        self.assertEqual(out, {"needs_human": True, "reason": "no_branches"})
        self.assertIn("Retiro en tienda", page.clicks)
        self.assertGreater(page.evaluations, 0)
        self.assertNotIn("Abasto", json.dumps(out))
        self.assertNotIn("needs_shopper", out)

    def test_pickup_branch_is_ok_when_the_fake_reports_it_checked(self):
        page = DeliveryPage([
            Node("radio", name="Retiro en tienda"),
            Node("div", name="Abasto", text="Abasto"),
            _Guardar(),
        ], rows=_BRANCHES, check_on_save=True)
        counter = _CountingClear()
        with patch("coto_live.clear_overlays", new=counter):
            out = _run(page, {"fulfillment": "pickup", "pickup_branch": "Abasto"})
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.clicks, ["Retiro en tienda", "Abasto", "Guardar"])
        self.assertEqual(counter.calls, 1)
        self.assertEqual(_pauses(page, 500), [])

    def test_pickup_branch_is_unverified_when_the_fake_never_checks_it(self):
        page = DeliveryPage([
            Node("radio", name="Retiro en tienda"),
            Node("div", name="Abasto", text="Abasto"),
            _Guardar(),
        ], rows=_BRANCHES, check_on_save=False, leave_on_save=False)
        counter = _CountingClear()
        with patch("coto_live.clear_overlays", new=counter):
            out = _run(page, {"fulfillment": "pickup", "pickup_branch": "Abasto"})
        self.assertEqual(out, {"needs_human": True, "reason": "delivery_unverified"})
        self.assertEqual(counter.calls, 2)
        self.assertEqual(_pauses(page, 500), [500] * 10)
        self.assertNotIn("Abasto", json.dumps(out))

    def test_home_is_ok_when_the_url_leaves_agregar_domicilio(self):
        page = DeliveryPage([
            Node("button", name="Nueva dirección"),
            _Guardar(),
        ], leave_on_save=True)
        counter = _CountingClear()
        with patch("coto_live.clear_overlays", new=counter):
            out = _run(page, {"fulfillment": "home"})
        self.assertEqual(out, {"ok": True})
        self.assertNotIn("agregar-domicilio", page.url)
        self.assertIn("Guardar", page.clicks)
        self.assertEqual(counter.calls, 1)
        self.assertEqual(_pauses(page, 500), [])

    def test_home_is_unverified_when_the_url_stays(self):
        page = DeliveryPage([
            Node("button", name="Nueva dirección"),
            _Guardar(),
        ], leave_on_save=False)
        counter = _CountingClear()
        with patch("coto_live.clear_overlays", new=counter):
            out = _run(page, {"fulfillment": "home"})
        self.assertEqual(out, {"needs_human": True, "reason": "delivery_unverified"})
        self.assertIn("agregar-domicilio", page.url)
        self.assertEqual(counter.calls, 2)
        self.assertEqual(_pauses(page, 500), [500] * 10)

    def test_missing_guardar_names_save_missing(self):
        page = DeliveryPage([Node("button", name="Nueva dirección")])
        out = _run(page, {"fulfillment": "home"})
        self.assertEqual(out, {"needs_human": True, "reason": "save_missing"})
        self.assertNotIn("Guardar", page.clicks)
        self.assertNotIn("delivery_unverified", json.dumps(out))

    def test_delivery_never_calls_system_one(self):
        page = DeliveryPage([])
        driver = _driver(page)
        called = []

        class Jev:
            async def system_one(self, **_kwargs):
                called.append("system_one")
                raise AssertionError("system_one")

        driver._jev = lambda: Jev()
        out = asyncio.run(driver.delivery({"fulfillment": "home"}))
        self.assertEqual(called, [])
        self.assertTrue(out.get("needs_human"))
        self.assertNotIn("system_one", json.dumps(out))

    def test_overlay_needs_human_is_returned_unchanged(self):
        page = DeliveryPage([
            _popup("Montevideo 1951", "Confirmar", "Cambiar", "Cerrar", sticky=True),
            Node("radio", name="Retiro en tienda"),
        ], rows=_BRANCHES)
        out = _run(page, {
            "fulfillment": "pickup",
            "street": "Montevideo",
            "number": "1951",
        })
        self.assertEqual(out, {"needs_human": True, "reason": "address_popup"})
        self.assertEqual(page.clicks, ["Cerrar", "Cerrar"])
        self.assertNotIn("Confirmar", page.clicks)
        self.assertNotIn("Retiro en tienda", page.clicks)
        self.assertEqual(page.evaluations, 0)
        self.assertNotIn("Montevideo", json.dumps(out))


if __name__ == "__main__":
    unittest.main()
