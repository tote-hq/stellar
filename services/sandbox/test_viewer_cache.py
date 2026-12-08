"""The viewer script is versioned from the built file and revalidated."""

import hashlib
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import server
from server import app

VIEWER_JS = Path(__file__).parent / "viewer" / "viewer.js"
_UNGUARDED = re.compile(r"(?<![?\w])(?:form|apply|pan)\.")


def top_level(source: str) -> str:
    """Lines the module runs outside a function or object body."""
    return "\n".join(line for line in source.splitlines() if line and not line[0].isspace())


class ViewerCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dist = Path(cls.tmp.name) / "viewer.js"
        cls.payload = b"export const built = true;\n"
        cls.dist.write_bytes(cls.payload)
        cls.expected = hashlib.sha256(cls.payload).hexdigest()[:12]
        cls.patches = [
            patch.object(server, "VIEWER_JS_DIST", cls.dist),
            patch.object(server, "VIEWER_JS_HASH", server.viewer_js_hash(cls.dist)),
        ]
        for item in cls.patches:
            item.start()
        cls.client = TestClient(app)
        cls.source = VIEWER_JS.read_text()

    @classmethod
    def tearDownClass(cls):
        for item in reversed(cls.patches):
            item.stop()
        cls.tmp.cleanup()

    def test_missing_build_hashes_to_dev(self):
        missing = Path(self.tmp.name) / "absent.js"
        self.assertEqual(server.viewer_js_hash(missing), "dev")

    def test_screen_versions_the_script_from_the_dist_file(self):
        self.assertEqual(server.viewer_js_hash(self.dist), self.expected)
        self.assertRegex(self.expected, r"^[0-9a-f]{12}$")
        screen = self.client.get("/viewer/", params={"part": "screen"})
        self.assertEqual(screen.status_code, 200)
        self.assertRegex(screen.text, rf'src="/viewer/viewer\.js\?v={self.expected}"')
        self.assertNotIn('src="/viewer/viewer.js"', screen.text)
        self.assertEqual(screen.headers["cache-control"], "no-store")
        self.assertIn("script-src 'self'", screen.headers["content-security-policy"])

    def test_script_is_revalidated(self):
        script = self.client.get("/viewer/viewer.js")
        self.assertEqual(script.status_code, 200)
        self.assertEqual(script.headers["cache-control"], "no-cache")
        self.assertEqual(script.headers["etag"], self.expected)
        self.assertEqual(script.content, self.payload)

    def test_no_unguarded_top_level_card_access(self):
        hit = _UNGUARDED.search(top_level(self.source))
        self.assertIsNone(hit, hit.group(0) if hit else "")

    def test_ready_before_card_form_wiring(self):
        ready_at = self.source.find("\nready();\n")
        self.assertGreaterEqual(ready_at, 0)
        for marker in (
            "pan?.addEventListener",
            "holder?.addEventListener",
            "month?.addEventListener",
            "year?.addEventListener",
            "cvv?.addEventListener",
            "apply?.addEventListener",
            "\napplyCopy();",
        ):
            self.assertGreater(self.source.find(marker), ready_at, marker)


if __name__ == "__main__":
    unittest.main()
