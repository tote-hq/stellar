"""RFB client-to-server gate for the Coto operator viewer.

x11vnc with `-nopw` speaks RFB 3.8 and security type None. The viewer sends
14 handshake bytes first: a 12-byte version, a 1-byte security type, and a
1-byte ClientInit. Those always pass. After that each client message is
framed, and `allow_input` is read for that message. Types 4, 5 and 6
(keyboard, pointer, clipboard) are dropped whole while it is false, so a
viewer can watch without driving the browser. An unknown type raises
ValueError; the relay closes the socket.

ClientCutText (type 6) carries a signed 32-bit length. x11vnc announces the
Extended Clipboard pseudo-encoding, and noVNC answers with a caps message
whose length is negative: the payload is abs(length) bytes, not a text
string. Reading that field as unsigned waits for about 4 GB and holds every
later key, pointer and framebuffer request in the buffer. A length whose
absolute value is over 1 MiB raises ValueError so the relay closes instead
of buffering without bound.
"""

from __future__ import annotations

import struct

# Fixed-size client messages. SetEncodings and ClientCutText carry a count.
_FIXED = {0: 20, 3: 10, 4: 8, 5: 6}
_INPUT = frozenset({4, 5, 6})
_HANDSHAKE = 14


class RfbInputGate:
    """Bytes in, bytes to forward out. One instance per viewer connection."""

    def __init__(self, *, allow_input: bool = False) -> None:
        self.allow_input = allow_input
        self._buf = bytearray()
        self._handshake_left = _HANDSHAKE
        # counts: forwarded messages by RFB type. dropped: input discarded
        # while allow_input is false. handshake_bytes is the prefix that
        # always passes. None of these stores a key code or a coordinate.
        self.counts: dict[int, int] = {}
        self.dropped: dict[int, int] = {}
        self.handshake_bytes = 0

    def feed(self, chunk: bytes) -> bytes:
        """Take one chunk of any size and return the bytes to write upstream."""
        if chunk:
            self._buf.extend(chunk)
        out = bytearray()
        if self._handshake_left:
            take = min(self._handshake_left, len(self._buf))
            if take:
                out.extend(self._buf[:take])
                del self._buf[:take]
                self._handshake_left -= take
                self.handshake_bytes += take
            if self._handshake_left:
                return bytes(out)
        while True:
            message = self._next_message()
            if message is None:
                break
            # Read on this message, so a flip applies to the next one only
            # once the previous message has already been framed.
            kind = message[0]
            if kind in _INPUT and not self.allow_input:
                self.dropped[kind] = self.dropped.get(kind, 0) + 1
                continue
            self.counts[kind] = self.counts.get(kind, 0) + 1
            out.extend(message)
        return bytes(out)

    def _next_message(self) -> bytes | None:
        buf = self._buf
        if not buf:
            return None
        kind = buf[0]
        if kind in _FIXED:
            need = _FIXED[kind]
        elif kind == 2:
            if len(buf) < 4:
                return None
            (count,) = struct.unpack_from(">H", buf, 2)
            need = 4 + 4 * count
        elif kind == 6:
            if len(buf) < 8:
                return None
            # Signed: a negative length is an extended-clipboard payload.
            (length,) = struct.unpack_from(">i", buf, 4)
            size = abs(length)
            if size > 1_048_576:
                raise ValueError(
                    f"RFB ClientCutText length {size} exceeds 1 MiB"
                )
            need = 8 + size
        else:
            raise ValueError(f"unknown RFB client message type {kind}")
        if len(buf) < need:
            return None
        message = bytes(buf[:need])
        del buf[:need]
        return message
