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


class _Title:
    def __init__(self, text):
        self.text = text
        self.first = self

    async def inner_text(self):
        return self.text


class _MainAdd:
    def __init__(self, page):
        self.page = page

    def get_by_role(self, role, name=None):
        if role != "button":
            return _Button(self, [])
        matched = [label for label in ["Agregar"] if name is None or name.search(label)]
        return _Button(self.page, matched)


class _Detail:
    """app-product-detail: shown only on the URLs the page lists."""

    def __init__(self, page):
        self.page = page
        self.first = self

    def _shown(self):
        return self.page.url in self.page.detail_urls

    async def wait_for(self, state="visible", timeout=None):
        if not self._shown():
            raise TimeoutError("app-product-detail")

    def locator(self, selector):
        if selector == "h1":
            return _Title(self.page.detail_name)
        if selector == "article product-add-show-remove":
            return _MainAdd(self.page)
        raise AssertionError(selector)


class ShopPage:
    """Search rows plus cart payloads. The last payload repeats."""

    def __init__(self, rows, carts, *, detail_name="Yerba Playadito", detail_urls=(_PRODUCT,)):
        self.rows = rows
        self.carts = list(carts)
        self.trace = []
        self.url = ""
        self.detail_name = detail_name
        self.detail_urls = set(detail_urls)

    async def goto(self, url, wait_until=None):
        self.trace.append(("goto", url))
        self.url = url

    def locator(self, selector):
        if selector == "app-product-detail":
            return _Detail(self)
        if selector != "constructor-result-item":
            raise AssertionError(selector)
        return _Results(self, self.rows)

    def get_by_role(self, role, name=None):
        # A page-wide Agregar is the bug: on the home page it is a carousel card.
        if role == "button" and name is not None and name.search("Agregar"):
            self.trace.append("page-wide-agregar")
            return _Button(self, ["Agregar (page-wide)"])
        return _Button(self, [])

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


class ScopedAgregarTest(unittest.IsolatedAsyncioTestCase):
    async def test_shop_on_home_page_never_clicks_a_page_wide_agregar(self):
        page = ShopPage([], [_cart([])], detail_urls=())
        driver = _driver(page)
        out = await driver.shop([{"name": "Leche", "url": _CATALOG}])
        self.assertEqual(out, {"needs_human": True, "reason": "product_page_missing"})
        self.assertNotIn("page-wide-agregar", page.trace)
        self.assertFalse([t for t in page.trace if isinstance(t, tuple) and t[0] == "click"])
        self.assertEqual(driver._pending_line, "Leche")

    async def test_shop_falls_back_to_name_search_when_the_catalog_url_redirects(self):
        page = ShopPage(
            [{"name": "Yerba Playadito", "href": _PRODUCT}],
            [_cart(["Yerba Playadito"])],
        )
        out = await _driver(page).shop([{"name": "Yerba Playadito", "url": _CATALOG}])
        self.assertEqual(out, {"ok": True})
        gotos = [t[1] for t in page.trace if isinstance(t, tuple) and t[0] == "goto"]
        self.assertEqual(gotos, [_CATALOG, _SLUG, _PRODUCT])
        self.assertIn(("click", "Agregar"), page.trace)
        self.assertNotIn("page-wide-agregar", page.trace)

    async def test_shop_refuses_a_detail_page_for_another_product(self):
        page = ShopPage(
            [{"name": "Yerba Playadito", "href": _PRODUCT}],
            [_cart([])],
            detail_name="Tabla De Quesos Especiales",
        )
        out = await _driver(page).shop([{"name": "yerba playadito"}])
        self.assertEqual(out, {"needs_human": True, "reason": "product_page_missing"})
        self.assertFalse([t for t in page.trace if isinstance(t, tuple) and t[0] == "click"])

    async def test_shop_clicks_only_the_detail_agregar(self):
        page = ShopPage(
            [{"name": "Yerba Playadito", "href": _PRODUCT}],
            [_cart(["Yerba Playadito"])],
        )
        out = await _driver(page).shop([{"name": "yerba playadito"}])
        self.assertEqual(out, {"ok": True})
        self.assertEqual([t for t in page.trace if isinstance(t, tuple) and t[0] == "click"], [("click", "Agregar")])
        self.assertNotIn("page-wide-agregar", page.trace)


class EmptyCartPollTest(unittest.IsolatedAsyncioTestCase):
    async def test_poll_empty_cart_waits_while_the_cart_has_lines(self):
        full = ShopPage([], [_cart(["Yerba", "Leche"])])
        self.assertEqual(await _driver(full).poll("empty_cart"), {"waiting": True})
        empty = ShopPage([], [_cart([])])
        self.assertEqual(await _driver(empty).poll("empty_cart"), {"cleared": True})
        broken = ShopPage([], [])
        self.assertEqual(await _driver(broken).poll("empty_cart"), {"waiting": True})
        self.assertFalse([t for t in full.trace if isinstance(t, tuple) and t[0] == "goto"])


class _Code:
    def __init__(self, shown):
        self.shown = shown
        self.first = self

    async def count(self):
        return 1 if self.shown else 0

    async def is_visible(self):
        return self.shown


class _CajaStill:
    """/caja after a stop. Any goto is a reload under the person."""

    def __init__(self):
        self.code = False
        self.gotos = []

    def get_by_label(self, _pattern):
        return _Code(self.code)

    async def goto(self, url, wait_until=None):
        self.gotos.append(url)


class CajaResumeTest(unittest.IsolatedAsyncioTestCase):
    async def test_poll_checkout_after_step_timeout_waits_until_the_code(self):
        page = _CajaStill()
        driver = _driver(page)
        driver._caja_stop = "caja_step_timeout"
        self.assertEqual(await driver.poll("checkout"), {"waiting": True})
        page.code = True
        self.assertEqual(await driver.poll("checkout"), {"cleared": True})
        self.assertEqual(page.gotos, [])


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

    def locator(self, css):
        return _StepControls(self.page, self.key, css)


class _StepControls:
    """`scope.locator("button:visible, a:visible").filter(has_text=...)`, as the /caja walk asks."""

    def __init__(self, page, scope, css):
        self.page = page
        self.scope = scope
        self.css = css

    def filter(self, has_text=None, **kwargs):
        if self.scope in self.page.shown and "button:visible" in self.css and has_text.search("Siguiente"):
            return _Named(self.page, "Siguiente")
        return _Named(self.page, "nothing")

    async def all_inner_texts(self):
        return []


class _Named:
    def __init__(self, page, name):
        self.page = page
        self.name = name
        self.first = self
        self.last = self

    async def scroll_into_view_if_needed(self, **kwargs):
        return None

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
        self.roles = []

    async def goto(self, url, wait_until=None):
        self.gotos.append(url)

    async def evaluate(self, _script):
        chosen = [{"text": "1 pagos de 2474", "at": 0}]
        return {"roots": 1, "selects": 1, "shown": True, "chosen": chosen, "summary": ""}

    def locator(self, selector):
        return _Node(self, selector)

    def get_by_role(self, role, name=None, exact=None):
        self.roles.append((role, name))
        return _Named(self, name)


class CheckoutFlowTest(unittest.IsolatedAsyncioTestCase):
    async def test_checkout_passes_the_driver_fulfillment(self):
        home = _driver(CajaPage("Envío programado"))
        home._fulfillment = "home"
        self.assertEqual(await home.checkout(), {"ok": True})
        self.assertEqual(home.page.gotos, [_CAJA])
        self.assertEqual(home.page.clicks, ["Siguiente", "Siguiente", "Siguiente"])
        self.assertNotIn("Confirmar Pago", home.page.clicks)
        # The step control is found by text in the checkout, not by the link role.
        self.assertFalse([r for r in home.page.roles if r[1] == "Siguiente"])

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

class _ShopGotoTimesOut(ShopPage):
    async def goto(self, url, wait_until=None):
        self.trace.append(("goto", url))
        raise Exception("Timeout 30000ms exceeded.")


class _AddTimesOut(_Button):
    async def click(self):
        self.page.trace.append(("click", self.names[0]))
        raise Exception("Timeout 30000ms exceeded.")


class _MainAddTimesOut(_MainAdd):
    def get_by_role(self, role, name=None):
        return _AddTimesOut(self.page, ["Agregar"])


class _DetailAddTimesOut(_Detail):
    def locator(self, selector):
        if selector == "article product-add-show-remove":
            return _MainAddTimesOut(self.page)
        return super().locator(selector)


class _ShopAddTimesOut(ShopPage):
    def locator(self, selector):
        if selector == "app-product-detail":
            return _DetailAddTimesOut(self)
        return super().locator(selector)


class _Card:
    def __init__(self, page):
        self.page = page
        self.first = self

    async def count(self):
        return 1

    async def click(self):
        self.page.clicks.append("card")
        raise Exception("Timeout 30000ms exceeded.")


class _CardTimesOut(CvvPage):
    def get_by_label(self, pattern):
        return _Label(False)

    def get_by_role(self, role, name=None):
        if role == "radio":
            return _Card(self)
        self.clicks.append(role)
        return _Label(False)


class PageTimeoutTest(unittest.IsolatedAsyncioTestCase):
    # tote-hq/changuito-tasks#272
    async def test_shop_goto_timeout_is_a_page_timeout_stop(self):
        page = _ShopGotoTimesOut(
            [{"name": "Yerba Playadito", "href": _PRODUCT}],
            [_cart(["Yerba Playadito"])],
        )
        out = await _driver(page).shop([{"name": "yerba playadito", "sku": "222"}])
        self.assertEqual(out, {"needs_human": True, "reason": "page_timeout"})
        self.assertEqual([t for t in page.trace if t[0] != "goto"], [])

    async def test_shop_add_click_timeout_is_a_page_timeout_stop(self):
        page = _ShopAddTimesOut(
            [{"name": "Yerba Playadito", "href": _PRODUCT}],
            [_cart(["Yerba Playadito"])],
        )
        driver = _driver(page)
        out = await driver.shop([{"name": "yerba playadito", "sku": "222"}])
        self.assertEqual(out, {"needs_human": True, "reason": "page_timeout"})
        self.assertEqual(page.trace.count(("click", "Agregar")), 1)
        self.assertFalse(any(t[0] == "cart" for t in page.trace if isinstance(t, tuple)))
        self.assertEqual(driver._added, set())

    async def test_prepare_payment_click_timeout_needs_a_person(self):
        page = _CardTimesOut()
        out = await _driver(page).prepare_payment()
        self.assertEqual(out, {"needs_human": True, "reason": "page_timeout"})
        self.assertEqual(page.clicks, ["card"])



# ---- T2/T3: the login form is filled from the account's own variables ------

_LOGIN_USER = "login-user-sentinel"
_LOGIN_PASSWORD = "login-password-sentinel"


class _LoginField:
    def __init__(self, page, name):
        self.page = page
        self.name = name
        self.first = self

    def _present(self):
        return self.name is not None and self.name in self.page.values

    async def count(self):
        return 1 if self._present() else 0

    async def is_visible(self):
        return self._present()

    async def wait_for(self, state="visible", timeout=None):
        return None

    async def input_value(self):
        return self.page.values[self.name]

    async def fill(self, value):
        self.page.fills.append(self.name)
        self.page.values[self.name] = value


class _LoginButton:
    def __init__(self, page, shown):
        self.page = page
        self.shown = shown
        self.first = self

    async def count(self):
        return 1 if self.shown else 0

    async def is_visible(self):
        return self.shown

    async def wait_for(self, state="visible", timeout=None):
        return None

    async def click(self):
        self.page.clicks.append("Ingresar")
        if self.page.clear_on_click:
            self.page.values["password"] = ""


class _Nothing:
    first = None

    def __init__(self):
        self.first = self

    async def count(self):
        return 0

    async def is_visible(self):
        return False

    async def inner_text(self):
        return ""


class _Frame(_Nothing):
    def __init__(self, shown):
        super().__init__()
        self.shown = shown

    async def count(self):
        return 1 if self.shown else 0

    async def is_visible(self):
        return self.shown


class LoginPage:
    """Coto's /ingresar with a user field, a password field and Ingresar."""

    def __init__(self, *, password_field=True, captcha=False, clear_on_click=False):
        self.values = {"user": ""}
        if password_field:
            self.values["password"] = ""
        self.captcha = captcha
        self.clear_on_click = clear_on_click
        self.fills = []
        self.clicks = []
        self.urls = []

    async def goto(self, url, wait_until=None):
        self.urls.append(url)

    async def wait_for_timeout(self, _ms):
        return None

    async def evaluate(self, _script, _url):
        return None

    def get_by_label(self, pattern):
        if pattern.search("Contraseña"):
            return _LoginField(self, "password")
        if pattern.search("Usuario"):
            return _LoginField(self, "user")
        return _LoginField(self, None)

    def get_by_role(self, role, name=None):
        if role == "button" and name is not None and name.search("Ingresar"):
            return _LoginButton(self, True)
        return _Nothing()

    def locator(self, selector):
        if "recaptcha" in selector.lower():
            return _Frame(self.captcha)
        return _Nothing()


class _Out:
    async def __call__(self, _page, log=None):
        return "out"


def _login_driver(page):
    return LiveCotoDriver(page, _LOGIN_USER, _LOGIN_PASSWORD)


class FillLoginFormTest(unittest.IsolatedAsyncioTestCase):
    async def test_fill_login_form_fills_both_fields(self):
        from coto_live import fill_login_form

        page = LoginPage()
        self.assertTrue(await fill_login_form(page, _LOGIN_USER, _LOGIN_PASSWORD))
        self.assertEqual(page.values, {"user": _LOGIN_USER, "password": _LOGIN_PASSWORD})
        self.assertEqual(page.clicks, [])

    async def test_fill_login_form_only_empty_keeps_typed_value(self):
        from coto_live import fill_login_form

        page = LoginPage()
        page.values["user"] = "typed"
        self.assertTrue(await fill_login_form(page, _LOGIN_USER, _LOGIN_PASSWORD, only_empty=True))
        self.assertEqual(page.values, {"user": "typed", "password": _LOGIN_PASSWORD})
        self.assertEqual(page.fills, ["password"])
        self.assertEqual(page.clicks, [])

    async def test_fill_login_form_missing_field_returns_false(self):
        from coto_live import fill_login_form

        page = LoginPage(password_field=False)
        self.assertFalse(await fill_login_form(page, _LOGIN_USER, _LOGIN_PASSWORD))
        self.assertEqual(page.fills, [])
        self.assertEqual(page.values, {"user": ""})


class LoginStopTest(unittest.IsolatedAsyncioTestCase):
    async def _login(self, page, driver=None):
        from unittest.mock import patch

        driver = driver or _login_driver(page)
        with patch("coto_live.api_session", _Out()):
            return driver, await driver.login()

    async def test_login_stop_with_captcha_reports_login_captcha(self):
        page = LoginPage(captcha=True, clear_on_click=True)
        _driver, out = await self._login(page)
        self.assertEqual(out, {"needs_human": True, "reason": "login_captcha"})
        self.assertEqual(page.values["password"], _LOGIN_PASSWORD)
        self.assertEqual(page.clicks, ["Ingresar"])

    async def test_login_stop_without_captcha_stays_login_unverified(self):
        page = LoginPage(captcha=False, clear_on_click=True)
        _driver, out = await self._login(page)
        self.assertEqual(out, {"needs_human": True, "reason": "login_unverified"})
        self.assertEqual(page.values["password"], _LOGIN_PASSWORD)
        self.assertEqual(page.clicks, ["Ingresar"])

    async def test_poll_login_refills_cleared_fields_without_clicking(self):
        from unittest.mock import patch

        page = LoginPage(captcha=True, clear_on_click=True)
        driver, _out = await self._login(page)
        clicks = list(page.clicks)
        page.values["user"] = ""
        page.values["password"] = ""
        with patch("coto_live.api_session", _Out()):
            polled = await driver.poll("login")
        self.assertEqual(polled, {"waiting": True})
        self.assertEqual(page.values, {"user": _LOGIN_USER, "password": _LOGIN_PASSWORD})
        self.assertEqual(page.clicks, clicks)

    async def test_one_ingresar_per_job_still_holds(self):
        page = LoginPage(captcha=True, clear_on_click=True)
        driver, _first = await self._login(page)
        _driver, second = await self._login(page, driver)
        self.assertEqual(second, {"needs_human": True, "reason": "login_unverified"})
        self.assertEqual(page.clicks, ["Ingresar"])


if __name__ == "__main__":
    unittest.main()
