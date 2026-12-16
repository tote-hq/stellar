"""Who drives a running Coto operator job: the agent or a person.

Pure. It reads and writes the job dict and nothing else. The view it
returns never carries a challenge field, a URL, or a ticket.
"""
from __future__ import annotations

import time

_LOG_KEEP = 20
_HUMAN_PHASES = frozenset({"needs_human", "needs_shopper"})
_HANDBACK_KINDS = frozenset({"takeover", "captcha", "card", "unknown"})



def _ev(job, kind: str, **fields) -> None:
    """obs.event, guarded here too: a timeline row never changes the run (#278)."""
    try:
        import obs

        obs.event(job, kind, **fields)
    except Exception:
        return

def control_state(job) -> str | None:
    """``agent``, ``human``, or ``None`` when this job is not a running Coto purchase."""
    if not isinstance(job, dict):
        return None
    if job.get("mode") != "coto_real" or job.get("status") != "running":
        return None
    if job.get("phase") in _HUMAN_PHASES or job.get("takeover_requested"):
        return "human"
    return "agent"


def request_takeover(job, admin=None) -> str:
    """Stop the agent. Accepted, or rejected when nobody is driving this job.

    Already human is accepted and changes nothing, so a second click does
    not grow the log.
    """
    if control_state(job) is None:
        return "rejected"
    # Pay is being pressed. Stopping here would hide a charge, so the press
    # ends first and the page says why (tote-hq/changuito-tasks#285).
    if control_state(job) == "agent" and job.get("pay_started"):
        return "rejected"
    if control_state(job) == "human":
        # Another admin takes the screen from the person who has it
        # (changuito-tasks#268). The agent is already stopped, so no flag:
        # the log entry alone moves input to that admin's socket.
        if (job.get("phase") == "needs_human" and isinstance(admin, str) and admin
                and _claimant(job) != admin):
            _append(job, "human", admin)
        return "accepted"
    job["takeover_requested"] = True
    _append(job, "human", admin)
    return "accepted"


def request_handback(job, admin=None) -> str:
    """Hand the open page back to the agent. Same flag the resume route sets.

    Accepted only while a person is waiting on a screen the agent can
    continue. ``otp`` and a phase the agent still owns are rejected.
    """
    if not isinstance(job, dict) or job.get("phase") != "needs_human" or job.get("status") != "running":
        return "rejected"
    challenge = job.get("challenge")
    kind = challenge.get("kind") if isinstance(challenge, dict) else None
    if kind not in _HANDBACK_KINDS:
        return "rejected"
    job["resume_requested"] = True
    _append(job, "agent", admin)
    return "accepted"


def held_by_person(job) -> bool:
    """True from Tomar control until the hand-back. The robot does not go on meanwhile.

    A stop the robot opened by itself is not held: there it goes on alone as
    soon as the page shows the problem solved.
    """
    log = job.get("control_log") if isinstance(job, dict) else None
    return bool(isinstance(log, list) and log and isinstance(log[-1], dict) and log[-1].get("to") == "human")


def control_view(job) -> dict:
    """The fields the admin badge needs. ``holder`` is the stamp of the admin who took control."""
    if not isinstance(job, dict):
        return {"control": None, "phase": None, "since": None, "holder": None}
    return {
        "control": control_state(job),
        "phase": job.get("phase"),
        "since": _since(job),
        "holder": _claimant(job) if control_state(job) == "human" else None,
    }


def _append(job, to: str, admin) -> None:
    challenge = job.get("challenge") if isinstance(job.get("challenge"), dict) else {}
    stamp = admin if isinstance(admin, str) and len(admin) == 12 and all(c in "0123456789abcdef" for c in admin) else None
    _ev(
        job,
        "operator_takeover" if to == "human" else "operator_handback",
        admin=stamp,
        phase=job.get("phase") if isinstance(job.get("phase"), str) else None,
        pageKind=challenge.get("kind") if isinstance(challenge.get("kind"), str) else None,
    )
    log = job.get("control_log")
    if not isinstance(log, list):
        log = []
    log.append({"to": to, "at": int(time.time() * 1000), "admin": admin})
    del log[:-_LOG_KEEP]
    job["control_log"] = log


def _since(job):
    log = job.get("control_log")
    if not isinstance(log, list) or not log:
        return None
    last = log[-1]
    if not isinstance(last, dict):
        return None
    at = last.get("at")
    if isinstance(at, bool) or not isinstance(at, int):
        return None
    return at


def _claimant(job):
    """The admin on the last log entry when it handed control to a person."""
    log = job.get("control_log")
    if not isinstance(log, list) or not log or not isinstance(log[-1], dict):
        return None
    last = log[-1]
    return last.get("admin") if last.get("to") == "human" else None
