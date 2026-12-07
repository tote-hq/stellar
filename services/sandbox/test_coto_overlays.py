"""Overlay catalog decisions on fake pages. No browser and no network."""

import asyncio
import json
import re
import unittest

from coto_overlays import address_popup_action, clear_overlays

_HOME = {"street": "Montevideo", "number": "1951"}
_PICKUP = {"fulfillment": "pickup", "street": "Montevideo", "number": "1951"}


class Node:
    def __init__(self, role, name="", text="", visible=True, sticky=False, children=None):
        self.role = role
        self.name = name
        self.text = text
        self.visible = visible
        self.sticky = sticky
        self.children = []
        self.parent = None
        self.page = None
        for child in children or []:
            self.add(child)

    def add(self, child):
        child.parent = self
        self.children.append(child)
        return self

    def bind(self, page):
        self.page = page
        for child in self.children:
            child.bind(page)

    def is_visible(self):
        node = self
        while node is not None:
            if not node.visible:
                return False
            node = node.parent
        return True

    def inner_text(self):
        parts = []
        if self.text:
            parts.append(self.text)
        if self.role == "button" and self.name:
            parts.append(self.name)
        for child in self.children:
            piece = child.inner_text()
            if piece:
                parts.append(piece)
        return " ".join(parts)

    def click(self):
        self.page.clicks.append(self.name)
        if len(self.page.clicks) > 8:
            raise RuntimeError("too many overlay clicks")
        node = self.parent
        while node is not None:
            if node.role in ("dialog", "div"):
                if not node.sticky:
                    node.visible = False
                return
            node = node.parent


def _button(name):
    return Node("button", name=name)


def _popup(text, *names, role="dialog", sticky=False):
    return Node(role, text=text, sticky=sticky, children=[_button(name) for name in names])


class Keyboard:
    def __init__(self, page):
        self.page = page

    async def press(self, key):
        self.page.presses.append(key)
        if key != "Escape":
            return
        for node in self.page.walk():
            if node.sticky or not node.is_visible():
                continue
            if _looks_like_address(node):
                node.visible = False


def _looks_like_address(node):
    names = []

    def walk(current):
        if current.role == "button" and current.name:
            names.append(current.name)
        for child in current.children:
            walk(child)

    walk(node)
    has_confirm = any(re.search(r"^confirmar$", name, re.I) for name in names)
    has_change = any(re.search(r"^cambiar$", name, re.I) for name in names)
    return has_confirm and has_change


class Locator:
    def __init__(self, page, roots, role=None, name=None, selector=None, descendants_only=False, pinned=None):
        self.page = page
        self.roots = roots
        self.role = role
        self.name = name
        self.selector = selector
        self.descendants_only = descendants_only
        self.pinned = pinned

    def _name_ok(self, value):
        if self.name is None:
            return True
        if hasattr(self.name, "search"):
            return bool(self.name.search(value or ""))
        return self.name == value

    def _match(self, node):
        if self.selector == "body *":
            return True
        if self.selector == "div":
            return node.role == "div"
        if self.selector == "body":
            return node.role == "body"
        if self.role is not None and node.role != self.role:
            return False
        return self._name_ok(node.name)

    def _nodes(self):
        if self.pinned is not None and self.role is None and self.selector is None:
            return [self.pinned]
        found = []

        def walk(node, include_self):
            if include_self and self._match(node):
                found.append(node)
            for child in node.children:
                walk(child, True)

        bases = [self.pinned] if self.pinned is not None else self.roots
        for root in bases:
            if self.descendants_only or self.pinned is not None:
                for child in root.children:
                    walk(child, True)
            else:
                walk(root, True)
        return found

    def get_by_role(self, role, name=None):
        bases = [self.pinned] if self.pinned is not None else self._nodes()
        return Locator(self.page, bases, role=role, name=name, descendants_only=True)

    def nth(self, index):
        return Locator(self.page, [], pinned=self._nodes()[index])

    async def count(self):
        return len(self._nodes())

    async def is_visible(self):
        nodes = self._nodes()
        if not nodes:
            return False
        return nodes[0].is_visible()

    async def click(self):
        self.pinned.click()

    async def inner_text(self):
        return self.pinned.inner_text()


class FakePage:
    def __init__(self, children):
        self.children = list(children)
        self.clicks = []
        self.presses = []
        self.keyboard = Keyboard(self)
        for child in self.children:
            child.parent = None
            child.bind(self)

    def walk(self):
        def rec(node):
            yield node
            for child in node.children:
                yield from rec(child)

        for child in self.children:
            yield from rec(child)

    def get_by_role(self, role, name=None):
        return Locator(self, self.children, role=role, name=name)

    def locator(self, selector):
        return Locator(self, self.children, selector=selector)


def _run(page, order):
    return asyncio.run(clear_overlays(page, order))


class CotoOverlaysTest(unittest.TestCase):
    def test_pickup_closes_even_when_the_address_matches(self):
        self.assertEqual(
            address_popup_action("Montevideo 1951 Confirmar Cambiar", {"fulfillment": "pickup"}),
            "close",
        )

    def test_home_confirms_a_matching_address_ignoring_case_accents_and_space(self):
        self.assertEqual(
            address_popup_action("Montevideo 1951 Confirmar Cambiar", _HOME),
            "confirm",
        )
        self.assertEqual(address_popup_action("MONTEVIDÉO   1951", _HOME), "confirm")

    def test_home_changes_a_different_street_or_a_missing_number(self):
        self.assertEqual(
            address_popup_action("Defensa 1200 Confirmar Cambiar", _HOME),
            "change",
        )
        self.assertEqual(
            address_popup_action("Montevideo 1951 Confirmar Cambiar", {"street": "Montevideo"}),
            "change",
        )

    def test_pickup_clicks_close_and_never_confirm(self):
        page = FakePage([_popup("Montevideo 1951", "Confirmar", "Cambiar", "Cerrar", role="div")])
        result = _run(page, _PICKUP)
        self.assertEqual(result, {"cleared": ["address_popup"]})
        self.assertEqual(page.clicks, ["Cerrar"])
        self.assertNotIn("Confirmar", page.clicks)
        self.assertEqual(page.presses, [])
        self.assertNotIn("Montevideo", json.dumps(result))

    def test_pickup_without_a_close_button_presses_escape(self):
        page = FakePage([_popup("Montevideo 1951", "Confirmar", "Cambiar", role="div")])
        result = _run(page, _PICKUP)
        self.assertEqual(result, {"cleared": ["address_popup"]})
        self.assertEqual(page.presses, ["Escape"])
        self.assertNotIn("Confirmar", page.clicks)
        self.assertNotIn("Montevideo", json.dumps(result))

    def test_home_match_clicks_confirm(self):
        page = FakePage([_popup("Montevideo 1951", "Confirmar", "Cambiar")])
        result = _run(page, _HOME)
        self.assertEqual(result, {"cleared": ["address_popup"]})
        self.assertEqual(page.clicks, ["Confirmar"])
        self.assertNotIn("Montevideo", json.dumps(result))

    def test_home_with_a_different_address_clicks_change(self):
        page = FakePage([_popup("Defensa 1200", "Confirmar", "Cambiar")])
        result = _run(page, _HOME)
        self.assertEqual(result, {"cleared": ["address_popup"]})
        self.assertEqual(page.clicks, ["Cambiar"])
        self.assertNotIn("Confirmar", page.clicks)

    def test_address_popup_that_stays_visible_needs_a_person_after_two_tries(self):
        page = FakePage([
            _popup("Montevideo 1951", "Confirmar", "Cambiar", "Cerrar", sticky=True),
        ])
        result = _run(page, _PICKUP)
        self.assertEqual(result, {"needs_human": True, "reason": "address_popup"})
        self.assertEqual(page.clicks, ["Cerrar", "Cerrar"])
        self.assertNotIn("Confirmar", page.clicks)
        self.assertNotIn("Montevideo", json.dumps(result))

    def test_cookie_banner_clicks_reject_and_never_accept_all(self):
        page = FakePage([
            Node("div", children=[_button("Rechazar"), _button("Aceptar todas")]),
        ])
        result = _run(page, _HOME)
        self.assertEqual(result, {"cleared": ["cookie_banner"]})
        self.assertEqual(page.clicks, ["Rechazar"])
        self.assertNotIn("Aceptar todas", page.clicks)

    def test_cookie_banner_with_only_accept_clicks_close(self):
        page = FakePage([
            Node("div", children=[_button("Aceptar"), _button("Cerrar")]),
        ])
        result = _run(page, _HOME)
        self.assertEqual(result, {"cleared": ["cookie_banner"]})
        self.assertEqual(page.clicks, ["Cerrar"])
        self.assertNotIn("Aceptar", page.clicks)

    def test_promo_dialog_without_inputs_is_closed(self):
        page = FakePage([_popup("", "Cerrar")])
        result = _run(page, _HOME)
        self.assertEqual(result, {"cleared": ["promo_modal"]})
        self.assertEqual(page.clicks, ["Cerrar"])

    def test_dialog_with_a_textbox_or_a_radio_is_left_alone(self):
        textbox = FakePage([
            Node("dialog", children=[_button("Cerrar"), Node("textbox", name="email")]),
        ])
        radio = FakePage([
            Node("dialog", children=[_button("Cerrar"), Node("radio", name="envio")]),
        ])
        self.assertEqual(_run(textbox, _HOME), {"cleared": []})
        self.assertEqual(textbox.clicks, [])
        self.assertEqual(_run(radio, _HOME), {"cleared": []})
        self.assertEqual(radio.clicks, [])

    def test_nothing_known_returns_an_empty_cleared_list(self):
        page = FakePage([])
        self.assertEqual(_run(page, _HOME), {"cleared": []})
        self.assertEqual(page.clicks, [])

    def test_popup_and_cookie_are_cleared_in_order(self):
        page = FakePage([
            _popup("Montevideo 1951", "Confirmar", "Cambiar", "Cerrar"),
            Node("div", children=[_button("Rechazar"), _button("Aceptar todas")]),
        ])
        result = _run(page, _PICKUP)
        self.assertEqual(result, {"cleared": ["address_popup", "cookie_banner"]})
        self.assertEqual(page.clicks, ["Cerrar", "Rechazar"])
        self.assertNotIn("Confirmar", page.clicks)
        self.assertNotIn("Aceptar todas", page.clicks)
        self.assertNotIn("Montevideo", json.dumps(result))

    def test_at_most_three_passes_when_a_promo_keeps_returning(self):
        page = FakePage([_popup("", "×", sticky=True)])
        result = _run(page, _HOME)
        self.assertEqual(result, {"cleared": ["promo_modal", "promo_modal", "promo_modal"]})
        self.assertEqual(page.clicks, ["×", "×", "×"])
        self.assertNotIn("needs_human", result)
