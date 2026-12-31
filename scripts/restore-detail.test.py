"""Regression coverage for source-supported learned RGB detail."""
import importlib.util
from pathlib import Path
import unittest

import numpy as np
from PIL import Image

worker = Path(__file__).resolve().parents[1] / 'lib/plant-worker/restore_detail.py'
spec = importlib.util.spec_from_file_location('restore_detail', worker)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RestoreDetailTests(unittest.TestCase):
    def test_amplifies_supported_detail_without_changing_opacity_edges_or_channel_differences(self):
        source = np.zeros((40, 40, 4), dtype=np.uint8)
        source[2:-2, 2:-2] = (90, 120, 70, 128)
        source[4:-4, 4:-4, 3] = 255
        source[4:-4, 4:-4, :3] = (90, 120, 70)
        source[4:-4:2, 4:-4, :3] += 12
        edit = source.copy()
        edit[4:-4:2, 4:-4, :3] += 26
        edit[5:-4:2, 4:-4, :3] -= 26
        candidate, evidence = module.restore_detail(Image.fromarray(source), Image.fromarray(edit))
        result = np.asarray(candidate)
        delta = result[..., :3].astype(np.int16) - source[..., :3]
        self.assertGreater(evidence['changedPixels'], 0)
        metrics = evidence['detailComparison']
        self.assertEqual(metrics['status'], 'measurable-detail-change-review-required')
        self.assertEqual(metrics['appearanceImprovement'], 'unverified')
        self.assertEqual(metrics['foregroundPixels'], np.count_nonzero(source[..., 3]))
        self.assertAlmostEqual(metrics['changedForegroundFraction'], evidence['changedPixels']/metrics['foregroundPixels'])
        self.assertGreater(metrics['foregroundRmsLevelDifference'], 0)
        self.assertLessEqual(np.abs(delta).max(), 8)
        self.assertTrue(np.array_equal(result[..., 3], source[..., 3]))
        self.assertTrue(np.array_equal(result[:7], source[:7]))
        self.assertTrue(np.array_equal(result[:, :7], source[:, :7]))
        self.assertTrue(np.array_equal(delta[..., 0], delta[..., 1]))
        self.assertTrue(np.array_equal(delta[..., 1], delta[..., 2]))

    def test_rejects_novel_specks_and_disagreeing_detail(self):
        source = np.full((40, 40, 4), 255, dtype=np.uint8)
        source[..., :3] = (90, 120, 70)
        edit = source.copy()
        edit[20, 20, :3] = (255, 255, 255)
        result, evidence = module.restore_detail(Image.fromarray(source), Image.fromarray(edit))
        self.assertEqual(evidence['changedPixels'], 0)
        self.assertEqual(evidence['detailComparison']['status'], 'pixel-identical-to-baseline')
        self.assertEqual(evidence['detailComparison']['foregroundRmsLevelDifference'], 0)
        self.assertTrue(np.array_equal(np.asarray(result), source))

        source[::2, :, :3] += 12
        edit = source.copy()
        edit[::2, :, :3] -= 36
        edit[1::2, :, :3] += 36
        result, evidence = module.restore_detail(Image.fromarray(source), Image.fromarray(edit))
        self.assertEqual(evidence['changedPixels'], 0)
        self.assertTrue(np.array_equal(np.asarray(result), source))


if __name__ == '__main__':
    unittest.main()
