"""Advisory earthy-base screen plus precise operator-selected alpha removal."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

Image.MAX_IMAGE_PIXELS = 32_000_000


def load_rgba(path):
    with Image.open(path) as image:
        if image.format != 'PNG' or image.mode != 'RGBA' or image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError('Base review requires an RGBA PNG under 32 megapixels.')
        return np.asarray(image).copy(), image.info.get('icc_profile')


def audit(pixels):
    fg = pixels[:, :, 3] >= 128
    yy, xx = np.where(fg)
    if not len(yy) or fg.all():
        raise ValueError('Base review requires visible plant pixels and transparency.')
    x0, x1, y0, y1 = int(xx.min()), int(xx.max()), int(yy.min()), int(yy.max())
    width, height = x1 - x0 + 1, y1 - y0 + 1
    r, g, b = pixels[:, :, :3].astype(np.float32).transpose(2, 0, 1) / 255
    # Broad persistent earthy-colored material at the very bottom is suspicious.
    # A narrow brown trunk and isolated brown stems are deliberately excluded.
    earthly = fg & (r > g * 1.04) & (g > b * 1.03) & ((r - b) > .035)
    start = y0 + int(.8 * height)
    row_share = earthly[start:y1 + 1].sum(axis=1) / width
    bottom = fg[start:y1 + 1]
    earthy_fraction = float(earthly[start:y1 + 1].sum() / max(1, bottom.sum()))
    broad = row_share >= .15
    longest = run = 0
    for row in broad:
        run = run + 1 if row else 0
        longest = max(longest, run)
    risk = bool(earthy_fraction >= .30 and longest >= max(3, .04 * height))
    return {'schema': 1, 'method': 'broad persistent earthy base screen', 'status': 'base-risk' if risk else 'needs-human-review',
            'foregroundBounds': [x0, y0, x1, y1], 'bottomBandStart': start,
            'earthyForegroundFraction': earthy_fraction, 'longestBroadEarthyRowFraction': longest / height,
            'maxEarthyRowWidthFraction': float(row_share.max(initial=0)),
            'note': 'An earthy-color screen is a risk check, not botanical or clean-base proof. Inspect roots, soil, supports, shadows and the natural crown.'}


def remove_polygon(pixels, polygons):
    height, width = pixels.shape[:2]
    prior = audit(pixels)
    _, top, _, bottom = prior['foregroundBounds']
    # Limit the operation to the bottom 45% of actual visible plant height.
    min_y = top + .55 * (bottom - top + 1)
    if not isinstance(polygons, list) or not 1 <= len(polygons) <= 8:
        raise ValueError('Trace one to eight small base regions.')
    # Supersample only the selected base region, with a BOX filter that does not
    # ring past the selection. Exact RGB and all unselected alpha stay unchanged.
    scale = 2
    mask = Image.new('L', (width * scale, height * scale))
    draw = ImageDraw.Draw(mask)
    for polygon in polygons:
        if not isinstance(polygon, list) or not 3 <= len(polygon) <= 128:
            raise ValueError('Trace three or more points around the unwanted base.')
        points = []
        for point in polygon:
            if not isinstance(point, list) or len(point) != 2 or not all(isinstance(x, (int, float)) and np.isfinite(x) and 0 <= x <= 1 for x in point):
                raise ValueError('Invalid selection coordinates.')
            x, y = point[0] * (width - 1), point[1] * (height - 1)
            if y < min_y:
                raise ValueError('Base cleanup is limited to the bottom 45% of the plant.')
            points.append((round(x * scale), round(y * scale)))
        draw.polygon(points, fill=255)
    selection = np.asarray(mask.resize((width, height), Image.Resampling.BOX), dtype=np.uint16)
    old_alpha = pixels[:, :, 3].astype(np.uint16)
    alpha = ((old_alpha * (255 - selection) + 127) // 255).astype(np.uint8)
    removed = int(old_alpha.sum(dtype=np.uint64) - alpha.sum(dtype=np.uint64))
    if removed < 255 or removed > old_alpha.sum(dtype=np.uint64) * .20:
        raise ValueError('Selection must remove visible base pixels without removing over 20% of plant opacity.')
    result = pixels.copy()
    result[:, :, 3] = alpha
    assert np.array_equal(pixels[:, :, :3], result[:, :, :3])
    assert np.array_equal(pixels[selection == 0], result[selection == 0])
    assert np.all(alpha <= pixels[:, :, 3])
    return result, {'removedOpacityEquivalentPixels': removed / 255,
                    'changedAlphaPixels': int(np.count_nonzero(alpha != pixels[:, :, 3])),
                    'removedOpacityFraction': removed / int(old_alpha.sum(dtype=np.uint64)),
                    'rgbPreservedExactly': True, 'outsideSelectionPreservedExactly': True,
                    'auditBefore': prior, 'auditAfter': audit(result)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source', type=Path)
    parser.add_argument('--selection', type=Path)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    pixels, icc = load_rgba(args.source)
    if args.selection:
        if not args.output:
            raise ValueError('Candidate output is required.')
        polygons = json.loads(args.selection.read_text())
        candidate, evidence = remove_polygon(pixels, polygons)
        Image.fromarray(candidate, 'RGBA').save(args.output, icc_profile=icc)
        encoded, _ = load_rgba(args.output)
        assert np.array_equal(encoded, candidate)
    else:
        evidence = audit(pixels)
    print(json.dumps(evidence))
