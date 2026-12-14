"""Order trace and the job's event list (#278).

Every line printed here is single-line JSON with allowlisted keys only, and
carries the order id the web sent in ``x-chg-trace``. ``event`` appends to
``job["events"]``: a bounded, sequenced list that ``GET /jobs/{id}`` returns
and the web pulls into ``order_event``.

Events only observe. ``event`` and ``log`` never raise: a failure in them is
swallowed and logged as an error line, and the job continues as before.
"""

from __future__ import annotations

import json
import re
import time

EVENT_CAP = 200

ALLOWED = frozenset({
    "flow", "event", "orderId", "sessionId", "jobId", "replayId", "seq", "hop", "ms",
    "outcome", "reason", "phase", "chain", "account", "admin", "kind", "line", "sku",
    "quantity", "centavos", "deltaCentavos", "clicks", "keys", "pageKind", "count",
})

_ORDER_ID = re.compile(r"[0-9a-f]{64}")
_MAX_TEXT = 200


def clean_trace(value) -> str | None:
    """A 64-hex order id, or None."""
    if isinstance(value, str) and _ORDER_ID.fullmatch(value):
        return value
    return None


def trace_of(job) -> str | None:
    if not isinstance(job, dict):
        return None
    return clean_trace(job.get("trace")) or clean_trace(job.get("order_id"))


def clean(fields) -> dict:
    """Allowlisted keys with a primitive value. Anything else is dropped."""
    out = {}
    if not isinstance(fields, dict):
        return out
    for key, value in fields.items():
        if key not in ALLOWED:
            continue
        if value is None or isinstance(value, bool):
            out[key] = value
        elif isinstance(value, int):
            out[key] = value
        elif isinstance(value, float):
            if value == value and value not in (float("inf"), float("-inf")):
                out[key] = value
        elif isinstance(value, str):
            out[key] = re.sub(r"[\r\n]+", " ", value)[:_MAX_TEXT]
    return out


def log(job, event: str, **fields) -> None:
    """One JSON line for this job, carrying its order id. Never raises."""
    try:
        row = clean(fields)
        trace = trace_of(job)
        if trace:
            row["orderId"] = trace
        if isinstance(job, dict) and isinstance(job.get("job_id"), str):
            row["jobId"] = job["job_id"]
        row["flow"] = "sandbox"
        row["event"] = str(event)
        print(json.dumps(row, separators=(",", ":")), flush=True)
    except Exception as exc:  # noqa: BLE001 - logging must not break the job
        _failed(exc)


def event(job, kind: str, **fields) -> None:
    """Append one event to job["events"] (cap EVENT_CAP, seq keeps counting). Never raises."""
    try:
        if not isinstance(job, dict):
            return
        seq = int(job.get("events_seq") or 0) + 1
        job["events_seq"] = seq
        row = {"seq": seq, "at": int(time.time() * 1000), "kind": str(kind)}
        row.update({k: v for k, v in clean(fields).items() if k not in ("seq", "at", "kind")})
        events = job.get("events")
        if not isinstance(events, list):
            events = []
            job["events"] = events
        events.append(row)
        if len(events) > EVENT_CAP:
            del events[: len(events) - EVENT_CAP]
        log(job, "job_event", kind=str(kind), seq=seq)
    except Exception as exc:  # noqa: BLE001 - events only observe
        _failed(exc)


def public_events(job) -> list:
    events = job.get("events") if isinstance(job, dict) else None
    if not isinstance(events, list):
        return []
    return [dict(row) for row in events if isinstance(row, dict)]


def _failed(exc: BaseException) -> None:
    try:
        print(json.dumps({"flow": "sandbox", "event": "obs_failed", "reason": type(exc).__name__},
                         separators=(",", ":")), flush=True)
    except Exception:  # noqa: BLE001
        pass
