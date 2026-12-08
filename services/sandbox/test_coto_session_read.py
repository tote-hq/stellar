"""api_session reads a logged-in Coto as `in` and explains every `unknown`.

No browser and no network: a fake page answers the probe script.
"""

import contextlib
import io
import json
import unittest
from pathlib import Path

from coto_api import _PROBE, _error_envelope, api_session

_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "coto"


def _load(name):
    return json.loads((_FIXTURES / name).read_text())


class ProbePage:
    """evaluate answers the probe the way the browser would."""

    def __init__(self, *, status=200, json_ok=True, body=None, error=None):
        self.answer = {"status": status, "ok": 200 <= status < 300, "json": json_ok, "body": body}
        self.error = error
        self.scripts = []

    async def evaluate(self, script, url):
        self.scripts.append((script, url))
        if self.error is not None:
            raise self.error
        return self.answer


async def _read(page):
    lines = []
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        state = await api_session(page, log=lines.append)
    return state, lines, out.getvalue()


class SessionReadTest(unittest.IsolatedAsyncioTestCase):
    async def test_code0_with_domicilios_is_in(self):
        state, lines, _ = await _read(ProbePage(body=_load("delivery_options_code0.json")))
        self.assertEqual(state, "in")
        self.assertEqual(lines, [])

    async def test_domicilios_list_is_in_even_with_other_code(self):
        body = dict(_load("delivery_options_pickup.json"), codigoError="7")
        state, _, _ = await _read(ProbePage(body=body))
        self.assertEqual(state, "in")

    async def test_logged_out_envelope_is_out(self):
        state, lines, _ = await _read(ProbePage(body=_load("logged_out.json")))
        self.assertEqual(state, "out")
        self.assertEqual(lines, [])

    async def test_top_level_logged_out_message_is_out(self):
        state, _, _ = await _read(ProbePage(body={"messageCode": "USER_NOT_AUTHENTICATED"}))
        self.assertEqual(state, "out")

    async def test_non_200_is_unknown_and_logs_status(self):
        state, lines, _ = await _read(ProbePage(status=403, json_ok=False, body=None))
        self.assertEqual(state, "unknown")
        self.assertEqual(len(lines), 1)
        self.assertIn("status=403", lines[0])
        self.assertIn("json=0", lines[0])

    async def test_non_json_is_unknown_and_logs_json0(self):
        state, lines, _ = await _read(ProbePage(status=200, json_ok=False, body=None))
        self.assertEqual(state, "unknown")
        self.assertIn("status=200 json=0", lines[0])

    async def test_evaluate_raises_is_unknown(self):
        state, lines, _ = await _read(ProbePage(error=RuntimeError("context destroyed")))
        self.assertEqual(state, "unknown")
        self.assertIn("status=0", lines[0])
        self.assertNotIn("context destroyed", lines[0])

    async def test_unknown_log_has_key_names_not_values(self):
        body = {
            "codigoError": "9",
            "mensajeError": "Avenida de Prueba 100",
            "direccion": "Avenida de Prueba 100",
        }
        body.update({f"k{i:02d}": i for i in range(20)})
        state, lines, printed = await _read(ProbePage(body=body))
        self.assertEqual(state, "unknown")
        line = lines[0]
        self.assertNotIn("Avenida", line)
        self.assertEqual(printed, "")
        keys = line.split("keys=")[1].split(" ")[0].split(",")
        self.assertEqual(keys, sorted(keys))
        self.assertLessEqual(len(keys), 12)
        self.assertIn("codigo=9", line)

    async def test_unknown_log_drops_long_or_odd_codes(self):
        body = {"codigoError": "this code is far too long", "error": {"messageCode": "a b"}}
        _, lines, _ = await _read(ProbePage(body=body))
        self.assertIn("codigo=-", lines[0])
        self.assertIn("message=-", lines[0])

    async def test_unknown_prints_when_no_log_given(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            state = await api_session(ProbePage(status=500, json_ok=False, body=None))
        self.assertEqual(state, "unknown")
        self.assertIn("coto-session read=unknown status=500", out.getvalue())


class EnvelopeTest(unittest.TestCase):
    def test_error_envelope_code0_not_error(self):
        self.assertFalse(_error_envelope({"codigoError": "0", "mensajeError": "ok"}))
        self.assertFalse(_error_envelope({"codigoError": 0}))

    def test_error_envelope_other_codes_unchanged(self):
        self.assertTrue(_error_envelope({"codigoError": "1"}))
        self.assertTrue(_error_envelope(_load("logged_out.json")))
        self.assertTrue(_error_envelope({"codigoError": "0", "error": {"messageCode": "X"}}))
        self.assertTrue(_error_envelope({"codigoError": "0", "messageCode": "X"}))
        self.assertFalse(_error_envelope(_load("delivery_options_pickup.json")))


class ProbeScriptTest(unittest.TestCase):
    def test_probe_script_is_get_only(self):
        self.assertIn("fetch(url, {credentials: 'include'})", _PROBE)
        self.assertNotIn("method", _PROBE)
        # One fetch, and its only option is credentials: no method, no request body.
        self.assertEqual(_PROBE.count("fetch("), 1)
        self.assertIn("catch", _PROBE)


if __name__ == "__main__":
    unittest.main()
