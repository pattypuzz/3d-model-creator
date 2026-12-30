"""Conservative, deterministic appearance inference from an existing albedo atlas."""
import hashlib
import io
import json
import struct
import sys

import numpy as np
from PIL import Image, ImageFilter

Image.MAX_IMAGE_PIXELS = 32_000_000
# Full resolution for small atlases; limit derivative detail for mobile assets.
MAX_SIDE = 2048
PROFILES = {
    "leaf": (0.58, 0.08, 0.16),
    "bark": (0.83, 0.08, 0.42),
    "mixed": (0.72, 0.04, 0.12),
}


def png(rgb):
    output = io.BytesIO()
    Image.fromarray(rgb, "RGB").save(output, format="PNG")
    return output.getvalue()


def main():
    profile = sys.argv[1]
    maps = sys.argv[2].split(",")
    baseline, roughness_variation, normal_strength = PROFILES[profile]
    calibration = sys.argv[3] if len(sys.argv) > 3 else ""
    if calibration and (profile != "mixed" or calibration not in {"english-oak", "japanese-laceleaf-maple"}):
        raise ValueError("Unsupported atlas calibration")
    source = sys.stdin.buffer.read(128 * 1024 * 1024 + 1)
    if len(source) > 128 * 1024 * 1024:
        raise ValueError("Source image exceeds 128 MB")
    with Image.open(io.BytesIO(source)) as image:
        if image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("Source atlas exceeds 32 megapixels")
        rgba = image.convert("RGBA")
    source_size = rgba.size
    source_alpha = hashlib.sha256(rgba.getchannel("A").tobytes()).hexdigest()
    rgba.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS)
    pixels = np.asarray(rgba)
    opacity = pixels[:, :, 3]
    luminance = Image.fromarray(pixels[:, :, :3], "RGB").convert("L")
    # Discard broad shadows/light variation. Derive only weak local surface detail.
    smooth = np.asarray(luminance.filter(ImageFilter.GaussianBlur(2)), dtype=np.float32)
    detail = (np.asarray(luminance, dtype=np.float32) - smooth) / 255.0
    # Alpha silhouettes must never become artificial normals or seams. Erode the
    # confident interior, neutralizing generated maps around every transparent boundary.
    confident = Image.fromarray(np.where(opacity >= 250, 255, 0).astype(np.uint8))
    interior = np.asarray(confident.filter(ImageFilter.MinFilter(9))) > 0
    if calibration:
        # The source-hash-locked partition has wood in the left atlas region and
        # foliage to the right. Fade base roughness across a small guard band
        # and suppress normal/roughness detail where the neighborhoods overlap.
        boundary = 0.48 * pixels.shape[1]
        x = np.arange(pixels.shape[1], dtype=np.float32)[None, :] + 0.5
        guard = 8.0
        leaf_mix = np.clip((x - boundary + guard) / (2 * guard), 0, 1)
        bark_r, bark_variation, bark_strength = PROFILES["bark"]
        leaf_r, leaf_variation, leaf_strength = PROFILES["leaf"]
        roughness_baseline = bark_r * (1 - leaf_mix) + leaf_r * leaf_mix
        variation_field = bark_variation * (1 - leaf_mix) + leaf_variation * leaf_mix
        strength_field = bark_strength * (1 - leaf_mix) + leaf_strength * leaf_mix
        interior &= np.abs(x - boundary) >= guard
    else:
        roughness_baseline = baseline
        variation_field = roughness_variation
        strength_field = normal_strength
    normal_bytes = b""
    roughness_bytes = b""
    if "normal" in maps:
        # Center differences use edge padding and the glTF +Y tangent convention.
        padded = np.pad(detail, 1, mode="edge")
        dx = (padded[1:-1, 2:] - padded[1:-1, :-2]) * strength_field
        dy = (padded[2:, 1:-1] - padded[:-2, 1:-1]) * strength_field
        dx = np.where(interior, dx, 0)
        dy = np.where(interior, dy, 0)
        magnitude = np.sqrt(dx * dx + dy * dy + 1)
        vector = np.stack((-dx / magnitude, dy / magnitude, 1 / magnitude), axis=-1)
        normal_bytes = png(np.rint((vector * 0.5 + 0.5) * 255).astype(np.uint8))
    if "roughness" in maps:
        roughness = np.clip(roughness_baseline - np.where(interior, detail, 0) * variation_field * 3, 0.35, 0.95)
        # glTF metallic-roughness packing, linear values; R unused, G roughness, B metallic.
        packed = np.zeros((*opacity.shape, 3), dtype=np.uint8)
        packed[:, :, 0] = 255
        packed[:, :, 1] = np.rint(roughness * 255).astype(np.uint8)
        roughness_bytes = png(packed)
    evidence = json.dumps({
        "method": "local albedo high-pass inference, alpha-interior masking",
        "sourceDimensions": list(source_size), "mapDimensions": list(rgba.size),
        "sourceAlphaSha256": source_alpha, "profileRoughness": baseline,
        "normalStrength": normal_strength if not calibration else None,
        "calibration": {
            "name": calibration, "sourceLocked": True, "foliageStartsAtU": 0.48,
            "guardBandPixels": 8, "woodRoughness": PROFILES["bark"][0],
            "leafRoughness": PROFILES["leaf"][0],
            "woodNormalStrength": PROFILES["bark"][2], "leafNormalStrength": PROFILES["leaf"][2],
        } if calibration else None,
        "alphaBoundaryNeutralized": True,
        "aoGenerated": False,
        "limitations": "Albedo may contain baked illumination. Inferred maps require visual review and cannot measure physical roughness, true surface relief, or occlusion.",
    }).encode()
    sys.stdout.buffer.write(struct.pack("<IIII", len(normal_bytes), len(roughness_bytes), 0, len(evidence)) + normal_bytes + roughness_bytes + evidence)


if __name__ == "__main__":
    main()
