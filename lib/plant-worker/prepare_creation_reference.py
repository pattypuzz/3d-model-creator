"""Prepare a complete, undistorted catalog plant photo for local reference conditioning."""
from pathlib import Path
import sys
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 64_000_000
source, destination, size = Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3])
if size not in (1024, 1536):
    raise ValueError('Unsupported reference size')
with Image.open(source) as raw:
    if raw.width * raw.height > Image.MAX_IMAGE_PIXELS:
        raise ValueError('Reference exceeds 64 megapixels')
    image = ImageOps.exif_transpose(raw).convert('RGBA')
# Preserve the original full-frame cutout and its proportions; the model sees
# a true white photographic reference, not opaque RGB from transparent padding.
reference = ImageOps.contain(image, (round(size*.92), round(size*.92)), Image.Resampling.LANCZOS)
canvas = Image.new('RGBA', (size,size), 'white')
canvas.alpha_composite(reference, ((size-reference.width)//2,(size-reference.height)//2))
canvas.convert('RGB').save(destination, format='PNG')
