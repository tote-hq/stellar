"""Read-only Coto API helper and parsers. No browser and no network."""

import json
import unittest
from pathlib import Path

from coto_api import (
    api_get,
    branch_id_of,
    parse_branches,
    parse_cart,
    parse_delivery_options,
    selected_option,
)

_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "coto"

# The three GETs api_get is allowed to pass to page.evaluate.
_ALLOWED = {
    "delivery_options": (
        "/rest/model/atg/actors/cProfileActor/getDireccionesEntrega"
        "?pushSite=CotoDigital"
    ),
    "pickup_branches": (
        "/rest/model/atg/actors/cCarritoActor/getSucursalesPickUp"
        "?pushSite=CotoDigital"
    ),
    "cart": (
        "/rest/model/atg/actors/cCarritoActor/getCarrito"
        "?grp=0&pushSite=CotoDigital"
    ),
}


def _load(name):
    return json.loads((_FIXTURES / name).read_text())


class FakePage:
    """evaluate records the script and the URL, then returns a fixture or fails."""

    def __init__(self, payload=None, *, status=200, error=None):
        self.payload = payload
        self.status = status
        self.error = error
        self.calls = []

    async def evaluate(self, script, url):
        self.calls.append((script, url))
        if self.error is not None:
            raise self.error
        if self.status != 200:
            # A script that ignores a failed response would hand the body back.
            if "res.ok" not in script:
                return {"status": self.status}
            return None
        return self.payload


class ApiGetTest(unittest.IsolatedAsyncioTestCase):
    async def test_api_get_returns_fixture_json(self):
        payload = _load("cart.json")
        page = FakePage(payload)
        self.assertEqual(await api_get(page, "cart"), payload)

    async def test_api_get_returns_none_on_error_and_on_500(self):
        raised = FakePage(error=RuntimeError("down"))
        self.assertIsNone(await api_get(raised, "cart"))

        failed = FakePage({"leaked": True}, status=500)
        self.assertIsNone(await api_get(failed, "pickup_branches"))

    async def test_api_get_rejects_an_unknown_name(self):
        page = FakePage({})
        with self.assertRaises(ValueError):
            await api_get(page, "checkout")
        self.assertEqual(page.calls, [])

    async def test_api_get_passes_one_allowed_url_and_a_read_script(self):
        for name, url in _ALLOWED.items():
            page = FakePage({"ok": True})
            await api_get(page, name)
            self.assertEqual(len(page.calls), 1)
            script, called = page.calls[0]
            self.assertEqual(called, url)
            self.assertIn(called, _ALLOWED.values())
            self.assertNotIn("POST", script)
            self.assertNotIn("method", script)
            self.assertIn("credentials: 'include'", script)


class ParseDeliveryOptionsTest(unittest.TestCase):
    def test_home_fixture_selects_home_and_not_pickup(self):
        parsed = parse_delivery_options(_load("delivery_options_home.json"))
        self.assertTrue(any(row["selected"] for row in parsed["home"]))
        self.assertTrue(
            not parsed["pickup"] or all(not row["selected"] for row in parsed["pickup"])
        )

    def test_pickup_fixture_selects_branch_56(self):
        parsed = parse_delivery_options(_load("delivery_options_pickup.json"))
        selected = [row for row in parsed["pickup"] if row["selected"]]
        self.assertEqual([row["branch_id"] for row in selected], ["56"])

    def test_bad_shape_returns_empty_lists(self):
        empty = {"home": [], "pickup": []}
        self.assertEqual(parse_delivery_options(None), empty)
        self.assertEqual(parse_delivery_options({}), empty)
        self.assertEqual(parse_delivery_options({"domicilios": "x"}), empty)

    def test_selected_option_on_the_pickup_fixture(self):
        kind, entry = selected_option(
            parse_delivery_options(_load("delivery_options_pickup.json"))
        )
        self.assertEqual(kind, "pickup")
        self.assertEqual(entry["branch_id"], "56")


class ParseBranchesTest(unittest.TestCase):
    def test_keeps_api_order_names_honduras_and_skips_a_missing_id(self):
        rows = parse_branches(_load("pickup_branches.json"))
        self.assertEqual(
            [row["name"] for row in rows],
            [
                "Sucursal NORTE (10)",
                "Sucursal HONDURAS (56)",
                "Sucursal SUR (88)",
            ],
        )
        self.assertEqual([row["branch_id"] for row in rows], ["10", "56", "88"])


class ParseCartTest(unittest.TestCase):
    def test_cart_fixture_has_count_3_and_three_lines(self):
        cart = parse_cart(_load("cart.json"))
        self.assertEqual(cart["count"], 3)
        self.assertEqual(len(cart["lines"]), 3)
        for line in cart["lines"]:
            self.assertEqual(
                set(line), {"product_id", "sku", "name", "qty", "total"}
            )

    def test_empty_cart_has_count_0_and_no_lines(self):
        cart = parse_cart(_load("cart_empty.json"))
        self.assertEqual(cart["count"], 0)
        self.assertEqual(cart["lines"], [])


class BranchIdTest(unittest.TestCase):
    def test_branch_id_of_reads_the_last_parenthetical_digits(self):
        self.assertEqual(branch_id_of("Sucursal HONDURAS (56)"), "56")
        self.assertIsNone(branch_id_of("x"))


if __name__ == "__main__":
    unittest.main()
