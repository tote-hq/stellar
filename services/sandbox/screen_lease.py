"""Several admins watch one Coto screen. One socket may drive it.

x11vnc runs ``-shared``, so every viewer socket has its own upstream RFB
connection. What keeps two people from driving at once is here: input is
forwarded only from the socket that holds control.

The holder is derived, not stored. While ``control_state`` is ``human``:

- the last ``control_log`` entry is ``{"to": "human", "admin": <stamp>}``
  (a person clicked Tomar control): that admin's newest socket holds it.
  When that admin has no socket open, nobody holds it. Another admin
  takes it with their own Tomar control, never by opening a screen;
- nobody claimed it (a captcha opened ``needs_human`` on its own, or the
  takeover named no admin): the newest socket holds it, as before this
  module, when the newest socket was the only one.

While the agent drives, no socket holds it. A card challenge is shown to
the holder only (changuito-tasks#268 R8).

Pure: no I/O, no clock. Sockets are any hashable object.
"""
from __future__ import annotations

import re

from coto_control import control_state

MAX_VIEWERS = 6
# Close codes the relay sends. 1013 is "try again later" in RFC 6455.
FULL_CLOSE = 1013
SEALED_CLOSE = 4001

_STAMP = re.compile(r"^[0-9a-f]{12}$")


def claimant(job) -> str | None:
    """The admin who last took control, or None when nobody claimed it."""
    if not isinstance(job, dict):
        return None
    log = job.get("control_log")
    if not isinstance(log, list) or not log:
        return None
    last = log[-1]
    if not isinstance(last, dict) or last.get("to") != "human":
        return None
    admin = last.get("admin")
    return admin if isinstance(admin, str) and _STAMP.fullmatch(admin) else None


def sealed(job) -> bool:
    """A card challenge is open: only the holder may see the screen."""
    challenge = job.get("challenge") if isinstance(job, dict) else None
    return isinstance(challenge, dict) and challenge.get("kind") == "card"


class ScreenViewers:
    """Live viewer sockets per job, in the order they opened."""

    def __init__(self, cap: int = MAX_VIEWERS) -> None:
        self.cap = cap
        self._seq = 0
        # job id -> socket -> (open order, admin stamp or "unknown")
        self._jobs: dict[str, dict[object, tuple[int, str]]] = {}

    def add(self, job_id: str, sock, admin: str) -> bool:
        """Register a socket. False when the job already has ``cap`` sockets."""
        socks = self._jobs.setdefault(job_id, {})
        if sock not in socks and len(socks) >= self.cap:
            if not socks:
                self._jobs.pop(job_id, None)
            return False
        self._seq += 1
        socks[sock] = (self._seq, admin if isinstance(admin, str) else "unknown")
        return True

    def remove(self, job_id: str, sock) -> None:
        socks = self._jobs.get(job_id)
        if socks is None:
            return
        socks.pop(sock, None)
        if not socks:
            self._jobs.pop(job_id, None)

    def count(self, job_id: str) -> int:
        return len(self._jobs.get(job_id, {}))

    def holder(self, job):
        """The one socket whose input reaches x11vnc, or None."""
        if control_state(job) != "human":
            return None
        socks = self._jobs.get(str(job.get("job_id") or ""), {})
        claim = claimant(job)
        rows = [(seq, sock) for sock, (seq, admin) in socks.items() if claim is None or admin == claim]
        if not rows:
            return None
        return max(rows, key=lambda row: row[0])[1]

    def may_input(self, job, sock) -> bool:
        holder = self.holder(job)
        return holder is not None and holder is sock

    def must_close(self, job, sock) -> bool:
        """True while a card challenge is open and this socket does not hold control."""
        return sealed(job) and not self.may_input(job, sock)
