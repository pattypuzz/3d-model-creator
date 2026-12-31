"""Increase transparent cutout resolution with bounded, alpha-aware local filtering."""
import argparse
import hashlib
import io
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageCms, ImageFilter

Image.MAX_IMAGE_PIXELS = 64_000_000
MAX_SIDE = 4096


def srgb_to_linear(value):
    return np.where(value <= 0.04045, value / 12.92, ((value + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(value):
    value = np.clip(value, 0, 1)
    return np.where(value <= 0.0031308, value * 12.92, 1.055 * value ** (1 / 2.4) - 0.055)


def resize_channel(values, size, method):
    return np.array(Image.fromarray(values.astype(np.float32), 'F').resize(size, method), dtype=np.float32)


def upscale(source, output):
    with Image.open(source) as image:
        if image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError('Source image exceeds 64 megapixels.')
        original = image.convert('RGBA')
        alpha_image = original.getchannel('A')
        # Normalize tagged source RGB to sRGB before filtering in linear light.
        rgb_image = original.convert('RGB')
        source_profile = image.info.get('icc_profile')
        if source_profile:
            rgb_image = ImageCms.profileToProfile(rgb_image, ImageCms.getOpenProfile(io.BytesIO(source_profile)), ImageCms.createProfile('sRGB'), outputMode='RGB')
    width, height = original.size
    scale = min(2, MAX_SIDE / max(width, height))
    if scale <= 1:
        raise ValueError('This cutout already reaches the 4096-pixel resolution limit.')
    size = (round(width * scale), round(height * scale))
    alpha = np.asarray(alpha_image, dtype=np.float32) / 255
    if not np.any(alpha < 1) or not np.any(alpha > 0):
        raise ValueError('Choose a cutout with a visible plant and transparent background.')

    # Lanczos better preserves the sharpness of thin foliage. Limit its lobes
    # to monotone bilinear support, clamping fully transparent/opaque regions
    # so ringing cannot create stray alpha or holes in solid regions.
    alpha_support = resize_channel(alpha, size, Image.Resampling.BILINEAR)
    alpha_scaled = np.clip(resize_channel(alpha, size, Image.Resampling.LANCZOS), 0, 1)
    alpha_scaled[alpha_support <= 0] = 0
    alpha_scaled[alpha_support >= 1] = 1
    alpha_bytes = np.rint(alpha_scaled * 255).astype(np.uint8)
    opaque_interior = alpha_image.point(lambda value: 255 if value == 255 else 0).filter(ImageFilter.MinFilter(7))
    interior = np.asarray(opaque_interior.resize(size, Image.Resampling.NEAREST)) == 255
    interior &= alpha_bytes == 255
    source_rgb = np.asarray(rgb_image, dtype=np.uint8)
    result = np.empty((size[1], size[0], 4), dtype=np.uint8)
    result[:, :, 3] = alpha_bytes
    for channel in range(3):
        premultiplied = srgb_to_linear(source_rgb[:, :, channel].astype(np.float32) / 255) * alpha
        linear = resize_channel(premultiplied, size, Image.Resampling.BILINEAR)
        
        # Monotone, matching premultiplied RGB interpolation protects color at
        # translucent edges from negative Lanczos lobes and hidden padding.
        np.divide(linear, alpha_support, out=linear, where=alpha_support > 0)
        # Lanczos preserves more existing spatial detail within solid foliage and
        # bark. Eroded interior support keeps its lobes away from alpha edges.
        detail = resize_channel(premultiplied, size, Image.Resampling.LANCZOS)
        linear[interior] = detail[interior]
        result[:, :, channel] = np.rint(linear_to_srgb(linear) * 255).astype(np.uint8)
    result[alpha_bytes == 0, :3] = 0

    # Small bounded luminance-only sharpening within solid source support.
    # No new pixels or relief are synthesized; saturated/near-black colors clip
    # the signed residual uniformly, retaining the existing channel differences.
    before = result[:, :, :3].copy()
    luma = before.astype(np.float32) @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
    blurred = np.asarray(Image.fromarray(np.rint(luma).astype(np.uint8), 'L').filter(ImageFilter.GaussianBlur(1.2)), dtype=np.float32)
    residual = np.clip(np.rint((luma - blurred) * 0.45), -8, 8).astype(np.int16)
    residual[~interior] = 0
    residual = np.clip(residual, -before.min(axis=2).astype(np.int16), 255 - before.max(axis=2).astype(np.int16))
    result[:, :, :3] = (before.astype(np.int16) + residual[:, :, None]).astype(np.uint8)
    assert np.array_equal(result[:, :, 3], alpha_bytes)
    assert np.array_equal(result[~interior, :3], before[~interior])
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
    Image.fromarray(result, 'RGBA').save(output, icc_profile=profile)
    # Verify the encoded candidate's alpha and dimensions, not just the array.
    with Image.open(output) as candidate:
        if candidate.size != size or not np.array_equal(np.asarray(candidate.getchannel('A')), alpha_bytes):
            raise ValueError('Encoded cutout opacity verification failed.')
    return {
        'method': 'Local alpha-aware resampling with bounded interior sharpening',
        'sourceDimensions': [width, height], 'dimensions': list(size), 'scale': size[0] / width,
        'alphaExact': False, 'scaledAlphaExact': True,
        'alphaResampling': 'Lanczos clamped to monotone bilinear support', 'edgeResampling': 'linear-light premultiplied bilinear',
        'sourceAlphaSha256': hashlib.sha256(alpha_image.tobytes()).hexdigest(),
        'candidateAlphaSha256': hashlib.sha256(alpha_bytes.tobytes()).hexdigest(),
        'sourceOpacityMean': float(alpha.mean()), 'candidateOpacityMean': float(alpha_bytes.mean() / 255),
        'interiorPixelsSharpened': int(np.count_nonzero(residual)), 'maximumInteriorAdjustment': int(np.abs(residual).max()),
        'generativeDetail': False, 'sourceColorProfileConverted': bool(source_profile),
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    evidence = upscale(args.source, args.output)
    (args.output.parent / 'receipt.json').write_text(json.dumps(evidence, indent=2))
