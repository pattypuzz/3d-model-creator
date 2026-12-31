"""Transfer only learned luminance detail supported by the exact source."""
import numpy as np
from PIL import Image, ImageFilter


def luminance(rgb):
    return rgb @ np.array([.2126, .7152, .0722], dtype=np.float32)


def blur(values, radius):
    return np.asarray(Image.fromarray(np.rint(np.clip(values, 0, 255)).astype('uint8'), 'L')
                      .filter(ImageFilter.GaussianBlur(radius)), dtype=np.float32)


def restore_detail(original, edited):
    """Retain alpha, edge RGB and source RGB channel differences; strengthen source-supported detail only."""
    source = np.asarray(original.convert('RGBA'), dtype=np.uint8)
    alpha = source[..., 3]
    rgb = source[..., :3].astype(np.float32)
    aligned = edited.convert('RGBA').resize(original.size, Image.Resampling.LANCZOS)
    edit = np.asarray(aligned, dtype=np.uint8)[..., :3].astype(np.float32)
    # Local FLUX returns RGB, so this mask is opaque in that workflow. RGBA
    # model output can limit support further; neither proves semantic alignment.
    edit_interior = np.asarray(aligned.getchannel('A').filter(ImageFilter.MinFilter(7))) >= 245
    interior = np.asarray(Image.fromarray(alpha).filter(ImageFilter.MinFilter(7))) == 255
    weight = blur(interior.astype(np.float32) * 255, 1.2) / 255 * interior * edit_interior
    source_y, edit_y = luminance(rgb), luminance(edit)
    source_detail = source_y - blur(source_y, 2)
    edit_detail = edit_y - blur(edit_y, 2)
    # Require source and model to agree on existing structure. Suppress novel
    # isolated highlights and shadows rather than trusting arbitrary generated veins.
    agrees = (source_detail * edit_detail > 0) & (np.abs(source_detail) >= 1.5)
    supported = blur(agrees.astype(np.float32) * 255, 2) / 255
    confidence = np.clip((supported - .5) * 2, 0, 1) * agrees
    strengthening = np.maximum(np.abs(edit_detail) - np.abs(source_detail), 0)
    residual = np.sign(source_detail) * np.minimum(strengthening * .65, 8) * weight * confidence
    residual = np.clip(residual, -rgb.min(axis=2), 255 - rgb.max(axis=2))
    result = source.copy()
    result[..., :3] = (rgb.astype(np.int16) + np.rint(residual[..., None]).astype(np.int16)).astype(np.uint8)
    if not np.array_equal(result[..., 3], alpha) or not np.array_equal(result[~interior], source[~interior]):
        raise ValueError('Learned detail altered source opacity or edge pixels.')
    delta = result[..., :3].astype(np.int16) - source[..., :3]
    if not np.all(delta[..., 0] == delta[..., 1]) or not np.all(delta[..., 1] == delta[..., 2]):
        raise ValueError('Learned detail changed source RGB channel differences.')
    changed = int(np.count_nonzero(np.any(result[..., :3] != source[..., :3], axis=2)))
    foreground = alpha > 0
    # Compare at identical resolution against the source/resampling baseline.
    # These are descriptive diagnostics, not a perceptual or botanical pass.
    magnitude = np.abs(delta[..., 0][foreground]).astype(np.float32)
    foreground_count = int(magnitude.size)
    changed_fraction = changed / foreground_count if foreground_count else 0.0
    levels = float(np.sqrt(np.mean(magnitude ** 2))) if foreground_count else 0.0
    visible_delta_fraction = float(np.count_nonzero(magnitude >= 4) / foreground_count) if foreground_count else 0.0
    return Image.fromarray(result, 'RGBA'), {
        'alphaExact': True, 'edgeExact': True, 'dimensions': list(original.size),
        'method': 'Source-supported same-polarity AI luminance detail, maximum 8 levels, 3px opaque interior only',
        'detailIsEstimated': True, 'minimumSourceDetail': 1.5, 'maximumLearnedRgbBlend': .65,
        'changedPixels': changed,
        'detailComparison': {
            'status': 'measurable-detail-change-review-required' if changed else 'pixel-identical-to-baseline',
            'foregroundPixels': foreground_count,
            'changedForegroundFraction': changed_fraction,
            'foregroundRmsLevelDifference': levels,
            'foregroundFractionAtLeastFourLevels': visible_delta_fraction,
            'appearanceImprovement': 'unverified',
        },
    }
