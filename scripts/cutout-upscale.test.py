"""Regression cases for transparency-preserving cutout resolution enhancement."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

import numpy as np
from PIL import Image

worker = Path(__file__).resolve().parents[1] / 'lib/plant-worker/upscale_cutout.py'
spec = importlib.util.spec_from_file_location('upscale_cutout', worker)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class CutoutUpscaleTests(unittest.TestCase):
    def test_soft_alpha_and_hidden_rgb_cannot_change_visible_output(self):
        # Include solid source interior, semi-transparent edges and fully
        # transparent saturated padding that would expose RGB-only resampling.
        rgba = np.zeros((16, 16, 4), dtype=np.uint8)
        rgba[:, :, :3] = (0, 255, 255)
        rgba[2:14, 2:14] = (37, 83, 22, 128)
        rgba[3:13, 3:13] = (37, 83, 22, 255)
        changed_padding = rgba.copy()
        changed_padding[rgba[:, :, 3] == 0, :3] = (247, 0, 251)
        matte = Image.fromarray(rgba[:, :, 3].astype(np.float32), 'F')
        support = np.array(matte.resize((32, 32), Image.Resampling.BILINEAR))
        constrained = np.clip(np.array(matte.resize((32, 32), Image.Resampling.LANCZOS)), 0, 255)
        constrained[support <= 0] = 0
        constrained[support >= 255] = 255
        expected_alpha = np.rint(constrained).astype(np.uint8)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, image in [('source', rgba), ('other', changed_padding)]:
                Image.fromarray(image, 'RGBA').save(root / f'{name}.png')
                evidence = module.upscale(root / f'{name}.png', root / f'{name}-2x.png')
                self.assertEqual(evidence['dimensions'], [32, 32])
                self.assertTrue(evidence['scaledAlphaExact'])
                self.assertFalse(evidence['generativeDetail'])
                self.assertLessEqual(evidence['maximumInteriorAdjustment'], 8)
            a = np.asarray(Image.open(root / 'source-2x.png'))
            b = np.asarray(Image.open(root / 'other-2x.png'))
            self.assertTrue(np.array_equal(a, b))
            self.assertTrue(np.array_equal(a[:, :, 3], expected_alpha))
            self.assertTrue(np.all(a[expected_alpha == 0, :3] == 0))
            soft = (expected_alpha > 0) & (expected_alpha < 255)
            self.assertTrue(np.all(a[soft, :3] == [37, 83, 22]))

    def test_cap_never_downscales_or_drops_alpha(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            image = Image.new('RGBA', (3000, 10), (70, 90, 30, 255))
            image.putpixel((0, 0), (0, 0, 0, 0))
            image.save(root / 'source.png')
            evidence = module.upscale(root / 'source.png', root / 'candidate.png')
            self.assertEqual(evidence['dimensions'], [4096, 14])
            with self.assertRaisesRegex(ValueError, 'resolution limit'):
                module.upscale(root / 'candidate.png', root / 'too-big.png')

    def test_requires_a_visible_plant_on_transparency(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for alpha in [0, 255]:
                Image.new('RGBA', (8, 8), (20, 50, 70, alpha)).save(root / 'source.png')
                with self.assertRaisesRegex(ValueError, 'transparent background'):
                    module.upscale(root / 'source.png', root / 'candidate.png')


if __name__ == '__main__':
    unittest.main()
