import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localPath, object, readText, requireInput } from './runner-input.js';

const lifetimeMs = 24 * 60 * 60 * 1000;
const isRevision = (v) => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v) && !/^0+$/.test(v);
const directory = (file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory();

export function digest(value) {
  // Preserve UTF-16 code-unit order across locales and existing receipts.
  const canonical = JSON.stringify(value, (_, v) => object(v)
    ? Object.fromEntries(Object.keys(v).sort((a, b) => Number(a > b) - Number(a < b)).map((key) => [key, v[key]])) : v);
  return createHash('sha256').update(canonical).digest('hex');
}

// Read conventional Git metadata as data. Never invoke Git, filters, hooks or a credential helper.
export function revision(root) {
  const git = path.join(root, '.git');
  if (!directory(git)) return null;
  const head = readText(path.join(git, 'HEAD'), 'HEAD', true)?.trim();
  if (isRevision(head)) return head;
  const ref = /^ref: (refs\/heads\/[a-zA-Z0-9._/-]+)$/.exec(head)?.[1];
  if (!ref || ref.split('/').some((part) => !part || part.startsWith('.'))) return null;
  let dir = git;
  for (const part of ref.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    if (!directory(dir)) {
      dir = null;
      break;
    }
  }
  const loose = dir && readText(path.join(git, ref), 'Git reference', true)?.trim();
  if (loose) return isRevision(loose) ? loose : null;
  const packed = readText(path.join(git, 'packed-refs'), 'packed-refs', true);
  for (const line of packed?.split(/\r?\n/) ?? []) {
    const [sha, name] = line.split(' ');
    if (name === ref && isRevision(sha)) return sha;
  }
  return null;
}

// Include ignored and untracked files too. A diff or a dirty flag would miss edits.
export function snapshot(root) {
  const sha = revision(root);
  requireInput(sha, 'missing_revision', 'Evidence needs a full Git checkout with a resolved HEAD.');
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let bytes = 0;
  let entries = 0;
  function visit(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!prefix && name === '.git') continue;
      const file = path.join(dir, name);
      const info = fs.lstatSync(file);
      const relative = prefix + name;
      requireInput(name !== '.git' && !/^\.env(?:\.|$)/i.test(name) &&
        (info.isDirectory() || (info.isFile() && info.nlink === 1)),
      'unsafe_checkout', 'Use a checkout without links, special files, .env files or nested repositories.');
      bytes += info.isFile() ? info.size : 0;
      entries += 1;
      requireInput(entries <= 100000 && bytes <= 512 * 1024 ** 2, 'checkout_limit',
        'Use a source checkout of at most 100000 entries and 512 MiB.');
      hash.update(JSON.stringify([relative, info.isDirectory(), info.mode & 0o111, info.isFile() ? info.size : 0]));
      if (info.isDirectory()) {
        visit(file, relative + '/');
        continue;
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        let left = info.size;
        while (left > 0) {
          const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, left), null);
          requireInput(count > 0, 'checkout_changed', 'Retry with a stable checkout.');
          hash.update(chunk.subarray(0, count));
          left -= count;
        }
        const after = fs.fstatSync(fd);
        requireInput(info.ino === after.ino && info.size === after.size && info.ctimeMs === after.ctimeMs,
          'checkout_changed', 'Retry with a stable checkout.');
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  visit(root, '');
  requireInput(sha === revision(root), 'checkout_changed', 'Retry after the checkout stops changing.');
  return { revision: sha, contentHash: hash.digest('hex') };
}

function childEnv() {
  const names = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'];
  return Object.fromEntries(names.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
}

function hostHash() {
  return digest([os.hostname(), os.release(), process.platform, process.arch, process.execPath,
    process.versions.node, childEnv()]);
}

export function binding(runner, checkout, job, argv) {
  // A machine's location relative to the caller changes when a receipt is transferred.
  const { kind, ...facts } = runner;
  return {
    runnerId: runner.id, ...checkout, environmentHash: digest(facts), requirementsHash: digest(job),
    commandHash: digest(argv), ...(kind === 'local' ? { hostHash: hostHash() } : {})
  };
}

export function evidenceGap(record, expected, now) {
  if (!record) return 'baseline_missing';
  for (const [key, value] of Object.entries(expected)) {
    if (record[key] !== value) return `baseline_mismatch_${key}`;
  }
  const end = Date.parse(record.completedAt);
  const expiry = Date.parse(record.expiresAt);
  if (!Number.isFinite(end) || record.completedAt !== new Date(end).toISOString() ||
      expiry !== end + lifetimeMs || record.expiresAt !== new Date(expiry).toISOString() ||
      typeof record.hostHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.hostHash) ||
      !Number.isSafeInteger(record.durationMs) || record.durationMs < 0) return 'baseline_invalid';
  if (end > now) return 'baseline_future';
  if (expiry <= now) return 'baseline_expired';
  if (['failed', 'timeout', 'invalidated'].includes(record.status)) return 'baseline_' + record.status;
  if (record.status !== 'passed' || record.exitCode !== 0 || record.signal !== null || record.errorCode !== null) {
    return 'baseline_invalid';
  }
  return null;
}

function openRecord(root, file) {
  const dest = localPath(file);
  const parent = fs.realpathSync.native(path.dirname(dest));
  const rel = path.relative(root, parent);
  requireInput((path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) &&
    !path.basename(dest).includes(':'), 'record_location', 'Choose a new record path outside the checkout.');
  try {
    return fs.openSync(path.join(parent, path.basename(dest)), 'wx', 0o600);
  } catch {
    requireInput(false, 'record_unavailable', 'Choose a new, writable record path. Existing files are preserved.');
  }
}

export function rehearse(root, expected, { argv, timeoutMs, record }) {
  const executable = argv[0] === 'node' ? process.execPath : argv[0];
  requireInput(path.isAbsolute(executable) && !/^[\\/]{2}/.test(executable) &&
    (process.platform !== 'win32' || /^(?:[a-z]:[\\/]).+\.exe$/i.test(executable)),
  'invalid_executable', 'Use node or an absolute local executable path (.exe on Windows).');
  const fd = openRecord(root, record);
  try {
    const start = performance.now();
    const result = spawnSync(executable, argv.slice(1), {
      cwd: root, shell: false, windowsHide: true, stdio: 'ignore', env: childEnv(),
      timeout: timeoutMs, killSignal: 'SIGKILL'
    });
    const ended = Date.now();
    const receipt = {
      schemaVersion: 1, ...expected,
      status: result.error?.code === 'ETIMEDOUT' ? 'timeout' :
        result.error || result.status !== 0 || result.signal ? 'failed' : 'passed',
      exitCode: result.status ?? null, signal: result.signal ?? null, errorCode: result.error?.code ?? null,
      durationMs: Math.round(performance.now() - start), completedAt: new Date(ended).toISOString(),
      expiresAt: new Date(ended + lifetimeMs).toISOString()
    };
    // Even a failed command could invalidate the other candidates' receipts.
    let unchanged = false;
    try {
      const after = snapshot(root);
      unchanged = after.contentHash === expected.contentHash && after.revision === expected.revision;
    } catch {
      // Unknown checkout state must also block dispatch.
    }
    if (!unchanged && receipt.status === 'passed') receipt.status = 'invalidated';
    fs.writeFileSync(fd, JSON.stringify(receipt, null, 2) + '\n');
    return { receipt, unchanged };
  } finally {
    fs.closeSync(fd);
  }
}
