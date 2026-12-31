"""Known-positive duplicated-grid recovery and opacity preservation checks."""
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'lib/plant-worker'))
from detail_cutout import detail, low_resolution_detail, opaque_support, repeated_pixel_grid, reconstruction_plan


def leaf_pixels(side=64):
    y, x = np.indices((side, side))
    pixels = np.zeros((side, side, 4), np.uint8)
    pixels[..., 0] = 45 + x % 23
    pixels[..., 1] = 100 + (x + y) % 61
    pixels[..., 2] = 32 + y % 19
    pixels[5:-5, 5:-5, 3] = 255
    return pixels


class PixelationTests(unittest.TestCase):
    def test_exact_grid_and_changed_pixel_negative(self):
        native = leaf_pixels()
        for factor in (2, 4):
            doubled = np.repeat(np.repeat(native, factor, axis=0), factor, axis=1)
            self.assertEqual(repeated_pixel_grid(doubled), factor)
            doubled[11, 11, 1] ^= 1
            self.assertEqual(repeated_pixel_grid(doubled), 1)
        self.assertEqual(repeated_pixel_grid(native), 1)

    def test_sparse_alpha_remains_standard_only(self):
        pixels = leaf_pixels()
        pixels[..., 3] = 0
        pixels[::3, :, 3] = 255
        base = Image.fromarray(pixels, 'RGBA').resize((128,128), Image.Resampling.NEAREST)
        mode, _, support = reconstruction_plan(pixels, base)
        self.assertEqual(mode, 'standard-only')
        self.assertLess(support, .05)
        output, evidence = low_resolution_detail(base, None)
        self.assertEqual(output.tobytes(), base.tobytes())
        self.assertEqual(evidence['detailComparison']['status'], 'pixel-identical-to-baseline')
        larger = np.zeros((514,514,4),np.uint8)
        larger[::3,:,3] = 255
        mode,_,_ = reconstruction_plan(larger, Image.fromarray(larger,'RGBA').resize((1028,1028),Image.Resampling.NEAREST))
        self.assertEqual(mode, 'standard-only')

    def test_grid_reconstruction_preserves_alpha_edge_and_uses_effective_lattice(self):
        native = leaf_pixels()
        source = np.repeat(np.repeat(native, 2, axis=0), 2, axis=1)
        calls = []
        def restore(rgb, _weights):
            calls.append(rgb.shape[:2])
            return np.repeat(np.repeat(np.clip(rgb + .05,0,1),2,axis=0),2,axis=1)
        with tempfile.TemporaryDirectory(prefix='pixel-grid-') as name:
            root = Path(name)
            Image.fromarray(source, 'RGBA').save(root/'source.png')
            (root/'fixture.pth').write_bytes(b'isolated-test-checkpoint')
            sha = hashlib.sha256((root/'fixture.pth').read_bytes()).hexdigest()
            with patch('detail_cutout.MODEL_SHA256', sha), patch('detail_cutout.tiled_restore', restore):
                evidence = detail(root/'source.png',root/'candidate.png',root/'fixture.pth')
            self.assertEqual(calls, [(64,64),(128,128)])
            self.assertEqual(evidence['reconstructionMode'],'pixel-grid')
            self.assertEqual(evidence['exactPixelGridFactor'],2)
            base = Image.open(root/'constrained-baseline.png').convert('RGBA')
            candidate = Image.open(root/'candidate.png').convert('RGBA')
            mask,_ = opaque_support(base)
            a,b = np.asarray(base),np.asarray(candidate)
            self.assertEqual(candidate.size,(256,256))
            self.assertTrue(np.array_equal(a[...,3],b[...,3]))
            self.assertTrue(np.array_equal(a[~mask],b[~mask]))
            self.assertGreater(evidence['sourceSupportedDetail']['changedPixels'],0)
            self.assertEqual(evidence['sourceSupportedDetail']['detailComparison']['appearanceImprovement'],'unverified')


if __name__ == '__main__':
    unittest.main()
