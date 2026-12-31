"""Opt-in local SwinIR x2 RGB restoration, with constrained source opacity."""
import argparse
import hashlib
import io
import json
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageCms
from scipy.ndimage import distance_transform_edt
from upscale_cutout import upscale

# Official SwinIR classical DF2K x2 checkpoint, tested against actual local cutouts.
MODEL_SHA256 = '2032ebf8f401dd3ce2fae5f3852117cb72101ec6ed8358faa64c2a3fa09ed4ac'
MODEL_NAME = '001_classicalSR_DF2K_s64w8_SwinIR-M_x2.pth'
MODEL_SOURCE = 'https://github.com/JingyunLiang/SwinIR/releases/download/v0.0/' + MODEL_NAME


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
        source_alpha = np.asarray(image.convert('RGBA').getchannel('A'), dtype=np.float32) / 255
        colors = image.convert('RGB')
        if image.info.get('icc_profile'):
            colors = ImageCms.profileToProfile(colors, ImageCms.getOpenProfile(io.BytesIO(image.info['icc_profile'])), ImageCms.createProfile('sRGB'), outputMode='RGB')
        rgb = np.array(colors, dtype=np.float32) / 255
    if not np.any(source_alpha >= .1):
        raise ValueError('The plant is too transparent to restore reliable interior RGB detail.')
    # Prevent arbitrary hidden RGB from influencing the learned RGB reconstruction.
    hidden = source_alpha < .1
    nearest = distance_transform_edt(hidden, return_distances=False, return_indices=True)
    rgb[hidden] = rgb[nearest[0], nearest[1]][hidden]
    baseline_path = output.parent / 'constrained-baseline.png'
    evidence = upscale(source, baseline_path)
    with Image.open(baseline_path) as image:
        base = np.array(image.convert('RGBA'), dtype=np.float32) / 255
    alpha = base[:, :, 3]
    start = time.monotonic()
    learned = tiled_restore(rgb, weights)
    elapsed = time.monotonic() - start
    if learned.shape != base[:, :, :3].shape:
        raise ValueError('Learned output dimensions do not align with the constrained alpha.')
    # Exactly the benchmark's 65% soft-opacity blend: no learned RGB where
    # final alpha <= 0.7, and no learned effect on opacity at any pixel.
    blend = .65 * np.clip((alpha - .7) / .3, 0, 1)
    result = base.copy()
    result[:, :, :3] = np.clip(base[:, :, :3] + blend[:, :, None] * (learned - base[:, :, :3]), 0, 1)
    pixels = np.rint(result * 255).astype(np.uint8)
    expected_alpha = np.rint(alpha * 255).astype(np.uint8)
    pixels[expected_alpha == 0, :3] = 0
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
    Image.fromarray(pixels, 'RGBA').save(output, icc_profile=profile)
    with Image.open(output) as image:
        if not np.array_equal(np.asarray(image.getchannel('A')), expected_alpha):
            raise ValueError('Learned detail changed the constrained resampling alpha.')
    return {**evidence,
            'method': 'SwinIR classical local 2x RGB restoration with constrained source opacity and bounded blending',
            'model': MODEL_NAME, 'modelSha256': MODEL_SHA256, 'modelSource': MODEL_SOURCE,
            'generativeDetail': True, 'detailIsEstimated': True, 'maximumLearnedRgbBlend': .65,
            'learnedRgbMinimumOpacity': .7, 'inferenceSeconds': round(elapsed, 3),
            'baselineAlphaPreservedExactly': True, 'sourceSha256': hashlib.sha256(source.read_bytes()).hexdigest()}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('weights', type=Path)
    args = parser.parse_args()
    evidence = detail(args.source, args.output, args.weights)
    (args.output.parent / 'receipt.json').write_text(json.dumps(evidence, indent=2))
