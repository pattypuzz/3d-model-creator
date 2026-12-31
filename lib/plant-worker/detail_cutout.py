"""Opt-in local SwinIR x2 RGB restoration, with constrained source opacity."""
import argparse
import hashlib
import io
import json
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageCms, ImageFilter
from scipy.ndimage import distance_transform_edt
from upscale_cutout import upscale
from restore_detail import restore_detail

# Official SwinIR classical DF2K x2 checkpoint, tested against actual local cutouts.
MODEL_SHA256 = '2032ebf8f401dd3ce2fae5f3852117cb72101ec6ed8358faa64c2a3fa09ed4ac'
MODEL_NAME = '001_classicalSR_DF2K_s64w8_SwinIR-M_x2.pth'
MODEL_SOURCE = 'https://github.com/JingyunLiang/SwinIR/releases/download/v0.0/' + MODEL_NAME
LOW_RESOLUTION_SIDE = 512
MINIMUM_SOLID_SUPPORT = .05


def repeated_pixel_grid(pixels):
    """Recognize exact nearest-neighbor replication, never infer a grid from noise."""
    factor = 1
    current = pixels
    while factor < 4 and min(current.shape[:2]) >= 64 and all(side % 2 == 0 for side in current.shape[:2]):
        reduced = current[::2, ::2]
        if not all(np.array_equal(reduced, current[y::2, x::2]) for y, x in ((0, 1), (1, 0), (1, 1))):
            break
        factor *= 2
        current = reduced
    return factor


def opaque_support(base):
    alpha = np.asarray(base.getchannel('A'))
    foreground = int(np.count_nonzero(alpha))
    interior = np.asarray(base.getchannel('A').filter(ImageFilter.MinFilter(7))) == 255
    return interior, float(np.count_nonzero(interior) / foreground) if foreground else 0.0


def reconstruction_plan(source, base):
    factor = repeated_pixel_grid(source)
    _, support = opaque_support(base)
    if support < MINIMUM_SOLID_SUPPORT:
        mode = 'standard-only'
    elif factor > 1 or max(source.shape[:2]) <= LOW_RESOLUTION_SIDE:
        mode = 'pixel-grid' if factor > 1 else 'low-resolution'
    else:
        mode = 'constrained-detail'
    return mode, factor, support


def low_resolution_detail(base, learned):
    """Blend learned RGB only within a three-pixel eroded, fully opaque interior."""
    source = np.asarray(base.convert('RGBA'), dtype=np.uint8)
    interior, support = opaque_support(base)
    result = source.copy()
    if learned is not None:
        if learned.shape != source.shape[:2] + (3,) or not np.all(np.isfinite(learned)):
            raise ValueError('Learned reconstruction did not match the output grid.')
        weight = np.asarray(Image.fromarray(interior.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(1.2)), dtype=np.float32) / 255
        weight *= interior
        rgb = source[..., :3].astype(np.float32) / 255
        result[..., :3] = np.rint(np.clip(rgb + (.65 * weight[..., None]) * (learned - rgb), 0, 1) * 255).astype(np.uint8)
    if not np.array_equal(result[..., 3], source[..., 3]) or not np.array_equal(result[~interior], source[~interior]):
        raise ValueError('Learned reconstruction altered the baseline opacity or protected edges.')
    foreground = source[..., 3] > 0
    delta = result[..., :3].astype(np.int16) - source[..., :3].astype(np.int16)
    magnitude = np.max(np.abs(delta[foreground]), axis=1).astype(np.float32)
    count = int(magnitude.size)
    changed = int(np.count_nonzero(magnitude))
    return Image.fromarray(result, 'RGBA'), {
        'alphaExact': True, 'edgeExact': True, 'dimensions': list(base.size),
        'method': 'Estimated learned RGB, maximum 65% blend inside fully opaque three-pixel eroded foreground',
        'detailIsEstimated': True, 'maximumLearnedRgbBlend': .65, 'solidForegroundFraction': support,
        'changedPixels': changed,
        'detailComparison': {
            'status': 'measurable-detail-change-review-required' if changed else 'pixel-identical-to-baseline',
            'foregroundPixels': count,
            'changedForegroundFraction': changed / count if count else 0.0,
            'foregroundRmsLevelDifference': float(np.sqrt(np.mean(magnitude ** 2))) if count else 0.0,
            'foregroundFractionAtLeastFourLevels': float(np.count_nonzero(magnitude >= 4) / count) if count else 0.0,
            'appearanceImprovement': 'unverified',
        },
    }


def tiled_restore(rgb, weights):
    # Import GPU runtime only after source/model validation. No model downloads.
    import torch
    from spandrel import ModelLoader

    if not torch.backends.mps.is_available():
        raise ValueError('The local detail model requires an available Apple Metal runtime.')
    torch.set_num_threads(2)
    model = ModelLoader(device='cpu').load_from_file(str(weights))
    if model.scale != 2 or model.input_channels != 3 or model.output_channels != 3:
        raise ValueError('The learned model must provide exactly 2× RGB output.')
    model = model.eval().to('mps')
    height, width = rgb.shape[:2]
    result = np.empty((height * 2, width * 2, 3), np.float32)
    # The same overlap and crop as the benchmark. Context pixels do not create
    # new alpha support; output coordinates remain aligned with the source.
    tile, halo = 128, 32
    with torch.inference_mode():
        for y in range(0, height, tile):
            for x in range(0, width, tile):
                y1, x1 = min(height, y + tile), min(width, x + tile)
                sy, sx = max(0, y - halo), max(0, x - halo)
                ey, ex = min(height, y1 + halo), min(width, x1 + halo)
                data = torch.from_numpy(np.ascontiguousarray(rgb[sy:ey, sx:ex].transpose(2, 0, 1)[None])).to('mps')
                restored = model(data).float().cpu().numpy()[0].transpose(1, 2, 0)
                result[y*2:y1*2, x*2:x1*2] = restored[2*(y-sy):2*(y1-sy), 2*(x-sx):2*(x1-sx)]
    if not np.all(np.isfinite(result)):
        raise ValueError('The learned model produced invalid image values.')
    return np.clip(result, 0, 1)


def detail(source, output, weights):
    if not weights.is_file():
        raise ValueError('Install the verified local SwinIR x2 checkpoint first.')
    if hashlib.sha256(weights.read_bytes()).hexdigest() != MODEL_SHA256:
        raise ValueError('The local detail checkpoint does not match its verified SHA-256.')
    with Image.open(source) as image:
        if max(image.size) > 2048:
            raise ValueError('Learned 2× detail supports source images up to 2048 pixels per side.')
        source_pixels = np.asarray(image.convert('RGBA'), dtype=np.uint8)
        source_alpha = source_pixels[..., 3].astype(np.float32) / 255
        colors = image.convert('RGB')
        if image.info.get('icc_profile'):
            colors = ImageCms.profileToProfile(colors, ImageCms.getOpenProfile(io.BytesIO(image.info['icc_profile'])), ImageCms.createProfile('sRGB'), outputMode='RGB')
        rgb = np.array(colors, dtype=np.float32) / 255
    if not np.any(source_alpha >= .1):
        raise ValueError('The plant is too transparent to restore reliable interior RGB detail.')
    baseline_path = output.parent / 'constrained-baseline.png'
    evidence = upscale(source, baseline_path)
    with Image.open(baseline_path) as image:
        base = image.convert('RGBA')
    expected_alpha = np.asarray(base.getchannel('A'))
    mode, factor, support = reconstruction_plan(source_pixels, base)
    if mode == 'pixel-grid':
        rgb = rgb[::factor, ::factor].copy()
        source_alpha = source_alpha[::factor, ::factor]
    # Prevent arbitrary hidden RGB from influencing the learned reconstruction.
    if mode != 'standard-only':
        hidden = source_alpha < .1
        nearest = distance_transform_edt(hidden, return_distances=False, return_indices=True)
        rgb[hidden] = rgb[nearest[0], nearest[1]][hidden]
    start = time.monotonic()
    learned = None
    if mode == 'pixel-grid':
        # Collapse only proven duplicate pixels, then recover the known sample
        # lattice to the requested 2x output. No new alpha support is generated.
        learned = rgb
        for _ in range(factor.bit_length()):
            learned = tiled_restore(learned, weights)
    elif mode != 'standard-only':
        learned = tiled_restore(rgb, weights)
    elapsed = time.monotonic() - start
    if learned is not None and learned.shape != (base.height, base.width, 3):
        raise ValueError('Learned output dimensions do not align with the constrained alpha.')
    # Reject unsupported model stipple, color shifts and edge fringing. Transfer
    # bounded luminance detail only where the resampled source supports it.
    if mode == 'constrained-detail':
        learned_image = Image.fromarray(np.rint(learned * 255).astype(np.uint8), 'RGB')
        result, detail_evidence = restore_detail(base, learned_image)
    else:
        result, detail_evidence = low_resolution_detail(base, learned)
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
    result.save(output, icc_profile=profile)
    with Image.open(output) as image:
        if not np.array_equal(np.asarray(image.getchannel('A')), expected_alpha):
            raise ValueError('Learned detail changed the constrained resampling alpha.')
    return {**evidence,
            'method': {'constrained-detail': 'SwinIR classical local 2x source-supported interior luminance detail',
                       'low-resolution': 'SwinIR 2x with estimated RGB confined to opaque foreground',
                       'pixel-grid': 'SwinIR multistep recovery of an exactly duplicated pixel grid, opaque RGB only',
                       'standard-only': 'Standard resampling; insufficient solid interior for safe learned detail'}[mode],
            'model': MODEL_NAME, 'modelSha256': MODEL_SHA256, 'modelSource': MODEL_SOURCE,
            'generativeDetail': learned is not None, 'detailIsEstimated': True, 'maximumLearnedRgbBlend': .65,
            'learnedRgbMinimumOpacity': 1, 'inferenceSeconds': round(elapsed, 3),
            'reconstructionMode': mode, 'exactPixelGridFactor': factor, 'solidForegroundFraction': support,
            'sourceSupportedDetail': detail_evidence,
            'baselineSha256': hashlib.sha256(baseline_path.read_bytes()).hexdigest(),
            'baselineAlphaPreservedExactly': True, 'sourceSha256': hashlib.sha256(source.read_bytes()).hexdigest()}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('weights', type=Path)
    args = parser.parse_args()
    evidence = detail(args.source, args.output, args.weights)
    (args.output.parent / 'receipt.json').write_text(json.dumps(evidence, indent=2))
