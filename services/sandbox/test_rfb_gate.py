"""RFB input gate: handshake always passes; keys, pointer and clipboard do not
while allow_input is false."""

import unittest

from rfb_gate import RfbInputGate

# 12-byte version, security type None (1), ClientInit (1). The last byte is
# message type 1 if the handshake is short, which the gate must reject.
HANDSHAKE = b"RFB 003.008\n" + bytes([1, 1])


def _u16(n: int) -> bytes:
    return n.to_bytes(2, "big")


def _u32(n: int) -> bytes:
    return n.to_bytes(4, "big")


def pointer() -> bytes:
    return bytes([5, 1]) + _u16(15) + _u16(25)


def key_event() -> bytes:
    return bytes([4, 1, 0, 0]) + _u32(0x61)


def cut_text() -> bytes:
    text = b"hello"
    return bytes([6, 0, 0, 0]) + _u32(len(text)) + text


def framebuffer() -> bytes:
    return bytes([3, 1]) + _u16(10) + _u16(20) + _u16(1024) + _u16(768)


def encodings() -> bytes:
    body = b"".join(_u32(code) for code in (0, 1, 2))
    return bytes([2, 0]) + _u16(3) + body


def pixel_format() -> bytes:
    return bytes([0]) + bytes(19)


def _each_byte(gate: RfbInputGate, data: bytes) -> bytes:
    out = bytearray()
    for index in range(len(data)):
        out.extend(gate.feed(data[index : index + 1]))
    return bytes(out)


class RfbInputGateTest(unittest.TestCase):
    def _ready(self, allow_input: bool) -> RfbInputGate:
        gate = RfbInputGate(allow_input=allow_input)
        self.assertEqual(gate.feed(HANDSHAKE), HANDSHAKE)
        return gate

    def test_handshake_passes_one_byte_at_a_time(self):
        self.assertEqual(len(HANDSHAKE), 14)
        gate = RfbInputGate(allow_input=False)
        self.assertEqual(_each_byte(gate, HANDSHAKE), HANDSHAKE)
        # The next message is framed, not swallowed as more handshake.
        self.assertEqual(gate.feed(pointer()), b"")
        update = framebuffer()
        self.assertEqual(gate.feed(update), update)

    def test_drops_pointer_key_and_clipboard_when_input_blocked(self):
        gate = self._ready(False)
        self.assertEqual(len(cut_text()), 13)
        self.assertEqual(gate.feed(pointer()), b"")
        self.assertEqual(gate.feed(key_event()), b"")
        self.assertEqual(gate.feed(cut_text()), b"")

    def test_passes_framebuffer_and_encodings_byte_exact(self):
        gate = self._ready(False)
        update = framebuffer()
        chosen = encodings()
        fmt = pixel_format()
        self.assertEqual(len(update), 10)
        self.assertEqual(len(chosen), 4 + 4 * 3)
        self.assertEqual(len(fmt), 20)
        self.assertEqual(gate.feed(update), update)
        self.assertEqual(gate.feed(chosen), chosen)
        self.assertEqual(gate.feed(fmt), fmt)

    def test_split_chunks_are_framed(self):
        gate = self._ready(False)
        update = framebuffer()
        chosen = encodings()
        blob = update + chosen + pointer() + key_event() + cut_text()
        self.assertEqual(_each_byte(gate, blob), update + chosen)
        # A chunk that ends inside a message forwards nothing until it completes.
        gate = self._ready(False)
        self.assertEqual(gate.feed(update[:4]), b"")
        self.assertEqual(gate.feed(update[4:]), update)
        cut = cut_text()
        self.assertEqual(gate.feed(cut[:6]), b"")
        self.assertEqual(gate.feed(cut[6:]), b"")

    def test_allow_input_passes_everything(self):
        gate = self._ready(True)
        blob = (
            pixel_format()
            + encodings()
            + framebuffer()
            + key_event()
            + pointer()
            + cut_text()
        )
        self.assertEqual(gate.feed(blob), blob)
        gate = self._ready(True)
        self.assertEqual(_each_byte(gate, blob), blob)

    def test_flip_allow_input_applies_to_the_next_message(self):
        gate = self._ready(False)
        event = key_event()
        self.assertEqual(gate.feed(event), b"")
        gate.allow_input = True
        self.assertEqual(gate.feed(event), event)
        gate.allow_input = False
        self.assertEqual(gate.feed(pointer()), b"")
        update = framebuffer()
        self.assertEqual(gate.feed(update), update)

    def test_unknown_type_raises(self):
        gate = self._ready(True)
        with self.assertRaises(ValueError):
            gate.feed(bytes([99]))
        gate = self._ready(False)
        with self.assertRaises(ValueError):
            gate.feed(bytes([99, 0, 0, 0]))


if __name__ == "__main__":
    unittest.main()
