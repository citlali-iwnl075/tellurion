"""Check that the packaged launcher icons and splash look like the reviewed Tellurion artwork.

Compares the picture (size and a 16x16 grid of average colours), not the file bytes: the same artwork
is compressed differently on Windows and Linux. `--write` prints a new reference for a reviewed APK.
"""
import json
from pathlib import Path
import struct
import sys
from zipfile import ZipFile
import zlib

GRID = 16
MAX_MEAN = 2.0   # average difference per channel, 0-255
MAX_CELL = 24    # worst single grid value


def pixels(png):
    """Decode a non-interlaced PNG to rows of (r, g, b, a) values."""
    if png[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    at, data, palette, alpha = 8, b"", b"", b""
    while at < len(png):
        size, kind = struct.unpack(">I4s", png[at:at + 8])
        body = png[at + 8:at + 8 + size]
        at += size + 12
        if kind == b"IHDR":
            width, height, depth, color, _, _, interlace = struct.unpack(">IIBBBBB", body)
        elif kind == b"PLTE":
            palette = body
        elif kind == b"tRNS":
            alpha = body
        elif kind == b"IDAT":
            data += body
    if interlace or depth == 16:
        raise ValueError("unsupported PNG")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color]
    stride, step = (width * channels * depth + 7) // 8, max(1, channels * depth // 8)
    raw, last, rows = zlib.decompress(data), bytearray(stride), []
    for y in range(height):
        start = y * (stride + 1)
        kind, line = raw[start], bytearray(raw[start + 1:start + 1 + stride])
        for i in range(stride):
            left = line[i - step] if i >= step else 0
            up, corner = last[i], last[i - step] if i >= step else 0
            if kind == 1:
                add = left
            elif kind == 2:
                add = up
            elif kind == 3:
                add = (left + up) // 2
            elif kind == 4:
                p = left + up - corner
                a, b, c = abs(p - left), abs(p - up), abs(p - corner)
                add = left if a <= b and a <= c else up if b <= c else corner
            else:
                add = 0
            line[i] = (line[i] + add) & 255
        last = line
        if depth < 8:
            mask = (1 << depth) - 1
            line = [line[x * depth // 8] >> (8 - depth - x * depth % 8) & mask for x in range(width)]
            if color == 0:
                line = [v * 255 // mask for v in line]
        row = []
        for x in range(width):
            v = line[x * channels:x * channels + channels]
            if color == 3:
                n = v[0]
                row.append((*palette[n * 3:n * 3 + 3], alpha[n] if n < len(alpha) else 255))
            elif color in (0, 4):
                row.append((v[0], v[0], v[0], v[1] if color == 4 else 255))
            else:
                row.append((*v[:3], v[3] if color == 6 else 255))
        rows.append(row)
    return rows


def picture(png):
    rows = pixels(png)
    height, width = len(rows), len(rows[0])
    grid = []
    for gy in range(GRID):
        for gx in range(GRID):
            total, count = [0, 0, 0, 0], 0
            for row in rows[gy * height // GRID:(gy + 1) * height // GRID]:
                for r, g, b, a in row[gx * width // GRID:(gx + 1) * width // GRID]:
                    # Weight by alpha, so the colour stored under transparent pixels does not matter.
                    total[0] += r * a // 255
                    total[1] += g * a // 255
                    total[2] += b * a // 255
                    total[3] += a
                    count += 1
            grid += [round(v / count) for v in total]
    return {"size": [width, height], "grid": bytes(grid).hex()}


def problem(actual, wanted):
    if actual["size"] != wanted["size"]:
        return f"size {actual['size']}, expected {wanted['size']}"
    diff = [abs(a - b) for a, b in zip(bytes.fromhex(actual["grid"]), bytes.fromhex(wanted["grid"]))]
    mean = sum(diff) / len(diff)
    if mean > MAX_MEAN or max(diff) > MAX_CELL:
        return f"different picture (mean {mean:.1f}, worst {max(diff)})"
    return None


def main(args):
    reference = Path(__file__).with_name("android-brand.json")
    expected = json.loads(reference.read_text())
    with ZipFile(args[-1]) as apk:
        names = apk.namelist()
        if args[0] == "--write":
            print(json.dumps({name: picture(apk.read(name)) for name in expected}, indent=2))
            return
        wrong = []
        for name, wanted in expected.items():
            found = names.count(name)
            why = f"found {found} times" if found != 1 else problem(picture(apk.read(name)), wanted)
            if why:
                wrong.append(f"{name}: {why}")
    if wrong:
        sys.exit("Unexpected Android branding. Run @capacitor/assets before Gradle.\n" + "\n".join(wrong))
    print(f"Tellurion APK branding OK ({len(expected)} resources)")


if __name__ == "__main__":
    main(sys.argv[1:])
