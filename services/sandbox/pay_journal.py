"""Pay journal. Written before the worker presses Pay, so a restart cannot look like "no charge".

The file is SQLite under SANDBOX_DATA_DIR, same idea as manual.sqlite3.
It stores the job id, the order id, and the time. It does not store a code,
a card, or a page. With SANDBOX_DATA_DIR unset the journal is off.
"""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path


class PayJournal:
    def __init__(self, path: str):
        Path(path).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = path
        self.db = sqlite3.connect(path)
        os.chmod(path, 0o600)
        self.db.execute("pragma journal_mode=WAL")
        self.db.executescript("""
          create table if not exists pay_started (
            job_id text primary key,
            order_id text not null,
            started_at integer not null,
            store_order_id text
          );
        """)

    def start(self, job_id: str, order_id: str, started_at: int) -> None:
        with self.db:
            self.db.execute(
                "insert into pay_started(job_id, order_id, started_at) values(?,?,?) "
                "on conflict(job_id) do nothing",
                (job_id, order_id, int(started_at)),
            )

    def get(self, job_id: str) -> dict | None:
        row = self.db.execute(
            "select job_id, order_id, started_at, store_order_id from pay_started where job_id=?",
            (job_id,),
        ).fetchone()
        if not row:
            return None
        return {
            "job_id": row[0],
            "order_id": row[1],
            "started_at": row[2],
            "store_order_id": row[3],
        }

    def used_by_another(self, store_order_id: str, job_id: str) -> bool:
        """True when this store order already belongs to a different job."""
        return self.db.execute(
            "select 1 from pay_started where store_order_id=? and job_id<>? limit 1",
            (store_order_id, job_id),
        ).fetchone() is not None

    def note_order(self, job_id: str, store_order_id: str) -> None:
        if not job_id or not store_order_id:
            return
        with self.db:
            self.db.execute(
                "update pay_started set store_order_id=? where job_id=? and store_order_id is null",
                (store_order_id, job_id),
            )


def open_journal(env=None) -> PayJournal | None:
    env = os.environ if env is None else env
    data = (env.get("SANDBOX_DATA_DIR") or "").strip()
    if not data:
        return None
    return PayJournal(str(Path(data) / "pay_journal.sqlite3"))


def unknown_job(job_id: str) -> dict | None:
    """A restarted worker no longer has the job in memory. The journal still does."""
    journal = open_journal()
    if journal is None:
        return None
    row = journal.get(job_id)
    if row is None:
        return None
    return {
        "job_id": job_id,
        "order_id": row["order_id"],
        "status": "failed",
        "phase": "payment",
        "result": {
            "payment": "unknown",
            "store_order_id": row.get("store_order_id"),
            "reached_payment": True,
            "code": "payment_unknown",
            "items_added": 0,
        },
    }
