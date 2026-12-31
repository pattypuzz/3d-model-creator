/** Compile exact compact GLB candidates without blocking the editor's IPC thread. */
import { parentPort, workerData } from 'node:worker_threads';
import { compileGeometryDelivery } from './geometryDelivery.mjs';
import { compileExactImageDedup } from './morphivImageDedup.mjs';

try {
  const source = Buffer.from(workerData.bytes);
  const dedup = compileExactImageDedup(source);
  const { bytes: originalBytes, receipt: originalReceipt } = await compileGeometryDelivery(source, { profile: 'meshopt-exact' });
  const candidates = [];
  if (originalReceipt.accepted) candidates.push({ bytes: originalBytes, receipt: originalReceipt });
  if (dedup.receipt.accepted) {
    candidates.push(dedup);
    const { bytes: combinedBytes, receipt: combinedReceipt } = await compileGeometryDelivery(dedup.bytes, { profile: 'meshopt-exact' });
    if (combinedReceipt.accepted) {
      const receipt = {
        ...combinedReceipt,
        profile: 'exact-image-dedup+meshopt-exact',
        sourceSha256: dedup.receipt.sourceSha256,
        sourceBytes: dedup.receipt.sourceBytes,
        dedup: dedup.receipt,
        meshopt: combinedReceipt,
      };
      candidates.push({ bytes: combinedBytes, receipt });
    }
  }
  // File size decides. In a byte tie prefer a compatible extension-free file.
  candidates.sort((a, b) => a.bytes.length - b.bytes.length ||
    a.receipt.requiredExtensions.length - b.receipt.requiredExtensions.length);
  const chosen = candidates[0];
  const receipt = chosen?.receipt ?? { ...originalReceipt, imageDedup: dedup.receipt };
  receipt.byteSavings = chosen ? source.length - chosen.bytes.length : 0;
  parentPort.postMessage({ receipt, bytes: chosen?.bytes ?? null });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
