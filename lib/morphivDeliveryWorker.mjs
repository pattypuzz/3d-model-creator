/** Compile an exact compact GLB without blocking the editor's main IPC thread. */
import { parentPort, workerData } from 'node:worker_threads';
import { compileGeometryDelivery } from './geometryDelivery.mjs';

try {
  const result = await compileGeometryDelivery(Buffer.from(workerData.bytes), { profile: 'meshopt-exact' });
  // Do not send the original a second time when compression found no savings.
  const receipt = result.receipt;
  parentPort.postMessage({ receipt, bytes: receipt.accepted ? result.bytes : null });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
