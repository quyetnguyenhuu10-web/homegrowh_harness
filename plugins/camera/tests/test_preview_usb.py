"""Checks for the UART LCD-frame protocol without physical hardware."""
from importlib import util
from pathlib import Path
import struct
import unittest
import zlib

path = Path(__file__).resolve().parents[1] / "scripts" / "preview-usb.py"
spec = util.spec_from_file_location("hh_preview_usb", path)
module = util.module_from_spec(spec)
spec.loader.exec_module(module)


def frame(sequence=8, corrupt=False):
    pixels = bytes(range(256)) * (module.FRAME_BYTES // 256)
    checksum = zlib.adler32(pixels)
    if corrupt:
        checksum ^= 0x1000
    header = module.MAGIC + struct.pack(
        "<IHHII", len(pixels), module.SCREEN_WIDTH,
        module.SCREEN_HEIGHT, sequence, checksum,
    )
    return header + pixels, pixels


class FrameParserTests(unittest.TestCase):
    def test_framing_and_partial_usb_reads(self):
        binary, pixels = frame()
        parser = module.FrameParser()
        found = []
        data = b"[WiFi] Connected\r\n" + binary + b"[CAM] ready\r\n"
        for index in range(0, len(data), 43):
            found.extend(parser.feed(data[index:index + 43]))
        self.assertEqual(found, [(8, 160, 120, pixels)])

    def test_reject_corrupt_frame_and_resync(self):
        bad, _ = frame(9, corrupt=True)
        good, pixels = frame(10)
        parser = module.FrameParser()
        found = parser.feed(bad + b"uart diagnostic text\n" + good)
        self.assertEqual(found, [(10, 160, 120, pixels)])

    def test_reject_unbounded_length(self):
        broken = module.MAGIC + struct.pack("<IHHII", 0xFFFFFFFF, 160, 120, 2, 0)
        valid, pixels = frame(3)
        parser = module.FrameParser()
        self.assertEqual(parser.feed(broken + valid), [(3, 160, 120, pixels)])


if __name__ == "__main__":
    unittest.main()
