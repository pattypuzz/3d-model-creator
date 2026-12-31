const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

async function syncDirectory(directory) {
  const handle = await fs.open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Publish a complete file once, or verify the exact bytes of a prior attempt. */
async function publishGeneratedFile(directory, fileName, bytes) {
  if (typeof fileName !== 'string' || path.basename(fileName) !== fileName || !/^[a-zA-Z0-9_-]+(?:\.raw)?\.glb$/.test(fileName)) {
    throw new Error('Invalid generated model filename.');
  }
  await fs.mkdir(directory, { recursive: true });
  const root = await fs.realpath(directory);
  const output = path.join(root, fileName);
  const pending = path.join(root, `.${randomUUID()}.generated.pending`);
  const writer = await fs.open(pending, 'wx', 0o600);
  try {
    try { await writer.writeFile(bytes); await writer.sync(); }
    finally { await writer.close(); }
    try { await fs.link(pending, output); }
    catch (error) {
      if (error.code !== 'EEXIST') {
        if (['ENOTSUP','EOPNOTSUPP','EPERM','EXDEV'].includes(error.code)) throw new Error('Choose an output folder that supports atomic file publication. The provider original remains recoverable.');
        throw error;
      }
      const existingStat = await fs.lstat(output);
      if (!existingStat.isFile() || existingStat.isSymbolicLink()) throw new Error('Saved generated model path is not a regular file.');
      const reader = await fs.open(output, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await reader.stat();
        if (!stat.isFile() || stat.size !== bytes.length || !bytes.equals(await reader.readFile())) {
          throw new Error('A different file already occupies this generation output. The provider original remains recoverable.');
        }
      } finally { await reader.close(); }
    }
  } finally { await fs.unlink(pending); }
  await syncDirectory(root);
  return output;
}

module.exports = { publishGeneratedFile };
