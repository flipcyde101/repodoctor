import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_BASE = path.join(REPO_ROOT, '.tmp-test');

/**
 * Create a temporary fixture repository inside D:\Codex\Projects\repodoctor\.tmp-test,
 * populate files from a relative-path map, run `fn(dir)`, and clean up afterwards.
 *
 * @param {Record<string, string>} files
 * @param {(dir: string) => Promise<void> | void} fn
 */
export async function withTempFixture(files, fn) {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_BASE, 'case-'));

  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    try {
      if (fs.existsSync(TMP_BASE) && fs.readdirSync(TMP_BASE).length === 0) {
        fs.rmdirSync(TMP_BASE);
      }
    } catch {
      // Ignore concurrent cleanup races between parallel test files
    }
  }
}
