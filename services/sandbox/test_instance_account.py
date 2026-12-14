"""An instance refuses a coto_real job or account screen it does not report."""

import io
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from fastapi import HTTPException


def _deps() -> bool:
    try:
        import fastapi  # noqa: F401
        import server  # noqa: F401
    except ModuleNotFoundError:
        return False
    return True


def _only_coto_1():
    """One reported account, and no operator vars inherited from the machine."""
    return patch.dict(
        os.environ,
        {"OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-pass"},
        clear=True,
    )


def _body(**overrides):
    from server import JobIn

    data = {
        "order_id": "order-instance-account-01",
        "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
        "mode": "coto_real",
        "fulfillment": "pickup",
        "city": "CABA",
    }
    data.update(overrides)
    return JobIn(**data)


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class InstanceAccountTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        from server import jobs

        self._jobs = jobs
        self._before = set(jobs)

    def tearDown(self):
        for job_id in list(self._jobs):
            if job_id not in self._before:
                self._jobs.pop(job_id, None)

    async def test_coto_job_for_reported_account_is_queued(self):
        from server import create

        with _only_coto_1():
            created = await create(_body(order_id="order-reported-acct-1", account_id="coto-1"))
        stored = self._jobs[created["job_id"]]
        self.assertEqual(stored["status"], "queued")
        self.assertEqual(stored["phase"], "queued")
        self.assertEqual(stored["account_id"], "coto-1")

    async def test_coto_job_for_other_account_is_409_and_not_stored(self):
        from server import create, queue

        before = queue.qsize()
        with _only_coto_1():
            with self.assertRaises(HTTPException) as caught:
                await create(_body(order_id="order-other-acct-409", account_id="coto-2"))
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(caught.exception.detail, "account_not_here")
        self.assertFalse(any(job.get("order_id") == "order-other-acct-409" for job in self._jobs.values()))
        self.assertEqual(queue.qsize(), before)

    async def test_coto_job_without_account_is_409(self):
        from server import create, queue

        before = queue.qsize()
        with _only_coto_1():
            with self.assertRaises(HTTPException) as caught:
                await create(_body(order_id="order-missing-acct-409"))
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(caught.exception.detail, "account_not_here")
        self.assertFalse(any(job.get("order_id") == "order-missing-acct-409" for job in self._jobs.values()))
        self.assertEqual(queue.qsize(), before)

    async def test_account_session_for_other_account_is_409(self):
        from server import open_account_session

        with _only_coto_1():
            with patch("account_session.open_session") as opened:
                with self.assertRaises(HTTPException) as caught:
                    await open_account_session("coto-2")
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(caught.exception.detail, "account_not_here")
        opened.assert_not_called()

    async def test_rejection_log_has_no_account_value_beyond_field(self):
        from server import create, open_account_session

        leaked = "leak-account-value"
        buf = io.StringIO()
        with _only_coto_1():
            with redirect_stdout(buf):
                with self.assertRaises(HTTPException):
                    await create(_body(order_id="order-log-acct-409", account_id=leaked))
                with self.assertRaises(HTTPException):
                    await open_account_session(leaked)
        log = buf.getvalue()
        self.assertIn("POST /jobs rejected coto_real field=account", log)
        self.assertNotIn(leaked, log)
        self.assertNotIn("ops-user", log)
        self.assertNotIn("ops-pass", log)
