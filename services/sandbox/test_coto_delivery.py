"""Delivery through opciones-entrega on fake pages. No browser and no network."""

import asyncio
import contextlib
import io
import json
import unittest
from pathlib import Path

from coto_fields import PICKUP_LABEL
from coto_live import LiveCotoDriver

_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "coto"
_STREET = "Avenida de Prueba"
_NUMBER = "100"
_HOME = {"fulfillment": "home", "street": _STREET, "number": _NUMBER}
_BRANCH = "Sucursal HONDURAS (56)"


def _load(name):
    return json.loads((_FIXTURES / name).read_text())


class Empty:
    def __init__(self):
        self.first = self

    async def count(self):
        return 0

    async def is_visible(self):
        return False

    async def inner_text(self):
        return ""

    async def click(self):
        return None

    async def wait_for(self, state="visible", timeout=None):
        raise TimeoutError("missing")

    def nth(self, _index):
        return Empty()

    def get_by_role(self, _role, name=None):
        return Empty()

    def locator(self, _selector):
        return Empty()


class Button:
    def __init__(self, page, label):
        self.page = page
        self.label = label
        self.first = self

    async def count(self):
        return 1

    async def click(self):
        self.page.clicks.append(self.label)
        if self.label == "Guardar":
            self.page.finish_save()
        elif self.label == "Seleccionar":
            self.page.finish_select()


class LateButton(Button):
    """Not on the page until somebody waits for it, like Coto's own app draws it."""

    def __init__(self, page):
        super().__init__(page, "Retiro en tienda")
        self.shown = False

    async def count(self):
        return 1 if self.shown else 0

    async def wait_for(self, state="visible", timeout=None):
        self.shown = True


class TextNode:
    def __init__(self, text):
        self.text = text
        self.first = self

    async def count(self):
        return 1

    async def inner_text(self):
        return self.text


class ClickNode:
    def __init__(self, page, label):
        self.page = page
        self.label = label
        self.first = self

    async def count(self):
        return 1

    async def click(self):
        self.page.clicks.append(self.label)


class AddressCard:
    def __init__(self, page, text):
        self.page = page
        self.text = text

    async def inner_text(self):
        return self.text

    def get_by_role(self, role, name=None):
        if role == "button" and name is not None and name.search("Seleccionar"):
            return Button(self.page, "Seleccionar")
        return Empty()


class BranchCard:
    def __init__(self, page, label):
        self.page = page
        self.label = label

    def locator(self, selector):
        if selector == "p":
            return TextNode(self.label)
        if selector == "div.card-notifation":
            return ClickNode(self.page, self.label)
        return Empty()


class CardList:
    def __init__(self, items):
        self.items = items
        self.first = self

    async def count(self):
        return len(self.items)

    async def wait_for(self, state="visible", timeout=None):
        if not self.items:
            raise TimeoutError("missing")

    def nth(self, index):
        return self.items[index]


class Page:
    """Answers api_get from fixtures and records clicks and gotos."""

    def __init__(self, delivery=None, branches=None, *, api_none=False):
        self.delivery = delivery
        self.branches = branches
        self.api_none = api_none
        self.url = "https://www.coto.com.ar/"
        self.gotos = []
        self.clicks = []
        self.delivery_reads = 0
        self.page_buttons = []
        self.address_cards = []
        self.branch_cards = []
        self.keyboard = self

    async def press(self, _key):
        return None

    async def goto(self, url, wait_until=None):
        self.gotos.append(url)
        self.url = url

    async def wait_for_url(self, pattern, timeout=None):
        if pattern.search(self.url or ""):
            return None
        raise TimeoutError("url")

    async def evaluate(self, script, url):
        if self.api_none:
            return None
        if "getDireccionesEntrega" in url:
            self.delivery_reads += 1
            return self.delivery
        if "getSucursalesPickUp" in url:
            return self.branches
        return None

    def get_by_role(self, role, name=None):
        if role != "button" or name is None:
            return Empty()
        for label in self.page_buttons:
            matched = name.search(label) if hasattr(name, "search") else name == label
            if matched:
                return Button(self, label)
        return Empty()

    def locator(self, selector):
        if selector == "address-card":
            return CardList(self.address_cards)
        if selector == "sucursal-card":
            return CardList(self.branch_cards)
        return Empty()

    def finish_select(self):
        return None

    def finish_save(self):
        return None


def _driver(page):
    return LiveCotoDriver(page, "ops-user", "ops-secret")


def _run(page, address):
    return asyncio.run(_driver(page).delivery(address))


def _pickup_saved_page():
    delivery = _load("delivery_options_pickup.json")
    for row in delivery["domiciliosPickUp"]:
        row["DIRECCION_SELECCIONADA"] = False
    for row in delivery["domicilios"]:
        row["DIRECCION_SELECCIONADA"] = False
    page = Page(delivery=delivery, branches=_load("pickup_branches.json"))
    page.address_cards = [AddressCard(page, _BRANCH)]

    def select():
        for row in page.delivery["domiciliosPickUp"]:
            row["DIRECCION_SELECCIONADA"] = True

    page.finish_select = select
    return page


def _new_branch_page(*, cards, save_selects=True, buttons=None):
    page = Page(delivery=_load("delivery_options_home.json"), branches=_load("pickup_branches.json"))
    page.page_buttons = ["Retiro en tienda", "Guardar"] if buttons is None else list(buttons)
    page.branch_cards = [BranchCard(page, label) for label in cards]

    def save():
        page.url = "https://www.coto.com.ar/micuenta/opciones-entrega"
        if save_selects:
            page.delivery = _load("delivery_options_pickup.json")

    page.finish_save = save
    return page


class CotoDeliveryTest(unittest.TestCase):
    def test_pickup_without_a_branch_asks_the_shopper(self):
        page = Page(delivery=_load("delivery_options_home.json"), branches=_load("pickup_branches.json"))
        out = _run(page, {"fulfillment": "pickup", "city": "Villa Prueba", "street": _STREET, "number": _NUMBER})
        ask = out["needs_shopper"]
        self.assertEqual(ask["label"], PICKUP_LABEL)
        self.assertEqual(ask["field_ref"], "pickup_branch")
        labels = [item["label"] for item in ask["options"]]
        self.assertEqual(
            labels,
            ["Sucursal NORTE (10)", _BRANCH, "Sucursal SUR (88)"],
        )
        by_label = {item["label"]: item["suggested"] for item in ask["options"]}
        self.assertTrue(by_label["Sucursal NORTE (10)"])
        self.assertFalse(by_label[_BRANCH])
        self.assertFalse(by_label["Sucursal SUR (88)"])
        self.assertEqual(page.clicks, [])
        self.assertNotIn(_STREET, json.dumps(out))

    def test_pickup_branch_already_selected_is_ok_with_no_click(self):
        page = Page(delivery=_load("delivery_options_pickup.json"))
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": _BRANCH})
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.clicks, [])
        self.assertEqual(page.delivery_reads, 1)

    def test_pickup_branch_saved_but_not_selected_clicks_seleccionar(self):
        page = _pickup_saved_page()
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": "(56)"})
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.clicks, ["Seleccionar"])
        self.assertGreaterEqual(page.delivery_reads, 2)
        self.assertNotIn("/agregar-domicilio", " ".join(page.gotos))

    def test_pickup_saved_selection_lands_on_a_later_read(self):
        page = _pickup_saved_page()
        late = page.finish_select
        reads_at_click = []

        def select_later():
            reads_at_click.append(page.delivery_reads)

        page.finish_select = select_later
        real_evaluate = page.evaluate

        async def evaluate(script, url):
            if reads_at_click and page.delivery_reads >= reads_at_click[0] + 2:
                late()
            return await real_evaluate(script, url)

        page.evaluate = evaluate
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": "(56)"})
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.clicks, ["Seleccionar"])
        self.assertGreaterEqual(page.delivery_reads, 4)

    def test_pickup_saved_never_selected_is_unverified_after_the_wait(self):
        page = _pickup_saved_page()
        page.finish_select = lambda: None
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": "(56)"})
        self.assertEqual(out, {"needs_human": True, "reason": "delivery_unverified"})
        # One read to open the options, then a bounded number of checks.
        self.assertLessEqual(page.delivery_reads, 1 + 8)
        self.assertGreater(page.delivery_reads, 2)

    def test_pickup_saved_clears_the_address_popup_before_seleccionar(self):
        page = _pickup_saved_page()
        driver = _driver(page)

        async def clear(_order):
            page.clicks.append("popup")
            return {"cleared": ["address_popup"]}

        driver._clear_delivery_overlays = clear
        out = asyncio.run(driver.delivery({"fulfillment": "pickup", "pickup_branch": "(56)"}))
        self.assertEqual(out, {"ok": True})
        self.assertIn("Seleccionar", page.clicks)
        self.assertLess(page.clicks.index("popup"), page.clicks.index("Seleccionar"))
        self.assertEqual(page.clicks[page.clicks.index("Seleccionar") - 1], "popup")

    def test_pickup_branch_not_saved_is_added_from_sucursal_cards(self):
        page = _new_branch_page(cards=["Sucursal NORTE (10)", _BRANCH])
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": _BRANCH})
        self.assertEqual(out, {"ok": True})
        self.assertIn("/micuenta/opciones-entrega", page.gotos[0])
        self.assertIn("/agregar-domicilio", page.gotos[1])
        self.assertEqual(page.clicks, ["Retiro en tienda", _BRANCH, "Guardar"])
        self.assertGreaterEqual(page.delivery_reads, 2)

    def test_pickup_branch_not_saved_is_unverified_when_the_api_stays_on_home(self):
        page = _new_branch_page(cards=[_BRANCH], save_selects=False)
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": _BRANCH})
        self.assertEqual(out, {"needs_human": True, "reason": "delivery_unverified"})
        self.assertIn("Guardar", page.clicks)

    def test_pickup_branch_not_saved_with_no_matching_card_names_no_branches(self):
        page = _new_branch_page(cards=["Sucursal NORTE (10)"])
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": _BRANCH})
        self.assertEqual(out, {"needs_human": True, "reason": "no_branches"})
        self.assertNotIn("Guardar", page.clicks)
        self.assertNotIn(_BRANCH, json.dumps(out))

    def test_pickup_without_retiro_en_tienda_names_pickup_control_missing(self):
        page = _new_branch_page(cards=[_BRANCH], buttons=["Guardar"])
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": _BRANCH})
        self.assertEqual(out, {"needs_human": True, "reason": "pickup_control_missing"})
        self.assertNotIn("Retiro en tienda", page.clicks)
        self.assertNotIn("Guardar", page.clicks)

    def test_pb_01_the_button_and_the_popover_drawn_late_still_choose_the_branch(self):
        page = _new_branch_page(cards=[_BRANCH], buttons=[])
        late = LateButton(page)
        real = page.get_by_role

        def get_by_role(role, name=None):
            if role == "button" and name is not None and name.search("Retiro en tienda"):
                return late
            return real(role, name=name)

        page.get_by_role = get_by_role
        page.page_buttons = ["Guardar"]
        driver = _driver(page)

        async def clear(_order):
            page.clicks.append("popup" if late.shown else "too early")
            return {"cleared": []}

        driver._clear_delivery_overlays = clear
        out = asyncio.run(driver.delivery({"fulfillment": "pickup", "pickup_branch": _BRANCH}))
        self.assertEqual(out, {"ok": True})
        # The first clear is the options page. The one that counts follows the button.
        self.assertEqual(page.clicks, ["too early", "popup", "Retiro en tienda", _BRANCH, "Guardar"])

    def test_pb_01_a_click_the_popover_took_is_tried_again(self):
        page = _new_branch_page(cards=[])
        taken = []

        class Covered(Button):
            async def click(self):
                taken.append(1)
                if len(taken) == 2:
                    self.page.branch_cards = [BranchCard(self.page, _BRANCH)]
                self.page.clicks.append(self.label)

        real = page.get_by_role

        def get_by_role(role, name=None):
            if role == "button" and name is not None and name.search("Retiro en tienda"):
                return Covered(page, "Retiro en tienda")
            return real(role, name=name)

        page.get_by_role = get_by_role
        out = _run(page, {"fulfillment": "pickup", "pickup_branch": _BRANCH})
        self.assertEqual(out, {"ok": True})
        self.assertEqual(len(taken), 2)

    def test_home_already_selected_is_ok(self):
        page = Page(delivery=_load("delivery_options_home.json"))
        page.address_cards = [AddressCard(page, f"{_STREET} {_NUMBER}")]
        out = _run(page, {"fulfillment": "home", "street": "avenida de prueba", "number": _NUMBER})
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.clicks, [])

    def test_home_not_selected_clicks_seleccionar_then_verifies(self):
        delivery = _load("delivery_options_home.json")
        delivery["domicilios"][0]["DIRECCION_SELECCIONADA"] = False
        page = Page(delivery=delivery)
        page.address_cards = [AddressCard(page, f"{_STREET} {_NUMBER}")]

        def select():
            page.delivery["domicilios"][0]["DIRECCION_SELECCIONADA"] = True

        page.finish_select = select
        out = _run(page, _HOME)
        self.assertEqual(out, {"ok": True})
        self.assertEqual(page.clicks, ["Seleccionar"])
        self.assertGreaterEqual(page.delivery_reads, 2)

    def test_home_with_no_saved_match_names_home_address_new(self):
        page = Page(delivery=_load("delivery_options_home.json"))
        page.address_cards = [AddressCard(page, f"{_STREET} {_NUMBER}")]
        out = _run(page, {"fulfillment": "home", "street": "Otra", "number": "9"})
        self.assertEqual(out, {"needs_human": True, "reason": "home_address_new"})
        self.assertEqual(page.clicks, [])

    def test_delivery_api_none_is_unavailable(self):
        page = Page(api_none=True)
        out = _run(page, _HOME)
        self.assertEqual(out, {"needs_human": True, "reason": "delivery_api_unavailable"})
        self.assertEqual(page.clicks, [])

    def test_delivery_done_follows_the_api_selection(self):
        pickup = Page(delivery=_load("delivery_options_pickup.json"))
        driver = _driver(pickup)
        driver._fulfillment = "pickup"
        self.assertTrue(asyncio.run(driver._delivery_done()))
        driver._wanted_branch = "56"
        self.assertTrue(asyncio.run(driver._delivery_done()))
        driver._wanted_branch = "10"
        self.assertFalse(asyncio.run(driver._delivery_done()))
        driver._fulfillment = "home"
        self.assertFalse(asyncio.run(driver._delivery_done()))

        home = _driver(Page(delivery=_load("delivery_options_home.json")))
        self.assertTrue(asyncio.run(home._delivery_done()))
        home._fulfillment = "pickup"
        self.assertFalse(asyncio.run(home._delivery_done()))

        missing = _driver(Page(api_none=True))
        self.assertFalse(asyncio.run(missing._delivery_done()))

    def test_delivery_does_not_log_the_address(self):
        page = Page(delivery=_load("delivery_options_home.json"), branches=_load("pickup_branches.json"))
        buf = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(err):
            home = _run(page, _HOME)
            asked = _run(
                Page(delivery=_load("delivery_options_home.json"), branches=_load("pickup_branches.json")),
                {"fulfillment": "pickup", "city": "Villa Prueba", "street": _STREET, "number": _NUMBER},
            )
        logged = buf.getvalue() + err.getvalue()
        self.assertEqual(home, {"ok": True})
        self.assertIn("needs_shopper", asked)
        self.assertNotIn(_STREET, logged)
        self.assertNotIn(_NUMBER, logged)
        self.assertNotIn(_STREET, json.dumps(asked))
        self.assertNotIn(_NUMBER, json.dumps(asked))

    def test_branch_radios_are_gone(self):
        self.assertFalse(hasattr(LiveCotoDriver, "_branch_rows"))
        self.assertFalse(hasattr(LiveCotoDriver, "_branch_chosen"))
        driver = _driver(Page())
        self.assertFalse(hasattr(driver, "_branch_rows"))
        self.assertFalse(hasattr(driver, "_branch_chosen"))


if __name__ == "__main__":
    unittest.main()
