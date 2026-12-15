import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Each fixture owns one unique directory. Parallel workers share the parent,
 * so cleanup must leave the parent and all sibling directories alone.
 *
 * @param {Record<string, string>} files
 * @param {(dir: string) => Promise<void> | void} fn
 * @param {string} [baseDir] Optional fixture parent outside the checkout.
 */
export async function withTempFixture(files, fn, baseDir = os.tmpdir()) {
  fs.mkdirSync(baseDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(baseDir, 'repodoctor-case-'));

  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
