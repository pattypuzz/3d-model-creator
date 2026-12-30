"""Validate a user-provided linear PBR atlas and encode its RGB data losslessly."""
import io
import struct
import sys

from PIL import Image

Image.MAX_IMAGE_PIXELS = 32_000_000
MAX_BYTES = 128 * 1024 * 1024

def main():
    raw = sys.stdin.buffer.read(MAX_BYTES + 1)
    if not raw or len(raw) > MAX_BYTES:
        raise ValueError("Map must be under 128 MB")
    width, height = map(int, sys.argv[1:3])
    with Image.open(io.BytesIO(raw)) as map_image:
        if map_image.format not in {"PNG", "JPEG"} or map_image.size != (width, height):
            raise ValueError("Map must be PNG or JPEG with the exact source atlas dimensions")
        if map_image.width * map_image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("Map exceeds 32 megapixels")
        if map_image.mode not in {"RGB", "RGBA", "L", "LA", "P"}:
            raise ValueError("Map must use supported 8-bit image channels")
        if sys.argv[3] != "occlusion" and map_image.mode not in {"RGB", "RGBA"}:
            raise ValueError("Normal and packed metallic-roughness maps require explicit RGB channels")
        image = map_image.convert("RGB")
        image.info.clear()  # Data channels are linear, so no color-profile conversion or metadata.
        target = io.BytesIO()
        image.save(target, format="PNG")
    result = target.getvalue()
    if len(result) > MAX_BYTES:
        raise ValueError("Encoded map exceeds 128 MB")
    sys.stdout.buffer.write(struct.pack("<I", len(result)) + result)

if __name__ == "__main__":
    main()
