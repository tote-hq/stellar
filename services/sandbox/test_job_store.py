"""A restarted instance answers the last public view, never 404, and never a secret."""

import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException


def _deps() -> bool:
    try:
        import fastapi  # noqa: F401
        import server  # noqa: F401
    except ModuleNotFoundError:
        return False
    return True


def _env(data: str | None):
    """One reported account. clear=True drops a data dir inherited from the machine."""
    env = {"OPERATOR_COTO_1_USER": "ops-user", "OPERATOR_COTO_1_PASSWORD": "ops-pass"}
    if data is not None:
        env["SANDBOX_DATA_DIR"] = data
    return patch.dict(os.environ, env, clear=True)


def _body(**overrides):
    from server import JobIn

    data = {
        "order_id": "order-job-store-0001",
        "items": [{"name": "Leche", "quantity": 1, "sku": "1"}],
        "mode": "coto_real",
        "fulfillment": "pickup",
        "city": "CABA",
        "account_id": "coto-1",
    }
    data.update(overrides)
    return JobIn(**data)


def _views(data: str) -> list[dict]:
    path = Path(data) / "jobs.sqlite3"
    db = sqlite3.connect(path)
    try:
        rows = db.execute("select view from job_view").fetchall()
    finally:
        db.close()
    return [json.loads(row[0]) for row in rows]


def _disk_text(data: str) -> str:
    chunks = []
    for root, _dirs, files in os.walk(data):
        for name in files:
            chunks.append((Path(root) / name).read_bytes().decode("latin-1"))
    return "\n".join(chunks)


@unittest.skipUnless(_deps(), "sandbox dependencies are not installed; uv run python -m unittest")
class JobStoreTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        from server import jobs

        self._jobs = jobs
        self._before = set(jobs)

    def tearDown(self):
        for job_id in list(self._jobs):
            if job_id not in self._before:
                self._jobs.pop(job_id, None)

    async def test_phase_change_is_written(self):
        from server import create

        with tempfile.TemporaryDirectory() as tmp:
            with _env(tmp):
                created = await create(_body(order_id="order-phase-written"))
                job_id = created["job_id"]
                queued = _views(tmp)
                self.assertEqual(queued, [{
                    "job_id": job_id,
                    "order_id": "order-phase-written",
                    "mode": "coto_real",
                    "account": "coto-1",
                    "status": "queued",
                    "phase": "queued",
                }])
                self._jobs[job_id]["status"] = "running"
                self._jobs[job_id]["phase"] = "shop"
                written = _views(tmp)[0]
        self.assertEqual(written["status"], "running")
        self.assertEqual(written["phase"], "shop")
        self.assertEqual(written["account"], "coto-1")
        self.assertEqual(written["order_id"], "order-phase-written")

    async def test_store_never_holds_delivery_card_shopper_or_ticket(self):
        from server import create

        sentinels = {
            "delivery": "sentinel-delivery-street",
            "card": "sentinel-card-pan",
            "shopper": "sentinel-shopper-password",
            "ticket": "sentinel-ticket-value",
            "page": "sentinel-page-handle",
        }
        with tempfile.TemporaryDirectory() as tmp:
            with _env(tmp):
                created = await create(_body(order_id="order-store-secrets"))
                job = self._jobs[created["job_id"]]
                job["delivery"] = {"street": sentinels["delivery"]}
                job["card"] = {"pan": sentinels["card"]}
                job["shopper"] = {"password": sentinels["shopper"]}
                job["ticket"] = sentinels["ticket"]
                job["page"] = sentinels["page"]
                job["result"] = {
                    "code": "seen",
                    "delivery": sentinels["delivery"],
                    "card": sentinels["card"],
                    "shopper": sentinels["shopper"],
                    "ticket": sentinels["ticket"],
                    "page": sentinels["page"],
                    "pan": sentinels["card"],
                    "password": sentinels["shopper"],
                    "cvv": "sentinel-card-cvv",
                }
                job["phase"] = "checkout"
                blob = _disk_text(tmp)
                view = _views(tmp)[0]
        self.assertIn("order-store-secrets", blob)
        self.assertEqual(view["phase"], "checkout")
        self.assertEqual(view["result"], {"code": "seen"})
        for secret in (*sentinels.values(), "sentinel-card-cvv"):
            self.assertNotIn(secret, blob)

    async def test_restart_answers_instance_restarted_not_404(self):
        from server import create, read

        with tempfile.TemporaryDirectory() as tmp:
            with _env(tmp):
                created = await create(_body(order_id="order-restart-answer"))
                job_id = created["job_id"]
                self._jobs[job_id]["status"] = "running"
                self._jobs[job_id]["phase"] = "shop"
                self._jobs.pop(job_id)
                shown = await read(job_id)
        self.assertEqual(shown["status"], "failed")
        self.assertEqual(shown["phase"], "shop")
        self.assertEqual(shown["result"]["code"], "instance_restarted")
        self.assertEqual(shown["order_id"], "order-restart-answer")
        self.assertEqual(shown["account"], "coto-1")

    async def test_pay_journal_wins_over_store_after_pay(self):
        from pay_journal import open_journal
        from server import create, read

        with tempfile.TemporaryDirectory() as tmp:
            with _env(tmp):
                created = await create(_body(order_id="order-journal-wins"))
                job_id = created["job_id"]
                self._jobs[job_id]["status"] = "running"
                self._jobs[job_id]["phase"] = "payment"
                journal = open_journal()
                self.assertIsNotNone(journal)
                try:
                    journal.start(job_id, "order-journal-wins", 1_700_000_000_000)
                finally:
                    journal.db.close()
                self._jobs.pop(job_id)
                shown = await read(job_id)
        self.assertEqual(shown["status"], "failed")
        self.assertEqual(shown["phase"], "payment")
        self.assertEqual(shown["result"]["code"], "payment_unknown")
        self.assertEqual(shown["result"]["payment"], "unknown")
        self.assertNotEqual(shown["result"]["code"], "instance_restarted")

    async def test_store_off_without_data_dir(self):
        from job_store import open_store
        from server import create, read

        with _env(None):
            self.assertIsNone(open_store())
            created = await create(_body(order_id="order-store-off"))
            job_id = created["job_id"]
            self._jobs[job_id]["phase"] = "shop"
            self.assertIsNone(open_store())
            self._jobs.pop(job_id)
            with self.assertRaises(HTTPException) as caught:
                await read(job_id)
        self.assertEqual(caught.exception.status_code, 404)
        self.assertEqual(caught.exception.detail, "unknown job")

class JobStoreDirModeTest(unittest.TestCase):
    """#277: the store never narrows SANDBOX_DATA_DIR, which Chromium must traverse."""

    def test_store_keeps_an_existing_parent_mode(self):
        import stat
        from job_store import JobStore

        with tempfile.TemporaryDirectory() as tmp:
            os.chmod(tmp, 0o755)
            store = JobStore(str(Path(tmp) / "jobs.sqlite3"))
            try:
                self.assertEqual(stat.S_IMODE(os.stat(tmp).st_mode), 0o755)
                self.assertEqual(stat.S_IMODE(os.stat(Path(tmp) / "jobs.sqlite3").st_mode), 0o600)
            finally:
                store.db.close()

    def test_store_creates_a_missing_parent_private(self):
        import stat
        from job_store import JobStore

        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp) / "data"
            store = JobStore(str(parent / "jobs.sqlite3"))
            try:
                self.assertEqual(stat.S_IMODE(os.stat(parent).st_mode), 0o700)
            finally:
                store.db.close()
