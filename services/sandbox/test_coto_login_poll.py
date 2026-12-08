"""A login challenge clears only when the session is in.

The form is filled and submitted at most once per job. A quiet login page,
with no OTP field and no image challenge, stays waiting while the session
is out or unknown.
"""

import asyncio
import unittest
from unittest.mock import patch

from coto_live import LiveCotoDriver

_HOME = "https://www.coto.com.ar/"
_INGRESAR = "https://www.coto.com.ar/ingresar"
_ADDRESS = "https://www.coto.com.ar/agregar-domicilio"
_CART = "https://www.coto.com.ar/carrito"


class _Session:
    """One fixed api_session answer, and how many times it was asked."""

    def __init__(self, state):
        self.state = state
        self.calls = 0

    async def __call__(self, _page):
        self.calls += 1
        return self.state


class _Hidden:
    def __init__(self):
        self.first = self

    async def count(self):
        return 0

    async def is_visible(self):
        return False


class _Body:
    def __init__(self, text):
        self.text = text

    async def inner_text(self):
        return self.text


class _QuietPage:
    """No OTP field and no image challenge. The generic tail would clear it."""

    def __init__(self):
        self.frames = []
        self.text = "Bienvenido"

    async def evaluate(self, _script, _url):
        return None

    def locator(self, _selector):
        return _Body(self.text)

    def get_by_label(self, _pattern):
        return _Hidden()

    def get_by_role(self, _role, name=None):
        return _Hidden()


class _LegacyPage:
    """One-argument evaluate: delivery keeps the older done signal."""

    def __init__(self, url):
        self.url = url

    async def evaluate(self, _script):
        return False


class _CartPage:
    def __init__(self, name):
        self.name = name

    async def evaluate(self, _script, _url):
        if not self.name:
            return {"output": {"totalCarro": 0, "productoItems": {}}}
        return {
            "output": {
                "totalCarro": 1,
                "productoItems": {
                    "1": {"cantidad": 1, "producto": {"nombre": self.name, "skuId": "1"}},
                },
            },
        }


class _Field:
    def __init__(self, page, kind, pattern):
        self.page = page
        self.kind = kind
        self.pattern = pattern
        self.first = self

    def _text(self):
        pattern = self.pattern
        return pattern.pattern if hasattr(pattern, "pattern") else ""

    def _matches(self):
        if self.kind == "label":
            text = self._text()
            return "Documento" in text or "Contraseña" in text or "Contrase" in text
        if self.kind == "button":
            return self.pattern is not None and self.pattern.search("Ingresar") is not None
        return False

    async def count(self):
        return 1 if self._matches() else 0

    async def is_visible(self):
        return self._matches()

    async def wait_for(self, state="visible", timeout=None):
        return None

    async def fill(self, value):
        self.page.fills.append(value)

    async def click(self):
        self.page.clicks.append("Ingresar")


class _FormPage:
    """The login form is on screen, and evaluate can take the API read."""

    def __init__(self):
        self.urls = []
        self.fills = []
        self.clicks = []
        self.timeouts = []

    async def goto(self, url, wait_until=None):
        self.urls.append(url)

    async def wait_for_timeout(self, ms):
        self.timeouts.append(ms)

    async def evaluate(self, _script, _url):
        return None

    def get_by_label(self, pattern):
        return _Field(self, "label", pattern)

    def get_by_role(self, role, name=None):
        return _Field(self, role, name)


def _poll_login(state):
    page = _QuietPage()
    session = _Session(state)
    driver = LiveCotoDriver(page, "ops-user", "ops-secret")
    with patch("coto_live.api_session", session):
        out = asyncio.run(driver.poll("login"))
    return out, session


class LoginPollTest(unittest.TestCase):
    def test_out_waits(self):
        out, session = _poll_login("out")
        self.assertEqual(out, {"waiting": True})
        self.assertEqual(session.calls, 1)

    def test_unknown_waits(self):
        out, session = _poll_login("unknown")
        self.assertEqual(out, {"waiting": True})
        self.assertEqual(session.calls, 1)

    def test_in_clears(self):
        out, session = _poll_login("in")
        self.assertEqual(out, {"cleared": True})
        self.assertEqual(session.calls, 1)

    def test_a_quiet_page_with_session_out_still_waits(self):
        # The same page, with no OTP and no challenge, used to fall through
        # to the generic tail and come back cleared.
        page = _QuietPage()
        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        self.assertEqual(asyncio.run(driver.poll(None)), {"cleared": True})
        session = _Session("out")
        with patch("coto_live.api_session", session):
            out = asyncio.run(driver.poll("login"))
        self.assertEqual(out, {"waiting": True})
        self.assertEqual(session.calls, 1)


class OtherPollsTest(unittest.TestCase):
    def test_delivery_and_shop_behave_as_before(self):
        stuck = LiveCotoDriver(_LegacyPage(_ADDRESS), "ops-user", "ops-secret")
        self.assertEqual(asyncio.run(stuck.poll("delivery")), {"waiting": True})

        home = LiveCotoDriver(_LegacyPage(_CART), "ops-user", "ops-secret")
        self.assertEqual(home._fulfillment, "home")
        self.assertEqual(asyncio.run(home.poll("delivery")), {"cleared": True})

        pickup = LiveCotoDriver(_LegacyPage(_CART), "ops-user", "ops-secret")
        pickup._fulfillment = "pickup"
        self.assertEqual(asyncio.run(pickup.poll("delivery")), {"waiting": True})

        idle = LiveCotoDriver(_QuietPage(), "ops-user", "ops-secret")
        self.assertEqual(asyncio.run(idle.poll("shop")), {"waiting": True})

        missing = LiveCotoDriver(_CartPage(None), "ops-user", "ops-secret")
        missing._pending_line = "Leche"
        self.assertEqual(asyncio.run(missing.poll("shop")), {"waiting": True})
        self.assertEqual(missing._pending_line, "Leche")

        stocked = LiveCotoDriver(_CartPage("Leche"), "ops-user", "ops-secret")
        stocked._pending_line = "Leche"
        self.assertEqual(asyncio.run(stocked.poll("shop")), {"cleared": True})
        self.assertIsNone(stocked._pending_line)


class LoginOnceTest(unittest.TestCase):
    def test_a_second_login_while_out_does_not_fill_again(self):
        page = _FormPage()

        async def out(_page):
            return "out"

        driver = LiveCotoDriver(page, "ops-user", "ops-secret")
        with patch("coto_live.api_session", out):
            first = asyncio.run(driver.login())
            second = asyncio.run(driver.login())
        self.assertEqual(first, {"needs_human": True, "reason": "login_unverified"})
        self.assertEqual(second, {"needs_human": True, "reason": "login_unverified"})
        self.assertEqual(page.fills, ["ops-user", "ops-secret"])
        self.assertEqual(page.clicks, ["Ingresar"])
        self.assertEqual(page.urls.count(_INGRESAR), 1)
        self.assertEqual(page.urls[0], _HOME)


if __name__ == "__main__":
    unittest.main()
