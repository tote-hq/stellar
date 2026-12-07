"""RFB client-to-server gate for the Coto operator viewer.

x11vnc with `-nopw` speaks RFB 3.8 and security type None. The viewer sends
14 handshake bytes first: a 12-byte version, a 1-byte security type, and a
1-byte ClientInit. Those always pass. After that each client message is
framed, and `allow_input` is read for that message. Types 4, 5 and 6
(keyboard, pointer, clipboard) are dropped whole while it is false, so a
viewer can watch without driving the browser. An unknown type raises
ValueError; the relay closes the socket.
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
            if self._handshake_left:
                return bytes(out)
        while True:
            message = self._next_message()
            if message is None:
                break
            # Read on this message, so a flip applies to the next one only
            # once the previous message has already been framed.
            if message[0] in _INPUT and not self.allow_input:
                continue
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
            (length,) = struct.unpack_from(">I", buf, 4)
            need = 8 + length
        else:
            raise ValueError(f"unknown RFB client message type {kind}")
        if len(buf) < need:
            return None
        message = bytes(buf[:need])
        del buf[:need]
        return message
