"""Durable public view of a sandbox job. One file per instance, next to the pay journal.

The live job stays in memory (the browser, the page, the card). This file keeps
only what GET /jobs may say after a restart: id, order, mode, account, status,
phase, and the result with hidden keys removed. Delivery, card, shopper, ticket,
and page are never written. With SANDBOX_DATA_DIR unset the store is off.

A job that was queued or running and is no longer in memory is answered as
failed with code instance_restarted. The pay journal still wins after Pay:
that answer stays payment unknown, and this store does not overwrite it.
"""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path

# Result keys that are a secret or a handle even if public_job ever copies them.
_NEVER = {"delivery", "card", "shopper", "ticket", "page"}
# Mutations that change what a poller would see. Other keys stay in memory.
_WATCHED = {"status", "phase", "result", "error"}


def snapshot(job: dict) -> dict:
    """The public view. Built from an allowlist so a new job field is not stored by accident."""
    from coto_real import HIDDEN_RESULT, public_job

    shown = public_job(job)
    view: dict = {
        "job_id": shown.get("job_id"),
        "order_id": shown.get("order_id"),
        "mode": job.get("mode") if isinstance(job.get("mode"), str) else None,
        "account": job.get("account_id") if isinstance(job.get("account_id"), str) else None,
        "status": shown.get("status"),
        "phase": shown.get("phase"),
    }
    result = shown.get("result")
    if isinstance(result, dict):
        cleaned = {
            key: value
            for key, value in result.items()
            if key not in HIDDEN_RESULT and key not in _NEVER
        }
        if cleaned:
            view["result"] = cleaned
    error = shown.get("error")
    if isinstance(error, str) and error:
        view["error"] = error
    return {key: value for key, value in view.items() if value is not None}


class JobStore:
    def __init__(self, path: str):
        directory = Path(path).parent
        # The parent is SANDBOX_DATA_DIR, shared with the Coto profiles that the
        # browser user must traverse. Create it private when missing; never
        # narrow one that exists (#277: a chmod 0700 here stopped Chromium).
        if not directory.exists():
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = path
        self.db = sqlite3.connect(path)
        os.chmod(path, 0o600)
        self.db.execute("pragma journal_mode=WAL")
        self.db.executescript("""
          create table if not exists job_view (
            job_id text primary key,
            view text not null
          );
        """)

    def close(self) -> None:
        self.db.close()

    def write(self, view: dict) -> None:
        job_id = view.get("job_id")
        if not isinstance(job_id, str) or not job_id:
            return
        payload = json.dumps(view, separators=(",", ":"), ensure_ascii=True)
        with self.db:
            self.db.execute(
                "insert into job_view(job_id, view) values(?, ?) "
                "on conflict(job_id) do update set view=excluded.view",
                (job_id, payload),
            )
        # The raw file is what a test (and a copied volume) reads. Leave the wal empty.
        self.db.execute("pragma wal_checkpoint(truncate)")

    def get(self, job_id: str) -> dict | None:
        row = self.db.execute(
            "select view from job_view where job_id=?",
            (job_id,),
        ).fetchone()
        if not row:
            return None
        parsed = json.loads(row[0])
        return parsed if isinstance(parsed, dict) else None

    def all(self) -> list[dict]:
        rows = self.db.execute("select view from job_view").fetchall()
        found = []
        for (raw,) in rows:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                found.append(parsed)
        return found


def open_store(env=None) -> JobStore | None:
    env = os.environ if env is None else env
    data = (env.get("SANDBOX_DATA_DIR") or "").strip()
    if not data:
        return None
    return JobStore(str(Path(data) / "jobs.sqlite3"))


def note(job: dict) -> None:
    """Write the public view. A store that cannot be opened does not change the job."""
    if not isinstance(job, dict):
        return
    job_id = job.get("job_id")
    status = job.get("status")
    if not isinstance(job_id, str) or not job_id or not isinstance(status, str) or not status:
        return
    store = open_store()
    if store is None:
        return
    try:
        store.write(snapshot(job))
    except Exception:
        # The message can carry a path or a value. The class of failure is enough.
        print("job store write failed", flush=True)
    finally:
        store.close()


def restarted_view(view: dict) -> dict:
    """Last phase, failed, so a poller refunds a run that never pressed Pay."""
    out = {
        "job_id": view.get("job_id"),
        "order_id": view.get("order_id"),
        "mode": view.get("mode"),
        "account": view.get("account"),
        "status": "failed",
        "phase": view.get("phase"),
        "result": {"code": "instance_restarted"},
    }
    return {key: value for key, value in out.items() if value is not None}


def missing_job(job_id: str) -> dict | None:
    """Answer a job that is not in memory. None when the store is off or has no row.

    Queued or running becomes instance_restarted and that rewrite is saved, so a
    second poll sees the same failure. A job that already finished is returned
    as it was stored. The caller asks the pay journal first.
    """
    store = open_store()
    if store is None:
        return None
    try:
        view = store.get(job_id)
        if view is None:
            return None
        if view.get("status") in ("queued", "running"):
            failed = restarted_view(view)
            store.write(failed)
            return failed
        return view
    finally:
        store.close()


def settle_restarted(live_ids: set[str]) -> None:
    """On process start, mark crashed runs failed. A job the journal owns is left alone."""
    store = open_store()
    if store is None:
        return
    try:
        from pay_journal import open_journal

        journal = open_journal()
        try:
            for view in store.all():
                job_id = view.get("job_id")
                if not isinstance(job_id, str) or job_id in live_ids:
                    continue
                if view.get("status") not in ("queued", "running"):
                    continue
                if journal is not None and journal.get(job_id):
                    continue
                store.write(restarted_view(view))
        finally:
            if journal is not None:
                journal.db.close()
    finally:
        store.close()


class RememberedJob(dict):
    """A job dict that writes the public view when status or phase changes.

    Workers mutate the same object the queue holds. Wrapping it here is what
    makes a phase set inside the worker durable without each worker calling the store.
    """

    def __init__(self, data: dict):
        self._ready = False
        super().__init__(data)
        self._ready = True

    def __setitem__(self, key, value):
        super().__setitem__(key, value)
        if getattr(self, "_ready", False) and key in _WATCHED:
            note(self)
