"""Local alpha-safe PBR inference with calibrated botanical atlas regions."""
import hashlib
import io
import json
import struct
import sys

import numpy as np
from PIL import Image, ImageFilter

Image.MAX_IMAGE_PIXELS = 32_000_000
MAX_SIDE = 2048
FERN_SOURCE = "7685319cf74b29f36c413e9a6ffbdff09903ccfbbf52349c0765a6016aab8d63"
FERN_ATLAS = "b337286c12121f7e9cf790a326598214af396231626c89efe4fc1fc3e1b2f804"
TREE_ATLASES = {
    "english-oak": "6d3edea8496898fc18ce25fbeca2453e70263f62bf24e3420f40c076dc1d2bed",
    "japanese-laceleaf-maple": "70c6002189b6a44bb68cf077424415d9fd2c5a091321b62976e18ac8efe7ab95",
}

# Roughness baseline, roughness-detail amplitude, p95 tangent-gradient target.
# Leaf waxy cuticle and modest midrib relief; dry fibrous fern base uses more relief.
PROFILES = {
    "leaf": (0.56, 0.055, 0.13),
    "bark": (0.86, 0.075, 0.33),
    "mixed": (0.72, 0.04, 0.10),
}
# Stronger detail for the exact maple atlas only. The values are reviewable
# artistic estimates derived from the photographed texture, not measurements.
MAPLE_PROFILES = {
    "bark": (0.86, 0.12, 0.56, 0.80, 0.18),
    "leaf": (0.49, 0.10, 0.32, 0.55, 0.15),
}
# The native lighting matrix compared exact V3 texture controls under four
# photographed HDRIs and three directional light rigs. Shifting the foliage
# roughness channel by 43/255 preserves the tested microvariation exactly,
# while reducing concentrated pale highlights. Bark and other maps are unchanged.
MAPLE_LEAF_ROUGHNESS_SHIFT = 43


def png(rgb, mode="RGB"):
    output = io.BytesIO()
    Image.fromarray(rgb, mode).save(output, format="PNG")
    return output.getvalue()


def robust_scale(field, region, percentile, floor):
    values = np.abs(field[region])
    return max(float(np.percentile(values, percentile)), floor) if values.size else floor


def gradient(detail):
    padded = np.pad(detail, 1, mode="edge")
    return ((padded[1:-1, 2:] - padded[1:-1, :-2]) * 0.5,
            (padded[2:, 1:-1] - padded[:-2, 1:-1]) * 0.5)


def corrected_albedo(rgba, detail_gain=None):
    # A bounded tonal correction is illustrative: one photograph cannot distinguish
    # pigment from illumination. Keep all alpha and transparent-edge RGB exactly.
    pixels = np.array(rgba)
    alpha = np.asarray(rgba.getchannel("A"))
    solid = Image.fromarray(np.where(alpha == 255, 255, 0).astype(np.uint8))
    weight = np.asarray(solid.filter(ImageFilter.MinFilter(9)).filter(ImageFilter.GaussianBlur(2)), dtype=np.float32) / 255
    weight[alpha != 255] = 0
    luminance = np.asarray(rgba.convert("L"), dtype=np.float32) / 255
    gain = 1 + weight * np.clip((0.45 - luminance) * 0.35, -0.10, 0.15)
    if detail_gain is not None:
        gain += detail_gain
    pixels[:, :, :3] = np.rint(np.clip(pixels[:, :, :3] * gain[:, :, None], 0, 255)).astype(np.uint8)
    if not np.array_equal(pixels[:, :, 3], alpha):
        raise ValueError("Albedo alpha changed")
    return png(pixels, "RGBA")


def masked_blur(luminance, mask, radius):
    """Smooth only samples in the same opaque atlas region, ignoring cutout padding."""
    numerator = Image.fromarray(np.rint(luminance * mask * 255).astype(np.uint8))
    denominator = Image.fromarray(mask.astype(np.uint8) * 255)
    smooth = np.asarray(numerator.filter(ImageFilter.GaussianBlur(radius)), dtype=np.float32)
    weight = np.asarray(denominator.filter(ImageFilter.GaussianBlur(radius)), dtype=np.float32)
    return np.divide(smooth, weight, out=luminance.copy(), where=weight > 8)


def maple_relief(pixels, region, seam_guard):
    opacity = pixels[:, :, 3] == 255
    mask = region & opacity
    luminance = np.asarray(Image.fromarray(pixels[:, :, :3], "RGB").convert("L"), dtype=np.float32) / 255
    fine = masked_blur(luminance, mask, 0.7)
    middle = masked_blur(luminance, mask, 2.5)
    broad = masked_blur(luminance, mask, 8)
    # Combine visible grain and venation at two scales. No patterns are painted
    # across the leaf silhouette or invented in the empty atlas regions.
    detail = (fine - middle) + 0.75 * (middle - broad)
    confident = np.asarray(Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.MinFilter(5))) > 0
    guard = confident & seam_guard
    weight = np.asarray(Image.fromarray(guard.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(1)), dtype=np.float32) / 255
    weight[~guard] = 0
    return detail, guard, weight


def main():
    profile = sys.argv[1]
    maps = sys.argv[2].split(",")
    calibration = sys.argv[3] if len(sys.argv) > 3 else ""
    if profile not in PROFILES or any(item not in {"normal", "roughness", "albedo"} for item in maps):
        raise ValueError("Unsupported profile or maps")
    source = sys.stdin.buffer.read(128 * 1024 * 1024 + 1)
    if len(source) > 128 * 1024 * 1024:
        raise ValueError("Source image exceeds 128 MB")
    source_hash = hashlib.sha256(source).hexdigest()
    fern = source_hash == FERN_ATLAS and profile == "mixed"
    tree = profile == "mixed" and TREE_ATLASES.get(calibration) == source_hash
    maple = tree and calibration == "japanese-laceleaf-maple"
    if calibration and not ((calibration == "bird-nest-fern" and fern) or tree):
        raise ValueError("Calibration requires the exact source atlas and mixed profile")
    with Image.open(io.BytesIO(source)) as image:
        if image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("Source atlas exceeds 32 megapixels")
        rgba = image.convert("RGBA")
    source_size = rgba.size
    source_alpha = hashlib.sha256(rgba.getchannel("A").tobytes()).hexdigest()
    albedo_bytes = corrected_albedo(rgba) if "albedo" in maps and not maple else b""
    rgba.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS)

    pixels = np.asarray(rgba)
    height, width = pixels.shape[:2]
    opaque = pixels[:, :, 3] >= 250
    # High-pass filtering extends ~3 radii; keep 12 px opaque interior plus
    # neutral flat normals around leaf cutouts and tile edges.
    interior = np.asarray(Image.fromarray(np.where(opaque, 255, 0).astype(np.uint8)).filter(ImageFilter.MinFilter(25))) > 0
    luminance = Image.fromarray(pixels[:, :, :3], "RGB").convert("L")
    fine = np.asarray(luminance.filter(ImageFilter.GaussianBlur(0.8)), dtype=np.float32) / 255.0
    broad = np.asarray(luminance.filter(ImageFilter.GaussianBlur(4.0)), dtype=np.float32) / 255.0
    detail = fine - broad
    dx, dy = gradient(detail)
    gradient_magnitude = np.hypot(dx, dy)

    profiles = [(profile, np.ones((height, width), dtype=bool))]
    partition = None
    if fern:
        # Image-coordinate axes: U grows right, V-image grows downward.
        # The two photographed fibrous-base tiles occupy the left 44% above 82%.
        x = np.arange(width, dtype=np.float32)[None, :] + 0.5
        y = np.arange(height, dtype=np.float32)[:, None] + 0.5
        u_boundary, y_boundary = 0.44 * width, 0.82 * height
        base_tile = (x < u_boundary) & (y < y_boundary)
        seam = ((np.abs(x - u_boundary) < 8) & (y < y_boundary + 8)) | ((np.abs(y - y_boundary) < 8) & (x < u_boundary + 8))
        interior &= ~seam
        profiles = [("bark", base_tile), ("leaf", ~base_tile)]
        partition = {"atlasSha256": source_hash, "expectedSourceGlbSha256": FERN_SOURCE,
                     "name": "bird-nest-fern", "baseTileUUpper": 0.44,
                     "baseTileImageYUpper": 0.82, "partitionGuardPixels": 8,
                     "reference": "Fern reference viewed for waxy fronds and fibrous base; reference pixels not incorporated."}

    elif tree:
        x = np.arange(width, dtype=np.float32)[None, :] + 0.5
        boundary = 0.48 * width
        wood = np.broadcast_to(x < boundary, (height, width))
        interior &= np.abs(x - boundary) >= 8
        profiles = [("bark", wood), ("leaf", ~wood)]
        partition = {"atlasSha256": source_hash, "name": calibration,
                     "foliageStartsAtU": 0.48, "partitionGuardPixels": 8}

    baseline = np.full((height, width), PROFILES[profile][0], dtype=np.float32)
    detail_modifier = np.zeros((height, width), dtype=np.float32)
    normal_dx = np.zeros((height, width), dtype=np.float32)
    normal_dy = np.zeros((height, width), dtype=np.float32)
    albedo_detail = np.zeros((height, width), dtype=np.float32) if maple else None
    quality = {}
    for name, region in profiles:
        if maple:
            base_r, amount, gradient_target, tangent_limit, albedo_amount = MAPLE_PROFILES[name]
            detail, mask, edge_weight = maple_relief(pixels, region, np.abs(x - boundary) >= 8)
            dx, dy = gradient(detail)
            gradient_magnitude = np.hypot(dx, dy)
        else:
            base_r, amount, gradient_target = PROFILES[name]
            tangent_limit = 0.50
            mask = region & interior
            edge_weight = np.ones((height, width), dtype=np.float32)
        baseline[region] = base_r
        detail_scale = robust_scale(detail, mask, 90, 2 / 255)
        gradient_scale = robust_scale(gradient_magnitude, mask, 95, 0.75 / 255)
        relative_detail = np.clip(detail[mask] / detail_scale, -1, 1) * edge_weight[mask]
        detail_modifier[mask] = relative_detail * amount
        if maple:
            albedo_detail[mask] = relative_detail * albedo_amount
        gain = gradient_target / gradient_scale
        # Clip tangent magnitude, preventing outlier high contrast or baked shadows
        # from creating aggressive, implausible normals.
        local_magnitude = gradient_magnitude[mask] * gain
        clipping = np.minimum(1, tangent_limit / np.maximum(local_magnitude, 1e-7)) * edge_weight[mask]
        normal_dx[mask] = dx[mask] * gain * clipping
        normal_dy[mask] = dy[mask] * gain * clipping
        quality[name] = {"roughnessBaseline": base_r, "roughnessVariationBound": amount,
                         "gradientScaleP95": gradient_scale, "gradientTargetP95": gradient_target,
                         "selectedTexels": int(np.count_nonzero(mask)), "normalTangentLimit": tangent_limit}

    if maple and "albedo" in maps:
        if rgba.size != source_size:
            raise ValueError("Maple detail requires the exact full-resolution atlas")
        albedo_bytes = corrected_albedo(rgba, albedo_detail)

    normal_bytes, roughness_bytes = b"", b""
    if "normal" in maps:
        magnitude = np.sqrt(1 + normal_dx * normal_dx + normal_dy * normal_dy)
        vector = np.stack((-normal_dx / magnitude, normal_dy / magnitude, 1 / magnitude), axis=-1)
        normal_bytes = png(np.rint((vector * 0.5 + 0.5) * 255).astype(np.uint8))
    if "roughness" in maps:
        roughness = np.clip(baseline - detail_modifier, 0.35, 0.95)
        packed = np.zeros((height, width, 3), dtype=np.uint8)
        packed[:, :, 0] = 255
        packed[:, :, 1] = np.rint(roughness * 255).astype(np.uint8)
        if maple:
            packed[~wood, 1] = np.clip(packed[~wood, 1].astype(np.int16) + MAPLE_LEAF_ROUGHNESS_SHIFT, 0, 255).astype(np.uint8)
            quality["leaf"]["roughnessBaseline"] += MAPLE_LEAF_ROUGHNESS_SHIFT / 255
            quality["leaf"]["calibratedRoughnessChannelShift"] = MAPLE_LEAF_ROUGHNESS_SHIFT
        roughness_bytes = png(packed)

    evidence = json.dumps({
        "method": "V4 maple region-masked relief, pigment microcontrast and lighting-calibrated foliage roughness" if maple else "V2 local band-pass albedo inference, robust per-region percentile normalization",
        "sourceDimensions": list(source_size), "mapDimensions": list(rgba.size),
        "sourceAlphaSha256": source_alpha, "sourceAtlasSha256": source_hash,
        "calibration": partition, "profileEvidence": quality,
        "alphaBoundaryNeutralized": True,
        "albedoCorrection": ("Bounded tonal and region microcontrast correction; full-resolution alpha retained" if maple else "Bounded interior-only tonal compression; full-resolution alpha retained") if albedo_bytes else None,
        "opaqueInteriorGuardPixels": 2 if maple else 12,
        "normalTangentMagnitudeLimit": 0.8 if maple else 0.5, "aoGenerated": False,
        "limitations": "Albedo-derived relief and roughness are estimates. Baked lighting, color patterns, and real plant relief cannot be separated reliably from one photograph; validate on the original geometry in neutral lighting.",
    }).encode()
    sys.stdout.buffer.write(struct.pack("<IIII", len(normal_bytes), len(roughness_bytes), len(albedo_bytes), len(evidence)) + normal_bytes + roughness_bytes + albedo_bytes + evidence)


if __name__ == "__main__":
    main()
