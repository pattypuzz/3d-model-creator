"""Lock an edited material texture to its original source alpha, via a local pipe."""
import hashlib
import io
import json
import struct
import sys
from PIL import Image

Image.MAX_IMAGE_PIXELS = 32_000_000
MAX_BYTES = 128 * 1024 * 1024


def read_image(length):
    if not 0 < length <= MAX_BYTES:
        raise ValueError('Invalid texture size')
    data = sys.stdin.buffer.read(length)
    if len(data) != length:
        raise ValueError('Truncated texture')
    with Image.open(io.BytesIO(data)) as image:
        if image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError('Texture exceeds 32 megapixels')
        return image.convert('RGBA')


def main():
    original_length, edit_length = struct.unpack('<II', sys.stdin.buffer.read(8))
    original = read_image(original_length)
    edit = read_image(edit_length)
    if original.size != edit.size:
        raise ValueError('Edited texture must match the original atlas dimensions exactly')
    alpha = original.getchannel('A')
    # Preserve original color in fully transparent texels and retain alpha exactly.
    nonzero = alpha.point(lambda value: 255 if value else 0)
    combined = Image.composite(edit.convert('RGB'), original.convert('RGB'), nonzero)
    combined.putalpha(alpha)
    target = io.BytesIO()
    combined.save(target, format='PNG', optimize=True)
    png = target.getvalue()
    with Image.open(io.BytesIO(png)) as check:
        if check.getchannel('A').tobytes() != alpha.tobytes():
            raise RuntimeError('Texture alpha changed unexpectedly')
    evidence = json.dumps({
        'dimensions': list(original.size),
        'originalTextureAlphaSha256': hashlib.sha256(alpha.tobytes()).hexdigest(),
        'preservedTextureAlpha': True,
        'preservedFullyTransparentRgb': True,
    }).encode()
    sys.stdout.buffer.write(struct.pack('<II', len(png), len(evidence)) + png + evidence)


if __name__ == '__main__':
    main()
