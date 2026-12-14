"""#279: the operator viewer never shows Coto's password in plain text."""

import asyncio
import unittest

from coto_live import PASSWORD_GUARD_JS, guard_password_fields


class _Context:
    def __init__(self):
        self.scripts = []

    async def add_init_script(self, script=None, path=None):
        self.scripts.append(script)


class _Broken:
    async def add_init_script(self, script=None, path=None):
        raise RuntimeError("context closed")


class PasswordGuardScriptTest(unittest.TestCase):
    def test_script_hides_the_eye(self):
        self.assertIn("a.show-pass", PASSWORD_GUARD_JS)
        self.assertIn("display: none", PASSWORD_GUARD_JS)
        self.assertIn("pointer-events: none", PASSWORD_GUARD_JS)

    def test_script_restores_password_type(self):
        self.assertIn("attributeFilter: ['type']", PASSWORD_GUARD_JS)
        self.assertIn("setAttribute('type', 'password')", PASSWORD_GUARD_JS)

    def test_script_never_touches_values(self):
        for word in (".value", "fetch", "XMLHttpRequest", "console", "sendBeacon"):
            self.assertNotIn(word, PASSWORD_GUARD_JS)


class PasswordGuardRegisterTest(unittest.IsolatedAsyncioTestCase):
    async def test_guard_registers_init_script(self):
        context = _Context()
        self.assertTrue(await guard_password_fields(context))
        self.assertEqual(context.scripts, [PASSWORD_GUARD_JS])

    async def test_guard_without_support_returns_false(self):
        self.assertFalse(await guard_password_fields(object()))
        self.assertFalse(await guard_password_fields(_Broken()))


if __name__ == "__main__":
    unittest.main()
