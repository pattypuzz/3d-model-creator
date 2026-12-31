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


def immediate_alpha_range(alpha, size):
    # Pixel-center mapping to the four source samples that define local support.
    height, width = alpha.shape
    u = (np.arange(size[0]) + 0.5) * width / size[0] - 0.5
    v = (np.arange(size[1]) + 0.5) * height / size[1] - 0.5
    x0 = np.clip(np.floor(u).astype(int), 0, width - 1)
    x1 = np.clip(np.floor(u).astype(int) + 1, 0, width - 1)
    y0 = np.clip(np.floor(v).astype(int), 0, height - 1)
    y1 = np.clip(np.floor(v).astype(int) + 1, 0, height - 1)
    left_top = alpha[y0[:, None], x0[None, :]]
    left_bottom = alpha[y1[:, None], x0[None, :]]
    right_top = alpha[y0[:, None], x1[None, :]]
    right_bottom = alpha[y1[:, None], x1[None, :]]
    return (np.minimum(np.minimum(left_top, left_bottom), np.minimum(right_top, right_bottom)),
            np.maximum(np.maximum(left_top, left_bottom), np.maximum(right_top, right_bottom)))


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

    # Clamp reconstructed alpha to immediate source support. This preserves
    # narrow foliage while preventing ringing from inventing stray opacity or
    # holes in a solid neighborhood; no semantic morphology is generated.
    alpha_min, alpha_max = immediate_alpha_range(alpha, size)
    raw_alpha = resize_channel(alpha, size, Image.Resampling.LANCZOS)
    alpha_scaled = np.clip(raw_alpha, alpha_min, alpha_max)
    alpha_bytes = np.rint(alpha_scaled * 255).astype(np.uint8)
    assert np.all(alpha_bytes[alpha_max == 0] == 0)
    # A rare nonpositive Lanczos denominator can occur near a very thin edge.
    # Fall back to matching monotone color/opacity there.
    alpha_support = resize_channel(alpha, size, Image.Resampling.BILINEAR)
    opaque_interior = alpha_image.point(lambda value: 255 if value == 255 else 0).filter(ImageFilter.MinFilter(7))
    interior = np.asarray(opaque_interior.resize(size, Image.Resampling.NEAREST)) == 255
    interior &= alpha_bytes == 255
    source_rgb = np.asarray(rgb_image, dtype=np.uint8)
    result = np.empty((size[1], size[0], 4), dtype=np.uint8)
    result[:, :, 3] = alpha_bytes
    for channel in range(3):
        premultiplied = srgb_to_linear(source_rgb[:, :, channel].astype(np.float32) / 255) * alpha
        detail = resize_channel(premultiplied, size, Image.Resampling.LANCZOS)
        linear = resize_channel(premultiplied, size, Image.Resampling.BILINEAR)
        np.divide(linear, alpha_support, out=linear, where=alpha_support > 0)
        # Filter premultiplied linear RGB with the same raw Lanczos alpha before
        # clipping the final opacity. Hidden source RGB cannot enter the result.
        np.divide(detail, raw_alpha, out=linear, where=raw_alpha > 1e-5)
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
        'alphaResampling': 'Lanczos clamped to immediate four-source-pixel range', 'edgeResampling': 'linear-light premultiplied Lanczos',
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
