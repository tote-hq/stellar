"""CH-01…CH-08 and CH-11…CH-12. CH-09 is the existing test_coto_real suite. CH-10 is the web test."""

import asyncio
import unittest
from unittest.mock import patch

from coto_live import LiveCotoDriver, classify_challenge
from coto_real import NEEDS_SHOPPER_MS, public_job, run_coto_real


class Loc:
    def __init__(self, page, kind, pattern, names):
        self.page = page
        self.kind = kind
        self.pattern = pattern
        self.names = names
        self.first = self
        self._matched = []

    def _matches(self):
        if self.pattern is None:
            self._matched = list(self.names)
            return bool(self.names)
        self._matched = [name for name in self.names if self.pattern.search(name)]
        return bool(self._matched)

    async def count(self):
        return 1 if self._matches() else 0

    async def is_visible(self):
        return self._matches()

    async def fill(self, _value):
        self.page.fills.append(self.kind)

    async def click(self):
        label = self._matched[0] if self._matched else self.kind
        self.page.clicks.append((self.kind, label))


class Body:
    def __init__(self, text):
        self.text = text
        self.first = self

    async def inner_text(self):
        return self.text

    async def count(self):
        return 1

    async def is_visible(self):
        return True


class Hit:
    def __init__(self):
        self.first = self

    async def count(self):
        return 1

    async def is_visible(self):
        return True


class Frame:
    def __init__(self):
        self.url = "https://www.google.com/recaptcha/api2/bframe"

    def locator(self, _selector):
        return Hit()


class Page:
    def __init__(self, labels=(), radios=(), buttons=(), text="", frames=None, textboxes=()):
        self.labels = tuple(labels)
        self.radios = tuple(radios)
        self.buttons = tuple(buttons)
        self.textboxes = tuple(textboxes)
        self.text = text
        self.frames = list(frames or [])
        self.fills = []
        self.clicks = []
        self.url = "https://www.coto.com.ar/"

    def get_by_label(self, pattern):
        return Loc(self, "label", pattern, self.labels)

    def get_by_role(self, role, name=None):
        if role == "radio":
            names = self.radios
        elif role == "button":
            names = self.buttons
        elif role == "textbox":
            names = self.textboxes
        else:
            names = ()
        return Loc(self, role, name, names)

    def locator(self, _selector):
        return Body(self.text)

    async def goto(self, url, wait_until=None):
        self.url = url

    async def wait_for_timeout(self, _ms):
        return None


class LiveWrap:
    """Login and the steps before pay are stubs, except when the case is the login screen."""

    def __init__(self, page, live_login=False):
        self.page = page
        self.live = LiveCotoDriver(page, "ops-user", "x")
        self.live_login = live_login
        self.calls = []

    async def login(self):
        self.calls.append("login")
        if self.live_login:
            return await self.live.login()
        return {"ok": True}

    async def delivery(self, address):
        self.calls.append("delivery")
        self.address = address
        return {"ok": True}

    async def empty_cart(self):
        self.calls.append("empty_cart")
        return {"ok": True}

    async def shop(self, _items):
        self.calls.append("shop")
        return {"ok": True}

    async def checkout(self):
        self.calls.append("checkout")
        return {"ok": True}

    async def payment(self):
        self.calls.append("payment")
        return await self.live.payment()

    async def poll(self, where=None):
        return await self.live.poll(where)

    async def classify(self):
        return await self.live.classify()

    async def apply_answer(self, _field_ref, _value):
        return {"ok": True}


class Scripted:
    def __init__(self, steps):
        self.steps = steps
        self.calls = []

    async def _step(self, name):
        self.calls.append(name)
        return self.steps.get(name, {"ok": True})

    async def login(self):
        return await self._step("login")

    async def delivery(self, address):
        self.address = address
        return await self._step("delivery")

    async def empty_cart(self):
        return await self._step("empty_cart")

    async def shop(self, _items):
        return await self._step("shop")

    async def checkout(self):
        return await self._step("checkout")

    async def payment(self):
        return await self._step("payment")

    async def poll(self, _where=None):
        return {"waiting": True}

    async def apply_answer(self, _field_ref, _value):
        return {"ok": True}


def _job():
    return {
        "job_id": "job1",
        "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
        "delivery": {"postalCode": "1425", "street": "Calle", "city": "CABA"},
    }


def _pay_labels(page):
    return [label for kind, label in page.clicks if kind == "button"]


class OperatorChallengeTest(unittest.TestCase):
    def test_ch01_otp_after_login_is_for_the_operator(self):
        page = Page(labels=("Documento", "Contraseña", "Código"), buttons=("Ingresar",))
        driver = LiveWrap(page, live_login=True)
        clock = {"t": 0}
        seen = {}
        job = _job()

        async def sleep(_seconds):
            if "challenge" not in seen and isinstance(job.get("challenge"), dict):
                seen["challenge"] = dict(job["challenge"])
                seen["phase"] = job["phase"]
            clock["t"] = (job.get("challenge") or {}).get("expires_at", 0) + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(seen["phase"], "needs_human")
        self.assertEqual(seen["challenge"]["kind"], "otp")
        self.assertEqual(seen["challenge"]["audience"], "operator")
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_ch02_image_challenge_is_captcha(self):
        page = Page(radios=("Tarjeta Visa",), buttons=("Pagar",), frames=[Frame()])
        seen = {}
        _job_out, out, driver = self._until_stop(page, seen)
        self.assertEqual(seen["challenge"]["kind"], "captcha")
        self.assertNotIn("Pagar", _pay_labels(page))
        self.assertIn("payment", driver.calls)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def test_ch03_recaptcha_challenge_does_not_press_pay(self):
        page = Page(radios=("Tarjeta Visa",), buttons=("Pagar",))

        async def challenge(_page):
            return "challenge"

        with patch("checkout.complete_store_recaptcha", challenge):
            seen = {}
            _job_out, out, _driver = self._until_stop(page, seen)
        self.assertEqual(seen["challenge"]["kind"], "captcha")
        self.assertNotIn("Pagar", _pay_labels(page))
        self.assertNotEqual(out["result"].get("payment"), "placed")

    def test_ch04_bank_app_without_an_input_is_bank_push(self):
        page = Page(text="Aprobá la compra en la app del banco")
        seen = {}
        _job_out, _out, driver = self._until_stop(page, seen)
        self.assertEqual(seen["challenge"]["kind"], "bank_push")
        self.assertIn("payment", driver.calls)
        self.assertEqual(_pay_labels(page), [])

    def test_ch05_payment_form_without_a_card_is_card_and_has_no_screenshot(self):
        page = Page(labels=("Número de tarjeta",))
        seen = {}
        job, _out, _driver = self._until_stop(page, seen)
        self.assertEqual(seen["challenge"]["kind"], "card")
        self.assertIsNone(seen["challenge"]["screenshot_url"])
        self.assertNotIn("card", job)

    def test_ch06_unclassified_pay_page_stops_as_unknown(self):
        page = Page(text="Seguimos en la caja")
        seen = {}
        _job_out, out, _driver = self._until_stop(page, seen)
        self.assertEqual(seen["phase"], "needs_human")
        self.assertEqual(seen["challenge"]["kind"], "unknown")
        self.assertEqual(out["result"]["code"], "needs_human_timeout")
        self.assertNotEqual(out.get("phase"), "placed")

    def test_ch07_pickup_ask_is_a_shopper_question(self):
        driver = Scripted({"delivery": {"needs_shopper": {
            "label": "¿En qué sucursal retirás?",
            "field_ref": "pickup_branch",
            "options": [{"label": "Caballito", "value": "caballito"}],
        }}})
        clock = {"t": 0}
        seen = {}
        job = _job()

        async def sleep(_seconds):
            if "challenge" not in seen and isinstance(job.get("challenge"), dict):
                seen["challenge"] = dict(job["challenge"])
                seen["phase"] = job["phase"]
            clock["t"] += NEEDS_SHOPPER_MS + 1

        asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(seen["phase"], "needs_shopper")
        self.assertEqual(seen["challenge"]["kind"], "question")
        self.assertEqual(seen["challenge"]["audience"], "shopper")

    def test_ch08_public_job_keeps_the_challenge_and_drops_field_ref(self):
        shown = public_job({
            "job_id": "job1",
            "status": "running",
            "phase": "needs_human",
            "challenge": {
                "id": "ch-1",
                "kind": "otp",
                "audience": "operator",
                "expires_at": 123,
                "label": "Ingresá el código que te envió el banco.",
                "field_ref": "otp-field",
                "screenshot_url": None,
            },
        })
        challenge = shown["challenge"]
        self.assertEqual(challenge["id"], "ch-1")
        self.assertEqual(challenge["kind"], "otp")
        self.assertEqual(challenge["audience"], "operator")
        self.assertEqual(challenge["expires_at"], 123)
        self.assertEqual(challenge["label"], "Ingresá el código que te envió el banco.")
        self.assertNotIn("field_ref", challenge)
        self.assertNotIn("fieldRef", challenge)

    def test_ch11_security_code_is_card_not_otp(self):
        page = Page(labels=("Código de seguridad",))
        self.assertEqual(asyncio.run(classify_challenge(page)), "card")
        driver = LiveCotoDriver(page, "ops-user", "x")
        self.assertFalse(asyncio.run(driver._otp()))

    def test_ch12_otp_survives_sixty_one_seconds_without_a_viewer(self):
        page = Page(labels=("Documento", "Contraseña", "Código"), buttons=("Ingresar",))
        driver = LiveWrap(page, live_login=True)
        clock = {"t": 0}
        seen = {}
        job = _job()

        async def sleep(_seconds):
            if clock["t"] == 0:
                clock["t"] = 61_000
                return
            if "at_61" not in seen:
                seen["at_61"] = {
                    "phase": job["phase"],
                    "kind": job["challenge"]["kind"],
                    "expires": job["challenge"]["expires_at"],
                }
                clock["t"] = seen["at_61"]["expires"] + 1
                return
            clock["t"] += 1_000

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        self.assertEqual(seen["at_61"]["phase"], "needs_human")
        self.assertEqual(seen["at_61"]["kind"], "otp")
        self.assertGreater(seen["at_61"]["expires"], 61_000)
        self.assertNotIn("viewer_seen", job)
        self.assertEqual(out["result"]["code"], "needs_human_timeout")

    def _until_stop(self, page, seen):
        driver = LiveWrap(page)
        clock = {"t": 0}
        job = _job()

        async def sleep(_seconds):
            if "challenge" not in seen and isinstance(job.get("challenge"), dict):
                seen["challenge"] = dict(job["challenge"])
                seen["phase"] = job["phase"]
            clock["t"] = (job.get("challenge") or {}).get("expires_at", 0) + 1

        out = asyncio.run(run_coto_real(
            job, driver, now_ms=lambda: clock["t"], sleep=sleep, log=lambda _line: None,
            token="", origin="https://sandbox.example",
        ))
        return job, out, driver


if __name__ == "__main__":
    unittest.main()
