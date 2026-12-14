"""Search URL, result picking, line check, and empty cart. No browser and no network."""

import json
import unittest
from pathlib import Path

from coto_shop import empty_cart, line_added, open_result, search_url

_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "coto"
_YERBA = "https://www.coto.com.ar/productos/yerba-playadito/_/R-1"


def _load(name):
    return json.loads((_FIXTURES / name).read_text())


def _cart(names, count=None):
    items = {}
    for index, name in enumerate(names):
        items[f"id{index}"] = {
            "cantidad": 1,
            "total": 10,
            "producto": {"nombre": name, "skuId": f"sku{index}"},
        }
    return {
        "output": {
            "totalCarro": len(names) if count is None else count,
            "productoItems": items,
        }
    }


class SearchUrlTest(unittest.TestCase):
    def test_search_url_slugs_the_name_and_rejects_blank(self):
        self.assertEqual(
            search_url("yerba playadito"),
            "https://www.coto.com.ar/productos/yerba-playadito",
        )
        self.assertEqual(
            search_url("Leche La Serenísima 1L"),
            "https://www.coto.com.ar/productos/leche-la-serenisima-1l",
        )
        self.assertIsNone(search_url("  "))


class _Items:
    def __init__(self, page, rows):
        self.page = page
        self.rows = rows

    @property
    def first(self):
        return _ItemWaiter(self.page, self.rows)

    async def count(self):
        return len(self.rows)

    def nth(self, index):
        return _Item(self.rows[index])


class _ItemWaiter:
    def __init__(self, page, rows):
        self.page = page
        self.rows = rows

    async def wait_for(self, state="visible", timeout=None):
        self.page.wait_timeouts.append((state, timeout))
        if not self.rows:
            raise TimeoutError("constructor-result-item")


class _Item:
    def __init__(self, row):
        self.row = row

    def locator(self, selector):
        if selector == "h3.nombre-producto":
            if "title" not in self.row:
                return _Link([])
            return _Link([{**self.row, "name": self.row["title"]}])
        if "/_/R-" not in selector:
            return _Link([])
        return _Link([self.row])


class _Link:
    def __init__(self, rows):
        self.rows = rows

    @property
    def first(self):
        return _Link(self.rows[:1])

    async def count(self):
        return len(self.rows)

    async def inner_text(self):
        return self.rows[0]["name"]

    async def get_attribute(self, key):
        self.rows[0]["attrs_read"].append(key)
        return self.rows[0]["href"]


class SearchPage:
    def __init__(self, rows):
        self.rows = [
            {"attrs_read": [], **row} for row in rows
        ]
        self.gotos = []
        self.wait_timeouts = []

    def locator(self, selector):
        if selector != "constructor-result-item":
            raise AssertionError(selector)
        return _Items(self, self.rows)

    async def goto(self, url, **kwargs):
        self.gotos.append(url)


class OpenResultTest(unittest.IsolatedAsyncioTestCase):
    async def test_open_result_goes_to_the_normalized_name(self):
        page = SearchPage([
            {"name": "Aceite de girasol", "href": "https://www.coto.com.ar/aceite/_/R-2"},
            {"name": "Yerba   Playadito", "href": "/productos/yerba-playadito/_/R-1"},
            {"name": "Leche entera", "href": "https://www.coto.com.ar/leche/_/R-3"},
        ])
        self.assertTrue(await open_result(page, "yerba playadito"))
        self.assertEqual(page.gotos, [_YERBA])
        self.assertEqual(page.wait_timeouts, [("visible", 10_000)])

    async def test_open_result_rejects_a_partial_name(self):
        page = SearchPage([
            {"name": "Yerba Playadito", "href": _YERBA},
            {"name": "Yerba Playadito 500g", "href": "https://www.coto.com.ar/yerba-500/_/R-4"},
        ])
        self.assertFalse(await open_result(page, "yerba"))
        self.assertEqual(page.gotos, [])

    async def test_open_result_reads_the_card_title_when_the_link_has_no_text(self):
        page = SearchPage([
            {"name": "", "title": "Leche La Serenísima Protein 1 Litro",
             "href": "/productos/leche-la-serenisima-protein-1-litro-/_/R-00633499-00633499-200"},
        ])
        self.assertTrue(await open_result(page, "Leche La Serenísima Protein 1 Litro"))
        self.assertEqual(
            page.gotos,
            ["https://www.coto.com.ar/productos/leche-la-serenisima-protein-1-litro-/_/R-00633499-00633499-200"],
        )

    async def test_open_result_skips_a_card_whose_title_is_another_product(self):
        page = SearchPage([
            {"name": "", "title": "Leche Protein La Serenisima 1L", "href": "https://www.coto.com.ar/a/_/R-5"},
            {"name": "", "title": "Leche descremada larga vida", "href": "https://www.coto.com.ar/b/_/R-6"},
        ])
        self.assertFalse(await open_result(page, "Leche La Serenísima Protein 1 Litro"))
        self.assertEqual(page.gotos, [])

    async def test_open_result_refuses_an_off_domain_href(self):
        page = SearchPage([
            {"name": "Yerba Playadito", "href": "https://evil.example/yerba"},
            {"name": "Pan", "href": "https://www.coto.com.ar/pan/_/R-9"},
        ])
        self.assertFalse(await open_result(page, "yerba playadito"))
        self.assertEqual(page.gotos, [])


class CartPage:
    """evaluate serves cart payloads. One payload is repeated once it is last."""

    def __init__(self, payloads):
        self.payloads = list(payloads)
        self.reads = []
        self.gotos = []

    async def evaluate(self, script, url):
        self.reads.append(url)
        if not self.payloads:
            return None
        if len(self.payloads) == 1:
            return self.payloads[0]
        return self.payloads.pop(0)

    async def goto(self, url, **kwargs):
        self.gotos.append(url)


class LineAddedTest(unittest.IsolatedAsyncioTestCase):
    async def test_line_added_is_true_on_the_second_cart_read(self):
        page = CartPage([_load("cart_empty.json"), _load("cart.json")])
        self.assertTrue(await line_added(page, "yerba de prueba", wait_ms=5000))
        self.assertEqual(len(page.reads), 2)
        self.assertTrue(all("getCarrito" in url for url in page.reads))

    async def test_line_added_is_false_after_the_deadline(self):
        page = CartPage([_load("cart.json")])
        self.assertFalse(await line_added(page, "yerba", wait_ms=600))
        self.assertGreaterEqual(len(page.reads), 2)

    async def test_line_added_is_none_when_every_read_fails(self):
        page = CartPage([None])
        self.assertIsNone(await line_added(page, "yerba de prueba", wait_ms=600))
        self.assertGreaterEqual(len(page.reads), 1)


class _Node:
    def __init__(self, tag, *, role=None, name=None, label=None, visible=True, children=None, on_click=None):
        self.tag = tag
        self.role = role
        self.name = name
        self.label = label
        self.visible = visible
        self.children = list(children or [])
        self.on_click = on_click
        self.page = None

    def click(self):
        self.page.clicks.append(self.name or self.label)
        if self.on_click is not None:
            self.on_click(self)


def _walk(nodes):
    for node in nodes:
        yield node
        yield from _walk(node.children)


def _bind(nodes, page):
    for node in _walk(nodes):
        node.page = page


def _selector_matches(node, selector):
    if selector == "shopping-cart-main":
        return node.tag == "shopping-cart-main"
    if selector == '[aria-label="Eliminar producto"]':
        return node.label == "Eliminar producto"
    if selector == "ngb-modal-window[role=dialog]":
        return node.tag == "ngb-modal-window" and node.role == "dialog"
    return False


def _name_matches(name, expected):
    if expected is None:
        return True
    if hasattr(expected, "search"):
        return expected.search(name or "") is not None
    return name == expected


class _Locator:
    def __init__(self, nodes):
        self.nodes = list(nodes)

    @property
    def first(self):
        return _Locator(self.nodes[:1])

    def nth(self, index):
        if index < 0 or index >= len(self.nodes):
            return _Locator([])
        return _Locator([self.nodes[index]])

    async def count(self):
        return len(self.nodes)

    async def is_visible(self):
        return bool(self.nodes) and self.nodes[0].visible

    async def click(self):
        self.nodes[0].click()

    def locator(self, selector):
        found = []
        for node in self.nodes:
            for child in _walk(node.children):
                if _selector_matches(child, selector):
                    found.append(child)
        return _Locator(found)

    def get_by_role(self, role, name=None):
        found = []
        for node in self.nodes:
            for child in _walk(node.children):
                if child.role == role and _name_matches(child.name, name):
                    found.append(child)
        return _Locator(found)


class CartDom:
    def __init__(self, payloads, *, stick=False):
        self.payloads = list(payloads)
        self.reads = []
        self.gotos = []
        self.clicks = []
        self.waits = []
        self.deletes = [
            _Node("button", role="button", label="Eliminar producto", name="Eliminar producto"),
            _Node("button", role="button", label="Eliminar producto", name="Eliminar producto"),
        ]
        self.dialog = _Node(
            "ngb-modal-window",
            role="dialog",
            visible=False,
            children=[
                _Node("button", role="button", name="Si, eliminar", on_click=self._confirm),
                _Node("button", role="button", name="No"),
            ],
        )
        self.stick = stick
        self.roots = [
            _Node(
                "button",
                role="button",
                label="Eliminar producto",
                name="Eliminar producto fuera",
            ),
            _Node(
                "shopping-cart-main",
                children=[
                    *self.deletes,
                    _Node("button", role="button", name="Vaciar Carro"),
                    _Node("button", role="button", name="Guardar Carro"),
                ],
            ),
            self.dialog,
        ]
        for delete in self.deletes:
            delete.on_click = self._show_dialog
        _bind(self.roots, self)

    def _show_dialog(self, _node):
        self.dialog.visible = True

    def _confirm(self, _node):
        self.dialog.visible = False
        if self.stick:
            return
        for delete in self.deletes:
            if delete.visible:
                delete.visible = False
                return

    async def evaluate(self, script, url):
        self.reads.append(url)
        if not self.payloads:
            return None
        if len(self.payloads) == 1:
            return self.payloads[0]
        return self.payloads.pop(0)

    async def goto(self, url, **kwargs):
        self.gotos.append(url)

    async def wait_for_timeout(self, ms):
        self.waits.append(ms)

    def locator(self, selector):
        return _Locator([node for node in _walk(self.roots) if _selector_matches(node, selector)])


class EmptyCartTest(unittest.IsolatedAsyncioTestCase):
    async def test_empty_cart_returns_ok_without_goto(self):
        page = CartPage([_load("cart_empty.json")])
        self.assertEqual(await empty_cart(page), {"ok": True})
        self.assertEqual(page.gotos, [])

    async def test_empty_cart_of_two_lines_confirms_each_delete(self):
        page = CartDom([_cart(["Yerba", "Leche"]), _load("cart_empty.json")])
        self.assertEqual(await empty_cart(page), {"ok": True})
        self.assertEqual(page.gotos, ["https://www.coto.com.ar/carrito"])
        self.assertEqual(
            page.clicks,
            ["Eliminar producto", "Si, eliminar", "Eliminar producto", "Si, eliminar"],
        )
        self.assertNotIn("Vaciar Carro", page.clicks)
        self.assertNotIn("Guardar Carro", page.clicks)
        self.assertNotIn("Eliminar producto fuera", page.clicks)

    async def test_empty_cart_still_full_after_the_rounds_needs_a_person(self):
        page = CartDom([_cart(["Yerba", "Leche"]), _cart(["Yerba"], count=1)], stick=True)
        self.assertEqual(
            await empty_cart(page),
            {"needs_human": True, "reason": "cart_not_empty"},
        )
        self.assertEqual(page.clicks.count("Eliminar producto"), 4)
        self.assertNotIn("Vaciar Carro", page.clicks)
        self.assertNotIn("Guardar Carro", page.clicks)

    async def test_empty_cart_clears_overlays_before_deleting(self):
        import coto_shop

        page = CartDom([_cart(["Yerba"], count=1), _load("cart_empty.json")])
        page.get_by_role = lambda role, name=None: _Locator([])
        calls = []

        async def clear(target, order):
            calls.append(len(page.clicks))
            page.clicks.append("popup")
            return {"cleared": ["address_popup"]}

        original = coto_shop.clear_overlays
        coto_shop.clear_overlays = clear
        try:
            self.assertEqual(await empty_cart(page), {"ok": True})
        finally:
            coto_shop.clear_overlays = original
        self.assertEqual(calls, [0])
        self.assertEqual(page.clicks[0], "popup")
        self.assertIn("Eliminar producto", page.clicks)

    async def test_empty_cart_waits_for_lines_drawn_late(self):
        class LateCart(CartDom):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.hidden_looks = 2
                for delete in self.deletes:
                    delete.visible = False

            def locator(self, selector):
                if selector == "shopping-cart-main" and self.hidden_looks is not None:
                    if self.hidden_looks == 0:
                        for delete in self.deletes:
                            delete.visible = True
                        self.hidden_looks = None
                    else:
                        self.hidden_looks -= 1
                return super().locator(selector)

        page = LateCart([_cart(["Yerba", "Leche"]), _load("cart_empty.json")])
        self.assertEqual(await empty_cart(page), {"ok": True})
        self.assertEqual(page.clicks.count("Si, eliminar"), 2)
        self.assertNotIn("Vaciar Carro", page.clicks)
        self.assertGreaterEqual(len(page.waits), 2)

    async def test_empty_cart_never_clicks_vaciar_carro(self):
        page = CartDom([_cart(["Yerba", "Leche"]), _load("cart_empty.json")])
        await empty_cart(page)
        self.assertNotIn("Vaciar Carro", page.clicks)
        self.assertNotIn("Guardar Carro", page.clicks)

class _DeleteTimesOut(CartDom):
    def __init__(self, payloads):
        super().__init__(payloads)

        def boom(_node):
            raise Exception("Timeout 30000ms exceeded.")

        for delete in self.deletes:
            delete.on_click = boom


class _CartGotoTimesOut(CartDom):
    async def goto(self, url, **kwargs):
        self.gotos.append(url)
        raise Exception("Timeout 30000ms exceeded.")


class EmptyCartPageTimeoutTest(unittest.IsolatedAsyncioTestCase):
    # tote-hq/changuito-tasks#272
    async def test_empty_cart_delete_timeout_is_a_page_timeout_stop(self):
        page = _DeleteTimesOut([_cart(["Yerba", "Leche"])])
        out = await empty_cart(page)
        self.assertEqual(out, {"needs_human": True, "reason": "page_timeout"})
        self.assertEqual(page.clicks, ["Eliminar producto"])
        self.assertNotIn("Si, eliminar", page.clicks)

    async def test_empty_cart_goto_timeout_is_a_page_timeout_stop(self):
        page = _CartGotoTimesOut([_cart(["Yerba"])])
        out = await empty_cart(page)
        self.assertEqual(out, {"needs_human": True, "reason": "page_timeout"})
        self.assertEqual(page.clicks, [])


if __name__ == "__main__":
    unittest.main()
