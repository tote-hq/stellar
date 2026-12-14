"""Operator account selection. The login value is never written to the log."""

import asyncio
import io
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch


def _placed():
    return {
        "status": "done",
        "phase": "placed",
        "result": {
            "payment": "placed",
            "store_order_id": "C-2",
            "code": None,
            "phases": ["login"],
            "reached_payment": True,
            "items_added": 1,
        },
    }


class OperatorPoolTest(unittest.TestCase):
    def test_op11_coto_2_logs_in_with_its_own_user_and_does_not_print_it(self):
        from coto_real import coto_real_worker

        seen = {}

        async def fake_run_live(_job, **kwargs):
            seen["user"] = kwargs.get("user")
            seen["password"] = kwargs.get("password")
            return _placed()

        job = {"job_id": "job-coto-2", "account_id": "coto-2", "items": []}
        env = {
            "COTO_REAL_LIVE": "1",
            "OPERATOR_COTO_1_USER": "ops-user",
            "OPERATOR_COTO_1_PASSWORD": "ops-secret",
            "OPERATOR_COTO_2_USER": "sentinel-user-coto-2",
            "OPERATOR_COTO_2_PASSWORD": "sentinel-pass-coto-2",
        }
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=False):
            with patch("coto_live.run_live", fake_run_live):
                with redirect_stdout(buf):
                    asyncio.run(coto_real_worker(job))
        text = buf.getvalue()
        self.assertEqual(seen["user"], "sentinel-user-coto-2")
        self.assertEqual(seen["password"], "sentinel-pass-coto-2")
        self.assertIn("coto-pay account=coto-2", text)
        self.assertNotIn("sentinel-user-coto-2", text)
        self.assertNotIn("sentinel-pass-coto-2", text)
        self.assertNotIn("ops-secret", text)

    def test_a_job_without_an_account_id_stays_on_coto_1(self):
        from coto_real import coto_real_worker

        seen = {}

        async def fake_run_live(_job, **kwargs):
            seen["user"] = kwargs.get("user")
            return _placed()

        job = {"job_id": "job-coto-1", "items": []}
        env = {
            "COTO_REAL_LIVE": "1",
            "OPERATOR_COTO_1_USER": "ops-user",
            "OPERATOR_COTO_1_PASSWORD": "ops-secret",
            "OPERATOR_COTO_2_USER": "sentinel-user-coto-2",
            "OPERATOR_COTO_2_PASSWORD": "sentinel-pass-coto-2",
        }
        with patch.dict(os.environ, env, clear=False):
            with patch("coto_live.run_live", fake_run_live):
                asyncio.run(coto_real_worker(job))
        self.assertEqual(seen["user"], "ops-user")

    def test_reported_ids_need_both_halves_of_a_login(self):
        from coto_real import reported_account_ids

        env = {
            "OPERATOR_COTO_1_USER": "ops-user",
            "OPERATOR_COTO_1_PASSWORD": "ops-secret",
            "OPERATOR_COTO_2_USER": "second",
            "OPERATOR_COTO_2_PASSWORD": "second-secret",
            "OPERATOR_COTO_3_USER": "third",
            "OPERATOR_COTO_3_PASSWORD": "   ",
        }
        self.assertEqual(reported_account_ids(env), ["coto-1", "coto-2"])
