"""Separate encoded optical estimates for the verified two-role maple atlas.

The input maps are the previously calibrated maple PBR estimates, or the same
estimates generated from the exact original atlas. This worker preserves the
albedo itself and writes ordinary glTF tangent-space normal/RM textures.
"""
import io
import json
import struct
import sys

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = 32_000_000
SIZE = (1024, 1024)
# Preserve the previous lighting matrix's compromise near 0.66 on foliage.
# Suppress extreme fine-normal slopes that can read as white sparkle on bark;
# keep more relief on wood than on the comparatively smooth leaf cuticle.
PROFILES = {
    "bark": {"previousRoughness": .86, "targetRoughness": .89, "roughnessVariationGain": .72,
             "minRoughness": .76, "maxRoughness": .98, "normalSlopeGain": .90, "normalSlopeLimit": .52},
    "leaf": {"previousRoughness": .49 + 43 / 255, "targetRoughness": .66,
             "roughnessVariationGain": .85, "minRoughness": .54, "maxRoughness": .78,
             "normalSlopeGain": .80, "normalSlopeLimit": .24},
}


def decode(data, mode):
    if not data.startswith(b'\x89PNG\r\n\x1a\n'):
        raise ValueError('Expected exact embedded PNG maps')
    with Image.open(io.BytesIO(data)) as image:
        if image.size != SIZE:
            raise ValueError('Expected verified 1024px maple atlas dimensions')
        return np.asarray(image.convert(mode))


def png(pixels):
    out = io.BytesIO()
    Image.fromarray(pixels, 'RGB').save(out, format='PNG')
    return out.getvalue()


def stats(normal, roughness, region):
    vector = normal.astype(np.float32) / 127.5 - 1
    tilt = np.degrees(np.arctan2(np.linalg.norm(vector[:, :, :2], axis=-1), vector[:, :, 2]))
    def percentiles(values):
        return {f'p{p}': round(float(np.percentile(values[region], p)), 5) for p in (10, 50, 90, 95)}
    return {"selectedOpaqueTexels": int(np.count_nonzero(region)), "normalTiltDegrees": percentiles(tilt),
            "roughness": percentiles(roughness[:, :, 1] / 255)}


def separate(albedo, normal, roughness):
    if np.any(roughness[:, :, 2]):
        raise ValueError('Expected a dielectric metallic-roughness map')
    vector = normal.astype(np.float32) / 127.5 - 1
    slopes = vector[:, :, :2] / np.maximum(vector[:, :, 2:3], .1)
    magnitude = np.linalg.norm(slopes, axis=-1)
    wood = np.broadcast_to(np.arange(SIZE[0])[None, :] < 492, (SIZE[1], SIZE[0]))
    regions = {"bark": wood, "leaf": ~wood}
    output, evidence = [], {}
    for role, region in regions.items():
        config = PROFILES[role]
        normal_gain = np.minimum(config['normalSlopeGain'], config['normalSlopeLimit'] / np.maximum(magnitude, 1e-6))
        # Original neutral (128,128,255) pixels remain neutral bit-for-bit,
        # including the cutout boundaries. Outside the role, use flat normals.
        local = slopes * normal_gain[:, :, None]
        unit = np.concatenate([local, np.ones((*magnitude.shape, 1), dtype=np.float32)], axis=-1)
        unit /= np.linalg.norm(unit, axis=-1, keepdims=True)
        encoded = np.rint((unit * .5 + .5) * 255).astype(np.uint8)
        encoded[~region | np.all(normal == [128, 128, 255], axis=-1)] = [128, 128, 255]
        rm = np.zeros_like(roughness)
        rm[:, :, 0] = 255
        local_r = config['targetRoughness'] + (roughness[:, :, 1] / 255 - config['previousRoughness']) * config['roughnessVariationGain']
        local_r = np.clip(local_r, config['minRoughness'], config['maxRoughness'])
        rm[:, :, 1] = np.rint(np.where(region, local_r, config['targetRoughness']) * 255).astype(np.uint8)
        selected = region & (albedo[:, :, 3] == 255)
        if not np.any(selected):
            raise ValueError('Empty role atlas region')
        evidence[role] = {"artisticParameters": config, "beforeEncoded": stats(normal, roughness, selected),
                          "afterEncoded": stats(encoded, rm, selected), "metallicChannelZero": True}
        output.extend([png(encoded), png(rm)])
    return output, evidence


def main():
    raw = sys.stdin.buffer.read(32 * 1024 * 1024 + 1)
    if len(raw) < 12 or len(raw) > 32 * 1024 * 1024:
        raise ValueError('Invalid role-map input size')
    lengths = struct.unpack_from('<III', raw)
    if 12 + sum(lengths) != len(raw):
        raise ValueError('Invalid role-map input framing')
    offset = 12
    inputs = []
    for length, mode in zip(lengths, ('RGBA', 'RGB', 'RGB')):
        inputs.append(decode(raw[offset:offset + length], mode))
        offset += length
    maps, evidence = separate(*inputs)
    receipt = json.dumps(evidence).encode()
    fields = maps + [receipt]
    sys.stdout.buffer.write(struct.pack('<IIIII', *(len(field) for field in fields)) + b''.join(fields))


if __name__ == '__main__':
    main()
