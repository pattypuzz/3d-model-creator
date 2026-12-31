"""Geometry-only silhouette regressions, run with Blender's Python/NumPy."""
from pathlib import Path
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib/plant-worker'))

import numpy as np

from growth_visual_metrics import geometry_metrics, rasterize


# Two triangles spanning a square must occupy the whole fitted grid.
square = np.array([
    [[-.5, -.5], [.5, -.5], [.5, .5]],
    [[-.5, -.5], [.5, .5], [-.5, .5]],
])
assert rasterize(square).all()
assert not rasterize(np.zeros((1, 3, 2))).any()

# An asymmetric 3D tetrahedron. Axis-normalized geometry plus its independently
# serialized bounds determines the uniform, aspect-preserving fit.
vertices = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]])
triangles = vertices[[[0, 1, 2], [0, 1, 3], [0, 2, 3], [1, 2, 3]]]
source_hash = 'a' * 64


def measure(geometry, span, key, previous=None):
    return geometry_metrics(
        geometry, {'minimumM': [0, 0, 0], 'maximumM': span},
        key * 64, source_hash, previous,
    )


original, original_masks = measure(triangles, [1, 2, 3], 'b')
scaled, scaled_masks = measure(triangles, [2, 4, 6], 'c', ('first', original, original_masks))
assert scaled['comparison']['meanIoU'] == 1
assert scaled['comparison']['previousCandidateSha256'] == original['candidateSha256']
assert scaled['candidateSha256'] != original['candidateSha256']
assert scaled['sourceSha256'] == source_hash
for name in original_masks:
    assert np.array_equal(original_masks[name], scaled_masks[name])
    assert scaled['normalized']['views'][name]['projectedAreaM2'] == 4 * original['normalized']['views'][name]['projectedAreaM2']

# Reorient the same world-space shape by 90 degrees, retaining a fixed camera.
rotated = triangles[:, :, [2, 1, 0]]
changed, _ = measure(rotated, [6, 4, 2], 'd', ('scaled', scaled, scaled_masks))
assert changed['comparison']['minIoU'] < 0.75
assert changed['comparison']['meanIoU'] < 1

# A new aspect ratio should also register even when an axis-normalized
# triangle-repeat comparison would match.
stretched, _ = measure(triangles, [6, 2, 1], 'e', ('first', original, original_masks))
assert stretched['comparison']['meanIoU'] < 1
assert all(0 <= view['coverage'] <= 1 and 0 <= view['porosity'] <= 1
           for view in stretched['normalized']['views'].values())

print('PASS: geometric rasterization, uniform scaling, orientation and aspect change, receipt binding')
