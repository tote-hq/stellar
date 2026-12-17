"""Checkout steps up to the card code, on a fake page. No browser and no network."""

import asyncio
import unittest

from coto_caja import advance_to_cvv, caja_slot_ready

_CAJA = "https://www.coto.com.ar/caja/"
_PICKUP = "FORMA DE ENTREGA\nRetiro programado\n"
_HOME = "FORMA DE ENTREGA\nEnvío programado\n"
_HAPPY = [
    ("goto", _CAJA),
    ("wait", "app-cuantica-checkout-main"),
    ("text", "delivery-way"),
    ("value", "#datepicker"),
    ("index", "#datepickerRangoHorario"),
    ("scroll", "delivery-way"),
    ("click", "Siguiente"),
    ("wait", "input[name=forp]"),
    ("count", "input[name=forp]:checked"),
    ("scroll", "app-cuantica-checkout-main"),
    ("click", "Siguiente"),
    ("plan", "read"),
    ("scroll", "app-cuantica-checkout-main"),
    ("click", "Siguiente"),
    ("wait", "#securityCodeField"),
]


def _card(selector):
    return "selected-card" in selector or "app-credit-card" in selector


class Loc:
    """A stand-in for one Playwright locator. Records what the step asked for."""

    def __init__(self, page, selector):
        self.page = page
        self.selector = selector

    @property
    def first(self):
        return self

    def _visible(self):
        page = self.page
        selector = self.selector
        if selector == "app-cuantica-checkout-main":
            return page.main_visible
        if selector == "input[name=forp]":
            return page.step == "pago" and page.forp_count > 0 and page.forp_visible
        if selector == "app-payment-plan-info select":
            return page.step == "cuotas" and page.cuotas_visible
        if selector == "#securityCodeField":
            return page.step == "cvv" and page.cvv_visible
        if selector == "Siguiente":
            return page.step != "done"
        return False

    def _count(self):
        page = self.page
        if self.selector == "input[name=forp]":
            if page.step != "pago":
                return 0
            return page.forp_count
        if self.selector == "input[name=forp]:checked":
            if page.step != "pago" or not page.forp_checked:
                return 0
            return page.forp_count
        if self.selector == "#datepicker" and page.picker_count is not None:
            return page.picker_count
        return 1 if self._visible() else 0

    async def wait_for(self, state="visible", timeout=None):
        self.page.events.append(("wait", self.selector))
        if state == "visible" and self._visible():
            if self.selector == "#securityCodeField":
                self.page.saw_cvv = True
            return None
        raise TimeoutError(self.selector)

    async def count(self):
        self.page.events.append(("count", self.selector))
        return self._count()

    async def inner_text(self):
        if _card(self.selector):
            self.page.forbid("inner_text", self.selector)
        self.page.events.append(("text", self.selector))
        if self.selector == "delivery-way":
            return self.page.step_text
        self.page.forbid("inner_text", self.selector)
        return ""

    async def text_content(self):
        if _card(self.selector):
            self.page.forbid("inner_text", self.selector)
        self.page.forbid("text_content", self.selector)
        return ""

    async def input_value(self):
        self.page.events.append(("value", self.selector))
        if self.selector == "#datepicker":
            if self.page.late_dates:
                return self.page.late_dates.pop(0)
            return self.page.date
        if self.selector == "#securityCodeField":
            self.page.forbid("fill", self.selector)
        self.page.forbid("input_value", self.selector)
        return ""

    async def evaluate(self, expression):
        self.page.events.append(("index", self.selector))
        if expression != "el => el.selectedIndex":
            self.page.forbid("evaluate", self.selector)
        if _card(self.selector) or self.selector == "#securityCodeField":
            self.page.forbid("evaluate", self.selector)
        if self.selector == "#datepickerRangoHorario":
            return self.page.slot_index
        if self.selector == "app-payment-plan-info select":
            return self.page.cuotas_index
        self.page.forbid("evaluate", self.selector)
        return None

    def nth(self, _index):
        return self

    def locator(self, selector):
        return _Controls(self.page, self.selector, selector)

    async def click(self):
        label = self.selector
        if self.selector == "input[name=forp]":
            label = "forp"
        self.page.clicks.append(label)
        self.page.events.append(("click", label))
        if label == "Confirmar Pago":
            return None
        if self.page.stuck_click == (label, self.page.step):
            raise Exception("Timeout 30000ms exceeded.")
        if self.selector == "Siguiente":
            self.page.advance()
            return None
        if self.selector == "input[name=forp]":
            self.page.forp_checked = True
        return None

    async def select_option(self, value=None, *, index=None, **kwargs):
        if self.selector != "app-payment-plan-info select":
            self.page.edits.append((self.selector, index))
            return None
        self.page.selects.append(index)
        if not self.page.select_ignored:
            self.page.cuotas_index = index
        self.page.events.append(("select", self.selector, index))
        return None

    async def fill(self, value, **kwargs):
        if self.selector == "#securityCodeField":
            self.page.forbid("fill", self.selector)
        self.page.edits.append(("fill", self.selector))

    async def type(self, text, **kwargs):
        if self.selector == "#securityCodeField":
            self.page.forbid("type", self.selector)
        self.page.edits.append(("type", self.selector))

    async def press(self, key, **kwargs):
        if self.selector == "#securityCodeField":
            self.page.forbid("press", self.selector)
        self.page.edits.append(("press", self.selector))


class _Controls:
    def __init__(self, page, scope, css=None):
        self.page = page
        self.scope = scope
        self.css = css

    def filter(self, has_text=None, **kwargs):
        return _Next(self.page, self.scope, self.css, has_text)

    async def all_inner_texts(self):
        if _card(self.scope):
            self.page.forbid("inner_text", self.scope)
        self.page.events.append(("controls", self.scope))
        return list(self.page.controls.get(self.scope, []))


class _Next:
    """The step controls a scope holds, filtered by text. `.last` is the last match in DOM order."""

    def __init__(self, page, scope, css, pattern):
        self.page = page
        self.scope = scope
        self.css = css
        self.pattern = pattern

    @property
    def last(self):
        return self

    def _matches(self):
        tags = {part.strip() for part in str(self.css or "").split(",")}
        found = []
        for where, tag, label, step in self.page.step_controls():
            if self.scope == "delivery-way" and where != "delivery-way":
                continue
            if self.scope not in ("delivery-way", "app-cuantica-checkout-main"):
                continue
            if f"{tag}:visible" not in tags:
                continue
            if self.pattern is None or not self.pattern.search(label):
                continue
            found.append((label, step))
        return found

    async def count(self):
        self.page.events.append(("next_count", self.scope))
        if self.page.next_count_raises:
            raise Exception("count failed")
        return len(self._matches())

    async def scroll_into_view_if_needed(self, **kwargs):
        self.page.events.append(("scroll", self.scope))
        if self.page.scroll_raises:
            raise Exception("Element is not attached to the DOM")

    async def click(self, **kwargs):
        matches = self._matches()
        if not matches:
            raise Exception("Timeout 30000ms exceeded.")
        label, step = matches[-1]
        self.page.clicks.append(label)
        self.page.events.append(("click", label))
        if label != "Siguiente":
            return None
        if self.page.stuck_click == (label, self.page.step):
            raise Exception("Timeout 30000ms exceeded.")
        if step == self.page.step:
            self.page.advance()
        return None


class Page:
    """Checkout shell. Each Siguiente moves entrega → pago → cuotas → cvv."""

    def __init__(
        self,
        *,
        step_text=_PICKUP,
        date="07/12/2026",
        slot_index=0,
        forp_count=1,
        forp_checked=True,
        forp_visible=True,
        cuotas_index=0,
        cuotas_visible=True,
        cvv_visible=True,
        main_visible=True,
    ):
        self.step_text = step_text
        self.date = date
        self.slot_index = slot_index
        self.forp_count = forp_count
        self.forp_checked = forp_checked
        self.forp_visible = forp_visible
        self.cuotas_index = cuotas_index
        self.cuotas_visible = cuotas_visible
        self.cvv_visible = cvv_visible
        self.main_visible = main_visible
        self.step = "entrega"
        self.events = []
        self.clicks = []
        self.selects = []
        self.edits = []
        self.forbidden = []
        self.roles = []
        self.saw_cvv = False
        self.late_dates = []
        self.picker_count = None
        self.stuck_click = None
        self.controls = {}
        # The entrega control was seen as a <button>. The later steps are unverified.
        self.entrega_tag = "button"
        self.next_tag = "button"
        self.stale_entrega = False
        self.summary_in_main = False
        self.scroll_raises = False
        self.next_count_raises = False
        self.select_ignored = False
        self.plan_at = 0
        self.plans = ["1 pagos de 2474 (CFT: 0 - TEA: 0 - Total: $ 2.474,00)", "3 pagos de 900", "6 pagos de 500"]
        self.summary = "Resumen de compra Subtotal $ 2.474,00 Total $ 2.474,00"

    async def evaluate(self, script):
        self.events.append(("plan", "read"))
        shown = self.step == "cuotas" and self.cuotas_visible
        chosen = [{"text": self.plans[self.cuotas_index], "at": self.plan_at}] if shown else []
        return {"roots": 1, "selects": 1, "shown": shown, "chosen": chosen, "summary": self.summary}

    def step_controls(self):
        """(where, tag, label, step) in DOM order. delivery-way sits inside the checkout main."""
        out = []
        if self.step == "entrega" or (self.stale_entrega and self.step != "done"):
            out.append(("delivery-way", self.entrega_tag, "Siguiente", "entrega"))
        if self.step in ("pago", "cuotas"):
            out.append(("main", self.next_tag, "Siguiente", self.step))
        if self.summary_in_main:
            out.append(("main", "button", "Aplicar", None))
            out.append(("main", "button", "Confirmar Pago", None))
        return out

    def forbid(self, action, target):
        self.forbidden.append((action, target))
        raise AssertionError(f"{action} {target}")

    def advance(self):
        order = ("entrega", "pago", "cuotas", "cvv", "done")
        index = order.index(self.step)
        self.step = order[index + 1]

    async def goto(self, url, wait_until=None):
        self.events.append(("goto", url))

    def locator(self, selector):
        return Loc(self, selector)

    def get_by_role(self, role, *, name=None, exact=None, **kwargs):
        self.roles.append((role, name, exact))
        if role == "button" and name == "Confirmar Pago":
            return Loc(self, "Confirmar Pago")
        if role == "button" and hasattr(name, "search") and name.search("Confirmar Pago"):
            return Loc(self, "Confirmar Pago")
        return Loc(self, f"role:{role}")

    async def fill(self, selector, value, **kwargs):
        await self.locator(selector).fill(value)

    async def type(self, selector, text, **kwargs):
        await self.locator(selector).type(text)

    async def press(self, selector, key, **kwargs):
        await self.locator(selector).press(key)


def _run(page, fulfillment="pickup"):
    return asyncio.run(advance_to_cvv(page, fulfillment))


class CotoCajaTest(unittest.TestCase):
    def test_pickup_reaches_the_card_code_without_confirming(self):
        page = Page()
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual(page.events, _HAPPY)
        self.assertEqual(page.clicks, ["Siguiente", "Siguiente", "Siguiente"])
        self.assertNotIn("Confirmar Pago", page.clicks)
        self.assertNotIn("forp", page.clicks)
        self.assertEqual(page.selects, [])
        self.assertEqual(page.edits, [])
        self.assertEqual(page.forbidden, [])
        self.assertTrue(page.saw_cvv)
        self.assertEqual(page.date, "07/12/2026")
        self.assertEqual(page.slot_index, 0)
        self.assertEqual(page.cuotas_index, 0)

    def test_home_reaches_the_card_code(self):
        page = Page(step_text=_HOME)
        out = _run(page, "home")
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual(page.events, _HAPPY)
        self.assertNotIn("Confirmar Pago", page.clicks)

    def test_envio_with_pickup_is_a_mode_mismatch(self):
        page = Page(step_text=_HOME)
        out = _run(page, "pickup")
        self.assertEqual(out, {"needs_human": True, "reason": "caja_mode_mismatch"})
        self.assertEqual(page.clicks, [])

    def test_empty_date_is_a_missing_slot(self):
        for date in ("", "   "):
            with self.subTest(date=date):
                page = Page(date=date)
                out = _run(page)
                self.assertEqual(out, {"needs_human": True, "reason": "caja_slot_missing"})
                self.assertEqual(page.clicks, [])

    def test_missing_slot_option_is_a_missing_slot(self):
        page = Page(slot_index=-1)
        out = _run(page)
        self.assertEqual(out, {"needs_human": True, "reason": "caja_slot_missing"})
        self.assertEqual(page.clicks, [])

    def test_slot_filled_after_two_reads_is_waited_for(self):
        page = Page()
        page.late_dates = ["", ""]
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual([e for e in page.events if e == ("value", "#datepicker")], [("value", "#datepicker")] * 3)
        self.assertNotIn("Confirmar Pago", page.clicks)

    def test_caja_slot_ready_is_false_without_the_datepicker(self):
        page = Page()
        page.picker_count = 0
        self.assertFalse(asyncio.run(caja_slot_ready(page)))
        self.assertNotIn(("value", "#datepicker"), page.events)
        self.assertNotIn(("index", "#datepickerRangoHorario"), page.events)

    def test_caja_slot_ready_is_true_with_date_and_slot(self):
        page = Page()
        page.picker_count = 1
        self.assertTrue(asyncio.run(caja_slot_ready(page)))
        page = Page(slot_index=-1)
        page.picker_count = 1
        self.assertFalse(asyncio.run(caja_slot_ready(page)))

    def test_poll_checkout_waits_until_the_slot_is_ready(self):
        from coto_live import LiveCotoDriver

        page = Page(date="")
        page.picker_count = 1
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        self.assertEqual(asyncio.run(driver.poll("checkout")), {"waiting": True})
        page.date = "10/12/2026"
        self.assertEqual(asyncio.run(driver.poll("checkout")), {"cleared": True})
        self.assertNotIn(("goto", _CAJA), page.events)

    def test_no_saved_card_is_card_missing(self):
        page = Page(forp_count=0)
        out = _run(page)
        self.assertEqual(out, {"needs_human": True, "reason": "caja_card_missing"})
        self.assertEqual(page.clicks, ["Siguiente"])
        self.assertNotIn("forp", page.clicks)

    def test_unchecked_card_is_clicked(self):
        page = Page(forp_checked=False)
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual(page.clicks, ["Siguiente", "forp", "Siguiente", "Siguiente"])
        self.assertNotIn("Confirmar Pago", page.clicks)
        self.assertTrue(page.forp_checked)

    def test_cuotas_not_at_one_payment_is_reset(self):
        page = Page(cuotas_index=2)
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual(page.selects, [0])
        self.assertEqual(page.cuotas_index, 0)
        self.assertNotIn("Confirmar Pago", page.clicks)

    def test_a_step_that_never_appears_times_out(self):
        cases = {
            "entrega": {"main_visible": False},
            "pago": {"forp_count": 1, "forp_visible": False},
            "cuotas": {"cuotas_visible": False},
            "cvv": {"cvv_visible": False},
        }
        for step, cfg in cases.items():
            with self.subTest(step=step):
                page = Page(**cfg)
                out = _run(page)
                self.assertEqual(
                    out,
                    {"needs_human": True, "reason": "caja_step_timeout", "step": step},
                )
                self.assertNotIn("Confirmar Pago", page.clicks)
                self.assertFalse(page.saw_cvv)

    def test_a_click_that_never_lands_stops_on_its_step(self):
        cases = {
            ("Siguiente", "entrega"): ({}, "entrega"),
            ("forp", "pago"): ({"forp_checked": False}, "pago"),
            ("Siguiente", "pago"): ({}, "pago"),
            ("Siguiente", "cuotas"): ({}, "cuotas"),
        }
        for stuck, (cfg, step) in cases.items():
            with self.subTest(stuck=stuck):
                page = Page(**cfg)
                page.stuck_click = stuck
                out = _run(page)
                self.assertEqual(
                    out,
                    {"needs_human": True, "reason": "caja_step_timeout", "step": step},
                )
                self.assertNotIn("Confirmar Pago", page.clicks)
                self.assertFalse(page.saw_cvv)

    def test_resume_at_cvv_does_not_reload(self):
        page = Page()
        page.step = "cvv"
        out = asyncio.run(advance_to_cvv(page, "pickup", resume=True))
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertFalse([e for e in page.events if e[0] == "goto"])
        self.assertEqual(page.clicks, [])

    def test_resume_off_the_checkout_walks_from_the_start(self):
        page = Page()
        page.step = "away"
        goto = page.goto

        async def back(url, wait_until=None):
            await goto(url)
            page.step = "entrega"

        page.goto = back
        out = asyncio.run(advance_to_cvv(page, "pickup", resume=True))
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertTrue([e for e in page.events if e[0] == "goto"])

    def test_entrega_timeout_logs_control_names_not_the_card(self):
        import io
        from contextlib import redirect_stdout

        page = Page()
        page.stuck_click = ("Siguiente", "entrega")
        page.controls = {
            "delivery-way": ["Ver productos incluidos en este envío"],
            "purchase-summary": ["  Aplicar ", "Confirmar Pago"],
        }
        buf = io.StringIO()
        with redirect_stdout(buf):
            out = _run(page)
        self.assertEqual(out, {"needs_human": True, "reason": "caja_step_timeout", "step": "entrega"})
        line = buf.getvalue()
        self.assertIn("caja controls=", line)
        self.assertIn("'Aplicar'", line)
        self.assertIn("'Ver productos incluidos en est'", line)
        self.assertEqual(page.forbidden, [])
        self.assertNotIn("Confirmar Pago", page.clicks)

    def test_card_block_is_not_read_and_code_is_not_typed(self):
        page = Page()
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual(page.forbidden, [])
        self.assertFalse(any(_card(selector) for _action, selector in page.events))
        self.assertNotIn("Confirmar Pago", page.clicks)

    def test_entrega_button_is_clicked_in_delivery_way(self):
        page = Page()
        page.entrega_tag = "button"
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        first = page.events.index(("click", "Siguiente"))
        self.assertEqual(page.events[first - 1], ("scroll", "delivery-way"))
        self.assertEqual(page.clicks, ["Siguiente", "Siguiente", "Siguiente"])

    def test_entrega_link_still_works(self):
        page = Page()
        page.entrega_tag = "a"
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})

    def test_later_steps_accept_a_button_or_a_link(self):
        for tag in ("button", "a"):
            with self.subTest(tag=tag):
                page = Page()
                page.next_tag = tag
                out = _run(page)
                self.assertEqual(out, {"ok": True, "at": "cvv"})
                self.assertEqual(page.clicks, ["Siguiente", "Siguiente", "Siguiente"])

    def test_next_control_is_scrolled_into_view_first(self):
        page = Page()
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        for i, event in enumerate(page.events):
            if event == ("click", "Siguiente"):
                self.assertEqual(page.events[i - 1][0], "scroll")

        page = Page()
        page.scroll_raises = True
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual(page.clicks, ["Siguiente", "Siguiente", "Siguiente"])

    def test_next_control_never_matches_confirmar_pago(self):
        from coto_caja import _NEXT

        for text in ("Siguiente", " Siguiente \n"):
            self.assertIsNotNone(_NEXT.search(text), text)
        for text in ("Confirmar Pago", "Siguiente paso", "Aplicar", ""):
            self.assertIsNone(_NEXT.search(text), text)
        # The summary sits after the step controls in the checkout main, so a
        # loose match would make `.last` the pay button.
        page = Page()
        page.summary_in_main = True
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertNotIn("Confirmar Pago", page.clicks)
        self.assertNotIn("Aplicar", page.clicks)

    def test_a_finished_step_button_left_visible_is_not_clicked(self):
        page = Page()
        page.stale_entrega = True
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertEqual(page.clicks, ["Siguiente", "Siguiente", "Siguiente"])

    def test_link_role_is_not_used(self):
        page = Page()
        out = _run(page)
        self.assertEqual(out, {"ok": True, "at": "cvv"})
        self.assertFalse([r for r in page.roles if r[1] == "Siguiente"])

    def test_pago_timeout_logs_the_next_count_only(self):
        import io
        from contextlib import redirect_stdout

        page = Page()
        page.stuck_click = ("Siguiente", "pago")
        buf = io.StringIO()
        with redirect_stdout(buf):
            out = _run(page)
        self.assertEqual(out, {"needs_human": True, "reason": "caja_step_timeout", "step": "pago"})
        self.assertEqual(buf.getvalue().strip(), "caja step=pago next=1 why=next_stuck")
        self.assertEqual(page.forbidden, [])

        page = Page()
        page.stuck_click = ("Siguiente", "cuotas")
        page.next_count_raises = True
        buf = io.StringIO()
        with redirect_stdout(buf):
            out = _run(page)
        self.assertEqual(out, {"needs_human": True, "reason": "caja_step_timeout", "step": "cuotas"})
        self.assertEqual(buf.getvalue().strip(), "caja step=cuotas next=? why=next_stuck")

    # tote-hq/changuito-tasks#285
    def _stopped(self, page):
        import io
        from contextlib import redirect_stdout

        buf = io.StringIO()
        with redirect_stdout(buf):
            out = _run(page)
        self.assertEqual(out, {"needs_human": True, "reason": "caja_step_timeout", "step": "cuotas"})
        self.assertNotIn("Confirmar Pago", page.clicks)
        self.assertEqual(page.forbidden, [])
        return buf.getvalue().strip()

    def test_oc_05_each_installments_stop_names_its_cause(self):
        page = Page(cuotas_visible=False)
        self.assertIn("why=plan_empty roots=1 selects=1 shown=False", self._stopped(page))
        page = Page(cuotas_index=1)
        page.select_ignored = True
        self.assertTrue(self._stopped(page).endswith("why=not_one_payment"))
        page = Page(cuotas_index=1)
        page.plan_at = -1
        self.assertTrue(self._stopped(page).endswith("why=not_one_payment"))
        self.assertEqual(page.selects, [])
        page = Page()
        page.plans[0] = "1 pagos de 3000 (CFT: 20 - TEA: 20 - Total: $ 3.000,00)"
        self.assertTrue(self._stopped(page).endswith("why=total_differs"))

    def test_oc_05_a_home_order_total_holds_the_shipping(self):
        page = Page(step_text=_HOME)
        page.summary = "Subtotal $ 2.474,00 Envío $ 3.990,00 Total $ 6.464,00"
        self.assertEqual(_run(page, "home"), {"ok": True, "at": "cvv"})

    def test_oc_05_a_plan_drawn_as_text_goes_on(self):
        page = Page()
        page.plan_at = -1
        self.assertEqual(_run(page), {"ok": True, "at": "cvv"})

    def test_oc_04_resume_goes_on_from_the_step_on_screen(self):
        for step, presses in (("entrega", 3), ("pago", 2), ("cuotas", 1)):
            with self.subTest(step=step):
                page = Page()
                page.step = step
                out = asyncio.run(advance_to_cvv(page, "pickup", resume=True))
                self.assertEqual(out, {"ok": True, "at": "cvv"})
                self.assertFalse([e for e in page.events if e[0] == "goto"])
                self.assertEqual(page.clicks, ["Siguiente"] * presses)

    def test_oc_04_a_takeover_in_the_walk_resumes_without_a_reload(self):
        from coto_live import LiveCotoDriver

        page = Page()
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        driver._fulfillment = "pickup"

        async def go():
            hang = asyncio.Event()
            page.goto_real = page.goto

            async def goto(url, wait_until=None):
                await page.goto_real(url)
                await hang.wait()

            page.goto = goto
            task = asyncio.create_task(driver.checkout())
            await asyncio.sleep(0.01)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            page.goto = page.goto_real
            page.step = "cuotas"
            page.picker_count = 1

            async def no_code():
                return False

            driver._cvv_visible = no_code
            self.assertEqual(await driver.poll("checkout"), {"waiting": True})
            page.events.clear()
            return await driver.checkout()

        self.assertEqual(asyncio.run(go()), {"ok": True})
        self.assertFalse([e for e in page.events if e[0] == "goto"])

class _GotoTimesOut(Page):
    async def goto(self, url, wait_until=None):
        self.events.append(("goto", url))
        raise Exception("Timeout 30000ms exceeded.")


class CajaPageTimeoutTest(unittest.TestCase):
    # tote-hq/changuito-tasks#272
    def test_caja_goto_timeout_is_a_page_timeout_stop(self):
        page = _GotoTimesOut()
        out = _run(page)
        self.assertEqual(out, {"needs_human": True, "reason": "page_timeout"})
        self.assertEqual([e for e in page.events if e[0] != "goto"], [])


if __name__ == "__main__":
    unittest.main()
