"""Deterministic, illumination-independent orthographic geometric occupancy."""
import hashlib

import numpy as np


VERSION = 'geometry-silhouette-v1'
GRID_SIZE = 64
# Blender world is Z-up. No camera fitting or model rotation per view.
VIEWS = {'front': (0, 2), 'side': (1, 2), 'top': (0, 1)}


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def rasterize(triangles):
    """Union of projected, positive-area triangles sampled at grid centers.

    Accumulate scanline intervals with difference arrays. This uses memory
    linear in triangle count, independent of projected triangle area.
    """
    points = (triangles + 0.5) * GRID_SIZE
    # Stabilize exact edge ties across float32 GLB serialization.
    points = np.round(points, decimals=4)
    edges = np.roll(points, -1, axis=1) - points
    area = edges[:, 0, 0] * edges[:, 1, 1] - edges[:, 0, 1] * edges[:, 1, 0]
    points = points[np.abs(area) > 1e-10]
    end = np.roll(points, -1, axis=1)
    minimum = points[:, :, 1].min(axis=1)
    maximum = points[:, :, 1].max(axis=1)
    mask = np.zeros((GRID_SIZE, GRID_SIZE), dtype=bool)
    for row in range(GRID_SIZE):
        y = row + 0.5
        active = (minimum <= y) & (y <= maximum)
        starts = points[active]
        ends = end[active]
        if not len(starts):
            continue
        dy = ends[:, :, 1] - starts[:, :, 1]
        crosses = ((starts[:, :, 1] <= y) & (y <= ends[:, :, 1]) |
                   (ends[:, :, 1] <= y) & (y <= starts[:, :, 1])) & (dy != 0)
        fraction = np.divide(y - starts[:, :, 1], dy,
                             out=np.zeros_like(dy), where=dy != 0)
        intersections = starts[:, :, 0] + fraction * (ends[:, :, 0] - starts[:, :, 0])
        left = np.min(np.where(crosses, intersections, np.inf), axis=1)
        right = np.max(np.where(crosses, intersections, -np.inf), axis=1)
        valid = np.isfinite(left) & np.isfinite(right)
        first = np.clip(np.ceil(left[valid] - 0.5), 0, GRID_SIZE).astype(int)
        last = np.clip(np.floor(right[valid] - 0.5) + 1, 0, GRID_SIZE).astype(int)
        delta = np.bincount(first, minlength=GRID_SIZE+1) - np.bincount(last, minlength=GRID_SIZE+1)
        mask[row] = np.cumsum(delta)[:GRID_SIZE] > 0
    return mask


def geometry_metrics(axis_normalized_triangles, bounds, candidate_hash, source_hash, previous=None):
    """Return JSON evidence and masks for the next comparison."""
    span = np.asarray(bounds['maximumM']) - np.asarray(bounds['minimumM'])
    scale = float(span.max())
    normalized = (np.asarray(axis_normalized_triangles) - 0.5) * (span / scale)
    masks = {}
    views = {}
    for name, axes in VIEWS.items():
        mask = rasterize(normalized[:, :, axes])
        masks[name] = mask
        occupied = int(mask.sum())
        locations = np.argwhere(mask)
        box_pixels = int(np.prod(locations.max(axis=0) - locations.min(axis=0) + 1)) if occupied else 0
        coverage = occupied / (GRID_SIZE ** 2)
        views[name] = {
            'occupiedPixels': occupied,
            'coverage': coverage,
            # Unoccupied fraction of the occupied pixels' bounding rectangle.
            'porosity': 1 - occupied / box_pixels if box_pixels else None,
            'projectedAreaM2': coverage * scale ** 2,
        }
    porosities = [value['porosity'] for value in views.values() if value['porosity'] is not None]
    metrics = {
        'version': VERSION,
        'sourceSha256': source_hash,
        'candidateSha256': candidate_hash,
        'method': '64×64 orthographic triangle union; uniform world extent normalization, fixed front, side and top projections.',
        'limitation': 'Geometry only. Ignores materials, UV alpha, color and lighting. Occupancy and porosity are coarse projected measurements, not evidence of botanical age or rendered foliage density.',
        'gridSize': GRID_SIZE,
        'normalized': {
            'scaleM': scale,
            'views': views,
            'meanCoverage': sum(value['coverage'] for value in views.values()) / len(views),
            'meanPorosity': sum(porosities) / len(porosities) if porosities else None,
        },
        'comparison': None,
    }
    if previous:
        previous_key, previous_metrics, previous_masks = previous
        comparison_views = {}
        for name, mask in masks.items():
            previous_mask = previous_masks[name]
            union = int(np.count_nonzero(previous_mask | mask))
            intersection = int(np.count_nonzero(previous_mask & mask))
            comparison_views[name] = {
                'iou': intersection / union if union else None,
                'coverageDelta': views[name]['coverage'] - previous_metrics['normalized']['views'][name]['coverage'],
                'projectedAreaDeltaM2': views[name]['projectedAreaM2'] - previous_metrics['normalized']['views'][name]['projectedAreaM2'],
            }
        ious = [value['iou'] for value in comparison_views.values() if value['iou'] is not None]
        metrics['comparison'] = {
            'previousStage': previous_key,
            'previousCandidateSha256': previous_metrics['candidateSha256'],
            'views': comparison_views,
            'minIoU': min(ious) if ious else None,
            'meanIoU': sum(ious) / len(ious) if ious else None,
            'maxIoU': max(ious) if ious else None,
        }
    return metrics, masks
