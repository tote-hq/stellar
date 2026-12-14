"""#278: the job's event list and the JSON log lines."""

import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import obs

ORDER = "ab" * 32


class ObsEventTest(unittest.TestCase):
    def test_event_appends_with_seq(self):
        job = {"job_id": "j1", "order_id": ORDER}
        with redirect_stdout(io.StringIO()):
            obs.event(job, "phase", phase="shop")
            obs.event(job, "phase", phase="caja")
        self.assertEqual([row["seq"] for row in job["events"]], [1, 2])
        self.assertEqual(job["events"][1]["phase"], "caja")
        self.assertIsInstance(job["events"][0]["at"], int)

    def test_event_cap_keeps_seq_counting(self):
        job = {"job_id": "j2"}
        with redirect_stdout(io.StringIO()):
            for _ in range(obs.EVENT_CAP + 5):
                obs.event(job, "phase", phase="shop")
        self.assertEqual(len(job["events"]), obs.EVENT_CAP)
        self.assertEqual(job["events"][0]["seq"], 6)
        self.assertEqual(job["events"][-1]["seq"], obs.EVENT_CAP + 5)

    def test_event_drops_unknown_keys(self):
        job = {"job_id": "j3"}
        with redirect_stdout(io.StringIO()):
            obs.event(job, "line_result", line="Leche", street="Aguirre 325", code="123456",
                      password="secret", outcome={"nested": True})
        row = job["events"][0]
        self.assertEqual(row["line"], "Leche")
        for key in ("street", "code", "password", "outcome"):
            self.assertNotIn(key, row)

    def test_event_never_raises(self):
        class Bad(dict):
            def get(self, *_args, **_kwargs):
                raise RuntimeError("boom")

        out = io.StringIO()
        with redirect_stdout(out):
            obs.event(Bad(), "phase")
            obs.event(None, "phase")
            with patch("obs.time.time", side_effect=RuntimeError("clock")):
                obs.event({"job_id": "j4"}, "phase")
        self.assertIn('"event":"obs_failed"', out.getvalue())

    def test_log_line_carries_trace(self):
        out = io.StringIO()
        with redirect_stdout(out):
            obs.log({"job_id": "j5", "order_id": "order-x", "trace": ORDER}, "phase_change", phase="shop",
                    message="free text")
            obs.log({"job_id": "j6", "order_id": ORDER}, "phase_change")
        lines = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual(lines[0]["orderId"], ORDER)
        self.assertEqual(lines[0]["jobId"], "j5")
        self.assertEqual(lines[0]["flow"], "sandbox")
        self.assertNotIn("message", lines[0])
        self.assertEqual(lines[1]["orderId"], ORDER)


if __name__ == "__main__":
    unittest.main()
