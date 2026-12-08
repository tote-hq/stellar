"""Account-screen keys and the screen page without the card form."""

import re
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from server import app

VIEWER_JS = Path(__file__).parent / "viewer" / "viewer.js"
_KEY_LITERAL = re.compile(r"const KEY = (/[^/\n]+/)")


def key_pattern() -> re.Pattern[str]:
    source = VIEWER_JS.read_text()
    match = _KEY_LITERAL.search(source)
    if match is None:
        raise AssertionError("viewer.js has no KEY regex literal")
    literal = match.group(1)
    return re.compile(literal[1:-1])


class ViewerKeyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = VIEWER_JS.read_text()
        cls.key = key_pattern()
        cls.client = TestClient(app)

    def test_key_accepts_account_and_hex_job(self):
        self.assertIsNotNone(self.key.fullmatch("acct-coto-1"))
        self.assertIsNotNone(self.key.fullmatch("0123456789abcdef" * 2))

    def test_key_rejects_malformed_ids(self):
        for bad in ("acct-", "acct-Coto", "../x", "acct-coto-1/.."):
            with self.subTest(bad=bad):
                self.assertIsNone(self.key.fullmatch(bad))

    def test_card_path_keeps_hex_only(self):
        handler = self.source.split(
            "if (event.data?.type !== 'changuito-viewer-connect') return;", 1
        )[1].split("const ticket", 1)[0]
        self.assertIn("part === 'screen'", handler)
        self.assertIn("KEY.test(jobId)", handler)
        self.assertIn("/^[0-9a-f]{32}$/.test(jobId)", handler)

    def test_screen_omits_card_form(self):
        screen = self.client.get("/viewer/", params={"part": "screen"})
        form = self.client.get("/viewer/", params={"part": "form"})
        self.assertEqual(screen.status_code, 200)
        self.assertEqual(form.status_code, 200)
        self.assertNotIn("card-form", screen.text)
        self.assertNotIn("<form", screen.text)
        self.assertIn("card-form", form.text)
        self.assertIn('<form id="card-form"', form.text)


if __name__ == "__main__":
    unittest.main()
