import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_WORKSPACE_ROOT = 'D:\\Codex\\Projects';

export const TOOL_SPECS = [
  { name: 'node', args: ['--version'] },
  { name: 'npm.cmd', args: ['--version'], posixFallback: 'npm' },
  { name: 'pnpm', args: ['--version'] },
  { name: 'bun', args: ['--version'] },
  { name: 'python', args: ['--version'] },
  { name: 'uv', args: ['--version'] },
  { name: 'cargo', args: ['--version'] },
  { name: 'go', args: ['version'] },
  { name: 'git', args: ['--version'] },
  { name: 'gh', args: ['--version'] },
  { name: 'ffmpeg', args: ['-version'] }
];

const SHARED_CACHE_CANDIDATES = ['.npm-cache', '.pnpm-store', '.bun-cache', '.corepack'];

/**
 * Default synchronous command runner.
 * Handles Windows .cmd/.bat shims cleanly under Node 22/24 where direct spawnSync without cmd.exe returns EINVAL.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {{ status: number | null, stdout: string, stderr: string, error?: Error }}
 */
export function defaultCommandRunner(command, args = []) {
  const isWin = process.platform === 'win32';
  const isCmdShim = isWin && /\.(?:cmd|bat)$/i.test(command);

  if (!isCmdShim) {
    const direct = spawnSync(command, args, {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });

    if (!direct.error) {
      return {
        status: direct.status,
        stdout: direct.stdout || '',
        stderr: direct.stderr || ''
      };
    }

    // On Windows, tools like pnpm may be .cmd shims on PATH without explicit .cmd suffix
    if (!isWin || (direct.error.code !== 'EINVAL' && direct.error.code !== 'ENOENT')) {
      return {
        status: direct.status ?? 1,
        stdout: direct.stdout || '',
        stderr: direct.stderr || '',
        error: direct.error
      };
    }
  }

  if (isWin) {
    // Safe fixed-token execution via cmd.exe for .cmd shims on Windows
    const safeCmdLine = [command, ...args].join(' ');
    const viaCmd = spawnSync('cmd.exe', ['/d', '/s', '/c', safeCmdLine], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });
    return {
      status: viaCmd.status ?? 1,
      stdout: viaCmd.stdout || '',
      stderr: viaCmd.stderr || '',
      ...(viaCmd.error ? { error: viaCmd.error } : {})
    };
  }

  return {
    status: 1,
    stdout: '',
    stderr: `Command not found: ${command}`
  };
}

/**
 * Parse a clean version string from the first output line of a tool probe.
 *
 * @param {string} toolName
 * @param {string} output
 * @returns {string | null}
 */
export function parseToolVersion(toolName, output) {
  const firstLine = String(output)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);

  if (!firstLine) return null;

  switch (toolName) {
    case 'node':
      return firstLine.replace(/^v/i, '');
    case 'python': {
      const m = firstLine.match(/Python\s+([^\s]+)/i);
      return m ? m[1] : firstLine;
    }
    case 'uv': {
      const m = firstLine.match(/^uv\s+([^\s(]+)/i);
      return m ? m[1] : firstLine;
    }
    case 'cargo': {
      const m = firstLine.match(/^cargo\s+([^\s(]+)/i);
      return m ? m[1] : firstLine;
    }
    case 'go': {
      const m = firstLine.match(/\bgo([0-9]+\.[0-9]+(?:\.[0-9]+|[a-z0-9.-]*)?)/i);
      return m ? m[1] : firstLine;
    }
    case 'git': {
      const m = firstLine.match(/^git\s+version\s+(.+)$/i);
      return m ? m[1].trim() : firstLine;
    }
    case 'gh': {
      const m = firstLine.match(/^gh\s+version\s+([^\s(]+)/i);
      return m ? m[1] : firstLine;
    }
    case 'ffmpeg': {
      const m = firstLine.match(/^ffmpeg\s+version\s+([^\s]+)/i);
      return m ? m[1] : firstLine;
    }
    default:
      return firstLine;
  }
}

/**
 * Audit local machine toolchain availability, git core.autocrlf, and D:\Codex\Projects
 * free disk space and shared .cache directory readiness.
 *
 * @param {{
 *   runner?: (cmd: string, args: string[]) => { status: number | null, stdout?: string, stderr?: string },
 *   workspaceRoot?: string,
 *   platform?: string,
 *   minFreeGb?: number,
 *   fs?: typeof fs,
 *   statfs?: (targetPath: string) => { bsize?: number, frsize?: number, blocks?: number, bfree?: number, bavail?: number }
 * }} [options={}]
 */
export function envCheck(options = {}) {
  const runner = options.runner ?? defaultCommandRunner;
  const platform = options.platform ?? process.platform;
  const workspaceRoot =
    options.workspaceRoot ?? process.env.REPODOCTOR_WORKSPACE ?? DEFAULT_WORKSPACE_ROOT;
  const minFreeGb = options.minFreeGb ?? 5;
  const fsImpl = options.fs ?? fs;
  const statfsFn = options.statfs ?? ((targetPath) => fsImpl.statfsSync(targetPath));

  const tools = [];

  for (const spec of TOOL_SPECS) {
    let probeCmd = spec.name;
    let res = runner(probeCmd, spec.args);

    if (
      res.status !== 0 &&
      spec.posixFallback &&
      platform !== 'win32' &&
      !options.runner
    ) {
      probeCmd = spec.posixFallback;
      res = runner(probeCmd, spec.args);
    }

    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const isWindowsStoreStub =
      spec.name === 'python' && /Python was not found/i.test(combined);

    if (res.status === 0 && !isWindowsStoreStub && combined.length > 0) {
      const version = parseToolVersion(spec.name, res.stdout || res.stderr || '');
      tools.push({
        name: spec.name,
        available: true,
        version,
        command: probeCmd
      });
    } else {
      tools.push({
        name: spec.name,
        available: false,
        version: null,
        command: probeCmd
      });
    }
  }

  // Check git config core.autocrlf
  const gitRes = runner('git', ['config', '--get', 'core.autocrlf']);
  const rawAutocrlf =
    gitRes && gitRes.status === 0 && gitRes.stdout ? gitRes.stdout.trim().toLowerCase() : '';
  const autocrlfValue = rawAutocrlf || 'unset';

  let autocrlfNote = 'OK';
  if (platform === 'win32' && autocrlfValue === 'true') {
    autocrlfNote =
      "core.autocrlf=true converts LF to CRLF on checkout; consider 'input' or 'false' when working with POSIX containers and shell scripts.";
  } else if (autocrlfValue === 'unset') {
    autocrlfNote =
      "core.autocrlf is unset; consider setting 'git config --global core.autocrlf false' or 'input' for predictable line endings.";
  }

  const gitConfig = {
    coreAutocrlf: autocrlfValue,
    note: autocrlfNote
  };

  // Check workspaceRoot disk space and shared .cache readiness
  let workspaceExists = false;
  try {
    workspaceExists =
      fsImpl.existsSync(workspaceRoot) && fsImpl.statSync(workspaceRoot).isDirectory();
  } catch {
    workspaceExists = false;
  }

  let freeBytes = null;
  let totalBytes = null;
  let freeGb = null;
  let totalGb = null;
  let diskStatus = 'unavailable';

  if (workspaceExists) {
    try {
      const stats = statfsFn(workspaceRoot);
      const blockSize = Number(stats.frsize || stats.bsize || 4096);
      const availBlocks = Number(stats.bavail ?? stats.bfree ?? 0);
      const totalBlocks = Number(stats.blocks ?? 0);

      freeBytes = availBlocks * blockSize;
      totalBytes = totalBlocks * blockSize;
      freeGb = Number((freeBytes / 1024 ** 3).toFixed(2));
      totalGb = Number((totalBytes / 1024 ** 3).toFixed(2));
      diskStatus = freeGb >= minFreeGb ? 'ok' : 'low';
    } catch {
      diskStatus = 'unknown';
    }
  }

  const cachePath = path.join(workspaceRoot, '.cache');
  let cacheExists = false;
  let cacheWritable = false;
  let cacheEntries = [];

  if (workspaceExists) {
    try {
      cacheExists = fsImpl.existsSync(cachePath) && fsImpl.statSync(cachePath).isDirectory();
      if (cacheExists) {
        try {
          fsImpl.accessSync(cachePath, fs.constants.W_OK);
          cacheWritable = true;
        } catch {
          cacheWritable = false;
        }
        cacheEntries = fsImpl
          .readdirSync(cachePath)
          .sort((a, b) => a.localeCompare(b));
      }
    } catch {
      cacheExists = false;
    }
  }

  const siblingCaches = [];
  if (workspaceExists) {
    for (const candidate of SHARED_CACHE_CANDIDATES) {
      const candidatePath = path.join(workspaceRoot, candidate);
      try {
        if (fsImpl.existsSync(candidatePath) && fsImpl.statSync(candidatePath).isDirectory()) {
          siblingCaches.push(candidate);
        }
      } catch {
        // Ignore inaccessible entries
      }
    }
  }

  const workspace = {
    path: workspaceRoot,
    exists: workspaceExists,
    freeBytes,
    totalBytes,
    freeGb,
    totalGb,
    minRecommendedFreeGb: minFreeGb,
    diskStatus,
    cacheDir: {
      path: cachePath,
      exists: cacheExists,
      writable: cacheWritable,
      ready: cacheExists && cacheWritable,
      entries: cacheEntries
    },
    siblingCaches
  };

  const availableCount = tools.filter((t) => t.available).length;
  const missingTools = tools.filter((t) => !t.available).map((t) => t.name);

  return {
    platform,
    summary: {
      availableTools: availableCount,
      totalTools: tools.length,
      missingTools,
      healthy:
        missingTools.length === 0 &&
        (!workspaceExists || (diskStatus === 'ok' && cacheExists && cacheWritable))
    },
    tools,
    gitConfig,
    workspace
  };
}
