"""Fail-closed input preparation for the exact tested red-maple proposal."""
import hashlib
import json
import math
import shutil
from pathlib import Path

from PIL import Image
import numpy as np

SOURCE_GLBSHA256 = '6f443cf6088c278256f117dcd87ab27b55164f27d5fcf90df10f3ae1da5316bb'
SOURCE_RENDER_SHA256 = 'a9bd2d9b52d14adf514893f8b0f3f7dde7f1c7133d5f17a0dc2255317b17819b'
ASSET_ID = 'eastern-red-maple:model:1'
SOURCE_NAME = 'Maple_Red_Maple_Tree.glb'


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def mask_profile(path, reference):
    image = Image.open(path)
    if reference:
        pixels = np.asarray(image.convert('L')) > 127
    else:
        if image.mode != 'RGBA':
            raise ValueError('The source render must include its original alpha mask')
        pixels = np.asarray(image)[:, :, 3] > 127
    y, x = np.where(pixels)
    if len(y) == 0:
        raise ValueError('Empty plant mask')
    top, bottom = int(y.min()), int(y.max())
    height = bottom - top + 1
    if height < 10:
        raise ValueError('Plant mask is too small for ten row bands')
    widths = []
    for i in range(10):
        band = []
        for k in range(top + int(i * height / 10), top + int((i + 1) * height / 10)):
            occupied = np.flatnonzero(pixels[k])
            band.append((int(occupied[-1] - occupied[0] + 1) / height) if len(occupied) else 0)
        widths.append(float(np.mean(band)))
    return widths


def validate_inputs(source, render, profile, mask, mask_hash):
    if sha(source) != SOURCE_GLBSHA256 or sha(render) != SOURCE_RENDER_SHA256:
        raise ValueError('This experimental fit currently requires the exact tested normalized red-maple GLB and source render')
    if sha(mask) != mask_hash.lower():
        raise ValueError('Reference mask SHA-256 mismatch')
    data = json.loads(profile.read_text())
    for key, measured in [('source', mask_profile(render, False)), ('photo', mask_profile(mask, True))]:
        rows = data[key]['profile']
        if len(rows) != 10:
            raise ValueError('Expected ten top-to-bottom profile bands')
        for i, row in enumerate(rows):
            y = float(row['yNormalized'])
            width = float(row['meanWidthPerHeight'])
            if not math.isfinite(width) or width < 0 or abs(y - (.05 + .1 * i)) > 1e-6:
                raise ValueError('Invalid or unordered profile bands')
            # Legacy Vision profile uses slightly different row rounding. Validate
            # against the supplied actual alpha / reference matte rather than
            # accepting anonymous or inconsistent numerical arrays.
            if abs(width - measured[i]) > .025:
                raise ValueError(f'{key} width profile does not match its supplied image in band {i}')
    return data


def prepare_inputs(source, render, profile, mask, mask_hash, output):
    data = validate_inputs(source, render, profile, mask, mask_hash)
    output.mkdir(parents=True, exist_ok=False)
    copied = {
        'source.glb': source, 'prior-source.png': render,
        'maple-mask-profile.json': profile, 'vision-mask.png': mask,
    }
    for name, path in copied.items():
        shutil.copyfile(path, output / name)
    receipt = {
        'catalogAssetId': ASSET_ID, 'sourceName': SOURCE_NAME,
        'scenario': 'standalone local silhouette-fit proposal; no age or cultivar claim',
        'inputSHA256': {name: sha(output / name) for name in copied},
    }
    (output / 'input-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    return data
