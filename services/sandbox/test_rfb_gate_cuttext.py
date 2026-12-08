"""Extended ClientCutText: a negative length is the payload size.

noVNC 1.7 sends clipboard caps as type 6 with length 0xfffffff8 (-8). The
gate must frame 8 + abs(length) bytes and keep later messages moving.
"""

import struct
import unittest

from rfb_gate import RfbInputGate

# 12-byte version, security type None (1), ClientInit (1).
HANDSHAKE = b"RFB 003.008\n" + bytes([1, 1])
_ONE_MIB = 1_048_576


def _u16(n: int) -> bytes:
    return n.to_bytes(2, "big")


def _u32(n: int) -> bytes:
    return n.to_bytes(4, "big")


def pixel_format() -> bytes:
    return bytes([0]) + bytes(19)


def encodings() -> bytes:
    return bytes([2, 0]) + _u16(1) + _u32(0)


def framebuffer() -> bytes:
    return bytes([3, 0]) + _u16(0) + _u16(0) + _u16(64) + _u16(48)


def key_event() -> bytes:
    return bytes([4, 1, 0, 0]) + _u32(0x61)


def pointer() -> bytes:
    return bytes([5, 1]) + _u16(15) + _u16(25)


def extended_caps() -> bytes:
    # 06 000000 fffffff8 plus 8 payload bytes: the noVNC caps message.
    return bytes([6, 0, 0, 0]) + bytes.fromhex("fffffff8") + bytes(range(8))


def cut_text() -> bytes:
    text = b"hello"
    return bytes([6, 0, 0, 0]) + _u32(len(text)) + text


def stream() -> bytes:
    return (
        HANDSHAKE
        + pixel_format()
        + encodings()
        + framebuffer()
        + extended_caps()
        + key_event()
        + pointer()
        + framebuffer()
    )


def _each_byte(gate: RfbInputGate, data: bytes) -> bytes:
    out = bytearray()
    for index in range(len(data)):
        out.extend(gate.feed(data[index : index + 1]))
    return bytes(out)


class RfbGateCutTextTest(unittest.TestCase):
    def test_extended_caps_then_later_messages_are_forwarded(self):
        blob = stream()
        self.assertEqual(len(HANDSHAKE), 14)
        self.assertEqual(extended_caps()[:8], bytes.fromhex("06000000fffffff8"))
        self.assertEqual(len(extended_caps()), 16)

        gate = RfbInputGate(allow_input=True)
        self.assertEqual(gate.feed(blob), blob)
        self.assertEqual(gate._buf, bytearray())

        gate = RfbInputGate(allow_input=True)
        self.assertEqual(_each_byte(gate, blob), blob)
        self.assertEqual(gate._buf, bytearray())

    def test_extended_caps_dropped_with_other_input_when_blocked(self):
        blob = stream()
        gate = RfbInputGate(allow_input=False)
        forwarded = (
            HANDSHAKE + pixel_format() + encodings() + framebuffer() + framebuffer()
        )
        self.assertEqual(gate.feed(blob), forwarded)
        self.assertEqual(gate.dropped, {6: 1, 4: 1, 5: 1})
        self.assertEqual(gate._buf, bytearray())

    def test_positive_length_cut_text_still_frames(self):
        gate = RfbInputGate(allow_input=True)
        text = cut_text()
        self.assertEqual(len(text), 13)
        blob = HANDSHAKE + text
        self.assertEqual(gate.feed(blob), blob)
        self.assertEqual(gate._buf, bytearray())

    def test_negative_length_past_one_mib_raises(self):
        gate = RfbInputGate(allow_input=True)
        self.assertEqual(gate.feed(HANDSHAKE), HANDSHAKE)
        header = bytes([6, 0, 0, 0]) + struct.pack(">i", -(_ONE_MIB + 1))
        with self.assertRaises(ValueError):
            gate.feed(header)


if __name__ == "__main__":
    unittest.main()
