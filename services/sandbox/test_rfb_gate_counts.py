"""Viewer input counts: a noVNC 1.7 handshake and the first client messages.

The stream is version, security type 1 (None), ClientInit, SetPixelFormat,
SetEncodings, FramebufferUpdateRequest, one KeyEvent, and one PointerEvent.
The close line and the first-input line carry counts only.
"""

import io
import unittest
from contextlib import redirect_stdout

from manual import format_viewer_counts, log_viewer_input_first
from rfb_gate import RfbInputGate

# 12-byte version, security type None, ClientInit. Same 14 bytes the gate
# treats as handshake for x11vnc -nopw.
HANDSHAKE = b"RFB 003.008\n" + bytes([1, 1])


def _u16(n: int) -> bytes:
    return n.to_bytes(2, "big")


def _u32(n: int) -> bytes:
    return n.to_bytes(4, "big")


# Distinct from any count the formatter prints, so a leak is visible.
_KEY = 0xFF0D  # 65293
_X = 400
_Y = 300


def pixel_format() -> bytes:
    return bytes([0]) + bytes(19)


def encodings() -> bytes:
    return bytes([2, 0]) + _u16(1) + _u32(0)


def framebuffer() -> bytes:
    return bytes([3, 0]) + _u16(_X) + _u16(_Y) + _u16(64) + _u16(48)


def key_event() -> bytes:
    return bytes([4, 1, 0, 0]) + _u32(_KEY)


def pointer() -> bytes:
    return bytes([5, 1]) + _u16(_X) + _u16(_Y)


def stream() -> bytes:
    return (
        HANDSHAKE
        + pixel_format()
        + encodings()
        + framebuffer()
        + key_event()
        + pointer()
    )


def _each_byte(gate: RfbInputGate, data: bytes) -> bytes:
    out = bytearray()
    for index in range(len(data)):
        out.extend(gate.feed(data[index : index + 1]))
    return bytes(out)


class RfbGateCountsTest(unittest.TestCase):
    def test_novnc_stream_forwards_key_and_pointer_and_counts_them(self):
        blob = stream()
        gate = RfbInputGate(allow_input=True)
        self.assertEqual(gate.feed(blob), blob)
        self.assertEqual(gate.handshake_bytes, len(HANDSHAKE))
        self.assertEqual(gate.counts[0], 1)
        self.assertEqual(gate.counts[2], 1)
        self.assertEqual(gate.counts[3], 1)
        self.assertEqual(gate.counts[4], 1)
        self.assertEqual(gate.counts[5], 1)
        self.assertEqual(gate.dropped, {})

        split = RfbInputGate(allow_input=True)
        self.assertEqual(_each_byte(split, blob), blob)
        self.assertEqual(split.counts[4], 1)
        self.assertEqual(split.counts[5], 1)
        self.assertEqual(split.handshake_bytes, len(HANDSHAKE))

    def test_novnc_stream_drops_key_and_pointer_and_counts_them(self):
        blob = stream()
        kept = HANDSHAKE + pixel_format() + encodings() + framebuffer()
        gate = RfbInputGate(allow_input=False)
        forwarded = gate.feed(blob)
        self.assertEqual(forwarded, kept)
        self.assertNotIn(key_event(), forwarded)
        self.assertNotIn(pointer(), forwarded)
        self.assertEqual(gate.dropped[4], 1)
        self.assertEqual(gate.dropped[5], 1)
        self.assertNotIn(4, gate.counts)
        self.assertNotIn(5, gate.counts)
        self.assertEqual(gate.counts[0], 1)
        self.assertEqual(gate.handshake_bytes, len(HANDSHAKE))

    def test_close_line_prints_counts_only(self):
        gate = RfbInputGate(allow_input=True)
        gate.feed(stream())
        text = format_viewer_counts(gate.counts, gate.dropped)
        self.assertEqual(text, "in=k4:1,p5:1 drop=0 other=0,2,3")
        self.assertNotIn(str(_KEY), text)
        self.assertNotIn(str(_X), text)
        self.assertNotIn(str(_Y), text)

        blocked = RfbInputGate(allow_input=False)
        blocked.feed(stream())
        dropped = format_viewer_counts(blocked.counts, blocked.dropped)
        self.assertEqual(dropped, "in= drop=k4:1,p5:1 other=0,2,3")
        self.assertNotIn(str(_KEY), dropped)
        self.assertNotIn(str(_X), dropped)

        example = format_viewer_counts({4: 12, 5: 340, 0: 1, 2: 1, 3: 1}, {})
        self.assertEqual(example, "in=k4:12,p5:340 drop=0 other=0,2,3")

    def test_first_input_line_prints_once(self):
        gate = RfbInputGate(allow_input=True)
        gate.feed(stream())
        saw = gate.counts.get(4, 0) + gate.counts.get(5, 0) > 0
        buf = io.StringIO()
        with redirect_stdout(buf):
            logged = log_viewer_input_first("job-1", saw=saw, logged=False)
            logged = log_viewer_input_first("job-1", saw=True, logged=logged)
            log_viewer_input_first("job-1", saw=True, logged=logged)
        text = buf.getvalue()
        self.assertEqual(text.count("viewer=input-first"), 1)
        self.assertIn("viewer=input-first job=job-1", text)
        self.assertNotIn(str(_KEY), text)
        self.assertNotIn(str(_X), text)


if __name__ == "__main__":
    unittest.main()
