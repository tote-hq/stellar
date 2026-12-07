"""Driver wiring for Coto search, empty cart, checkout, and the pay button.

Fake pages only. No browser and no network.
"""

import unittest

from coto_live import LiveCotoDriver, _PAY_BUTTON, _norm_name, _product_target
from coto_shop import empty_cart as shop_empty_cart

_SLUG = "https://www.coto.com.ar/productos/yerba-playadito"
_PRODUCT = "https://www.coto.com.ar/productos/yerba-playadito/_/R-1"
_CATALOG = "https://www.coto.com.ar/product/leche"
_CAJA = "https://www.coto.com.ar/caja/"


def _cart(names):
    items = {}
    for index, name in enumerate(names):
        items[f"id{index}"] = {
            "cantidad": 1,
            "total": 10,
            "producto": {"nombre": name, "skuId": f"sku{index}"},
        }
    return {"output": {"totalCarro": len(names), "productoItems": items}}


class ProductTargetTest(unittest.TestCase):
    def test_name_only_uses_the_slug_and_a_catalog_url_stays(self):
        self.assertEqual(
            _product_target({"name": "yerba playadito", "sku": "222"}),
            _SLUG,
        )
        self.assertNotIn("222", _product_target({"name": "yerba playadito", "sku": "222"}))
        self.assertEqual(
            _product_target({"name": "Leche", "sku": "111", "url": _CATALOG}),
            _CATALOG,
        )
        self.assertEqual(
            _product_target({"name": "Pan lactal", "url": "https://evil.example/product/pan"}),
            "https://www.coto.com.ar/productos/pan-lactal",
        )


class _Button:
    def __init__(self, page, names):
        self.page = page
        self.names = names
        self.first = self

    async def count(self):
        return 1 if self.names else 0

    async def wait_for(self, state="visible", timeout=None):
        if not self.names:
            raise TimeoutError("add control")

    async def click(self):
        self.page.trace.append(("click", self.names[0]))

    async def is_visible(self):
        return bool(self.names)


class _ResultWait:
    def __init__(self, page, rows):
        self.page = page
        self.rows = rows

    async def wait_for(self, state="visible", timeout=None):
        self.page.trace.append("results")
        if not self.rows:
            raise TimeoutError("constructor-result-item")


class _ResultLink:
    def __init__(self, row):
        self.row = row
        self.first = self

    async def count(self):
        return 0 if self.row is None else 1

    async def inner_text(self):
        return self.row["name"]

    async def get_attribute(self, key):
        return self.row["href"]


class _ResultItem:
    def __init__(self, row):
        self.row = row

    def locator(self, selector):
        if "/_/R-" not in selector:
            return _ResultLink(None)
        return _ResultLink(self.row)


class _Results:
    def __init__(self, page, rows):
        self.page = page
        self.rows = rows
        self.first = _ResultWait(page, rows)

    async def count(self):
        return len(self.rows)

    def nth(self, index):
        return _ResultItem(self.rows[index])


class ShopPage:
    """Search rows plus cart payloads. The last payload repeats."""

    def __init__(self, rows, carts):
        self.rows = rows
        self.carts = list(carts)
        self.trace = []

    async def goto(self, url, wait_until=None):
        self.trace.append(("goto", url))

    def locator(self, selector):
        if selector != "constructor-result-item":
            raise AssertionError(selector)
        return _Results(self, self.rows)

    def get_by_role(self, role, name=None):
        if role != "button":
            return _Button(self, [])
        labels = ["Agregar"]
        matched = [label for label in labels if name is None or name.search(label)]
        return _Button(self, matched)

    async def evaluate(self, script, url):
        self.trace.append(("cart", url))
        if not self.carts:
            return None
        if len(self.carts) == 1:
            return self.carts[0]
        return self.carts.pop(0)


def _driver(page):
    return LiveCotoDriver(page, "ops-user", "ops-secret")


class ShopFlowTest(unittest.IsolatedAsyncioTestCase):
    async def test_name_search_opens_the_result_adds_and_confirms_on_the_cart(self):
        page = ShopPage(
            [{"name": "Yerba Playadito", "href": _PRODUCT}],
            [_cart(["Yerba Playadito"])],
        )
        added = await _driver(page).shop([{"name": "yerba playadito", "sku": "222"}])
        self.assertEqual(added, {"ok": True})
        self.assertEqual(
            page.trace[:4],
            [
                ("goto", _SLUG),
                "results",
                ("goto", _PRODUCT),
                ("click", "Agregar"),
            ],
        )
        self.assertEqual(page.trace[4][0], "cart")
        self.assertIn("getCarrito", page.trace[4][1])

    async def test_an_unconfirmed_add_is_line_unverified_and_stays_pending(self):
        page = ShopPage(
            [{"name": "Yerba Playadito", "href": _PRODUCT}],
            [_cart(["Aceite de girasol"])],
        )
        driver = _driver(page)
        missed = await driver.shop([{"name": "yerba playadito"}])
        self.assertEqual(missed, {"needs_human": True, "reason": "line_unverified"})
        self.assertEqual(driver._pending_line, "yerba playadito")
        self.assertNotIn(_norm_name("yerba playadito"), driver._added)
        self.assertIn(("click", "Agregar"), page.trace)


class _CartRead:
    """Cart JSON, plus page text the wait must ignore."""

    def __init__(self, payload, text):
        self.payload = payload
        self.text = text
        self.url = "https://www.coto.com.ar/checkout/ok"
        self.reads = []

    async def evaluate(self, script, url):
        self.reads.append(url)
        return self.payload

    def locator(self, selector):
        return _Body(self.text)


class _Body:
    def __init__(self, text):
        self.text = text

    async def inner_text(self):
        return self.text


class ShopClearedTest(unittest.IsolatedAsyncioTestCase):
    async def test_shop_cleared_follows_the_cart_api(self):
        present = _CartRead(_cart(["Yerba Playadito"]), text="Aceite")
        driver = _driver(present)
        driver._pending_line = "yerba playadito"
        self.assertTrue(await driver._shop_cleared())
        self.assertIsNone(driver._pending_line)
        self.assertIn(_norm_name("yerba playadito"), driver._added)
        self.assertTrue(present.reads)

        # The product is on the page text and the URL is the cart. The API says it is not.
        absent = _CartRead(_cart(["Aceite"]), text="yerba playadito")
        absent.url = "https://www.coto.com.ar/carrito"
        waiting = _driver(absent)
        waiting._pending_line = "yerba playadito"
        self.assertFalse(await waiting._shop_cleared())
        self.assertEqual(waiting._pending_line, "yerba playadito")
        self.assertEqual(waiting._added, set())


class _ApiPage:
    def __init__(self, payload):
        self.payload = payload
        self.gotos = []

    async def evaluate(self, script, url):
        return self.payload

    async def goto(self, url, wait_until=None):
        self.gotos.append(url)

    async def wait_for_timeout(self, _ms):
        return None

    def locator(self, selector):
        return _Empty()

    def get_by_role(self, role, name=None):
        return _Empty()


class _Empty:
    first = None

    def __init__(self):
        self.first = self

    async def count(self):
        return 0

    def locator(self, selector):
        return _Empty()

    def nth(self, index):
        return _Empty()

    async def is_visible(self):
        return False

    def get_by_role(self, role, name=None):
        return _Empty()


class EmptyCartTest(unittest.IsolatedAsyncioTestCase):
    async def test_empty_cart_returns_what_the_shop_module_returns(self):
        down_driver = _ApiPage(None)
        down_direct = _ApiPage(None)
        self.assertEqual(
            await _driver(down_driver).empty_cart(),
            await shop_empty_cart(down_direct),
        )
        self.assertEqual(
            await _driver(down_driver).empty_cart(),
            {"needs_human": True, "reason": "cart_api_unavailable"},
        )

        full = _cart(["Yerba Playadito"])
        self.assertEqual(
            await _driver(_ApiPage(full)).empty_cart(),
            await shop_empty_cart(_ApiPage(full)),
        )
        self.assertEqual(
            await _driver(_ApiPage(full)).empty_cart(),
            {"needs_human": True, "reason": "cart_not_empty"},
        )


class _Node:
    def __init__(self, page, key):
        self.page = page
        self.key = key
        self.first = self

    async def wait_for(self, state="visible", timeout=None):
        if self.key not in self.page.shown:
            raise TimeoutError(self.key)

    async def count(self):
        return 1 if self.key in self.page.shown else 0

    async def inner_text(self):
        return self.page.texts.get(self.key, "")

    async def input_value(self):
        return self.page.values.get(self.key, "")

    async def evaluate(self, script):
        return self.page.indexes.get(self.key, -1)

    async def click(self):
        self.page.clicks.append(self.key)

    async def is_visible(self):
        return self.key in self.page.shown


class _Named:
    def __init__(self, page, name):
        self.page = page
        self.name = name
        self.first = self

    async def click(self):
        self.page.clicks.append(self.name)

    async def count(self):
        return 1


class CajaPage:
    def __init__(self, delivery_text):
        self.texts = {"delivery-way": delivery_text}
        self.values = {"#datepicker": "07/12/2026"}
        self.indexes = {
            "#datepickerRangoHorario": 0,
            "app-payment-plan-info select": 0,
        }
        self.shown = {
            "app-cuantica-checkout-main",
            "delivery-way",
            "#datepicker",
            "#datepickerRangoHorario",
            "input[name=forp]",
            "input[name=forp]:checked",
            "app-payment-plan-info select",
            "#securityCodeField",
        }
        self.clicks = []
        self.gotos = []

    async def goto(self, url, wait_until=None):
        self.gotos.append(url)

    def locator(self, selector):
        return _Node(self, selector)

    def get_by_role(self, role, name=None, exact=None):
        return _Named(self, name)


class CheckoutFlowTest(unittest.IsolatedAsyncioTestCase):
    async def test_checkout_passes_the_driver_fulfillment(self):
        home = _driver(CajaPage("Envío programado"))
        home._fulfillment = "home"
        self.assertEqual(await home.checkout(), {"ok": True})
        self.assertEqual(home.page.gotos, [_CAJA])
        self.assertEqual(home.page.clicks, ["Siguiente", "Siguiente", "Siguiente"])
        self.assertNotIn("Confirmar Pago", home.page.clicks)

        pickup = _driver(CajaPage("Envío programado"))
        pickup._fulfillment = "pickup"
        self.assertEqual(
            await pickup.checkout(),
            {"needs_human": True, "reason": "caja_mode_mismatch"},
        )


class PayButtonTest(unittest.TestCase):
    def test_pay_button_matches_confirm_and_not_a_bare_confirm(self):
        self.assertIsNotNone(_PAY_BUTTON.fullmatch("Confirmar Pago"))
        self.assertIsNotNone(_PAY_BUTTON.fullmatch("Pagar"))
        self.assertIsNotNone(_PAY_BUTTON.fullmatch("Confirmar compra"))
        self.assertIsNone(_PAY_BUTTON.fullmatch("Confirmar"))


class _Label:
    def __init__(self, visible):
        self.visible = visible
        self.first = self

    async def count(self):
        return 1 if self.visible else 0

    async def is_visible(self):
        return self.visible


class CvvPage:
    def __init__(self):
        self.clicks = []

    def get_by_label(self, pattern):
        visible = hasattr(pattern, "search") and pattern.search("Código de seguridad") is not None
        return _Label(visible)

    def get_by_role(self, role, name=None):
        self.clicks.append(role)
        return _Label(False)


class PreparePaymentTest(unittest.IsolatedAsyncioTestCase):
    async def test_cvv_screen_needs_a_person_for_the_card_challenge(self):
        page = CvvPage()
        driver = _driver(page)
        self.assertEqual(await driver.prepare_payment(), {"needs_human": True})
        self.assertEqual(await driver.classify(), "card")
        self.assertEqual(page.clicks, [])


if __name__ == "__main__":
    unittest.main()
