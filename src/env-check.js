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
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat'];
const win = path.win32;

function localWindowsPath(value) {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value) || /[\x00-\x1f;"]/.test(value) || value.includes(':', 2)) {
    return null;
  }
  return win.normalize(value);
}

function withinWindowsPath(root, candidate) {
  const relative = win.relative(root, candidate);
  return !win.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\');
}

function windowsCheckoutRoots(cwd) {
  // Skip CWD and its descendants even in source archives without .git. At a
  // bare drive root, only the root itself is excluded unless it is a checkout.
  const roots = new Set(cwd === win.parse(cwd).root ? [] : [cwd]);
  for (let dir = cwd; ; dir = win.dirname(dir)) {
    if (fs.lstatSync(win.join(dir, '.git'), { throwIfNoEntry: false })) roots.add(dir);
    if (dir === win.dirname(dir)) return roots;
  }
}

function unavailable(command) {
  return { status: 1, stdout: '', stderr: '', command };
}

function runProbe(spawn, file, args, options = {}) {
  const result = spawn(file, args, {
    encoding: 'utf8', timeout: 5000, windowsHide: true, shell: false, ...options
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    ...(result.error ? { error: result.error } : {})
  };
}

function createWindowsRunner({ cwd = process.cwd(), env = process.env, spawn = spawnSync } = {}) {
  const envByName = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]));
  const cwdPath = localWindowsPath(cwd);
  const systemRoot = localWindowsPath(envByName.get('SYSTEMROOT'));
  if (!cwdPath || !systemRoot) return unavailable;

  let realCwd;
  let checkoutRoots;
  try {
    realCwd = localWindowsPath(fs.realpathSync.native(cwdPath));
    if (!realCwd) return unavailable;
    checkoutRoots = [...windowsCheckoutRoots(cwdPath), ...windowsCheckoutRoots(realCwd)];
  } catch {
    return unavailable;
  }

  const blocked = (candidate) => win.relative(cwdPath, candidate) === '' ||
    win.relative(realCwd, candidate) === '' || checkoutRoots.some((root) => withinWindowsPath(root, candidate));

  const resolve = (candidate, directory = false) => {
    const absolute = localWindowsPath(candidate);
    if (!absolute || blocked(absolute)) return null;
    try {
      const resolved = localWindowsPath(fs.realpathSync.native(absolute));
      if (!resolved || blocked(resolved)) return null;
      const stats = fs.statSync(resolved);
      return (directory ? stats.isDirectory() : stats.isFile()) ? resolved : null;
    } catch {
      return null;
    }
  };

  const system32 = resolve(win.join(systemRoot, 'System32'), true);
  if (!system32) return unavailable;
  const cmdPath = resolve(win.join(system32, 'cmd.exe'));
  const shellPath = cmdPath && win.relative(system32, cmdPath).toLowerCase() === 'cmd.exe' ? cmdPath : null;

  const dirs = [];
  for (const entry of String(envByName.get('PATH') ?? '').split(';')) {
    const dir = resolve(entry.trim().replace(/^"(.*)"$/, '$1'), true);
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  if (!dirs.includes(system32)) dirs.push(system32);

  // Use only normal install/profile locations and the vetted search path. Do
  // not forward runtime hooks, Git repository overrides, or arbitrary ComSpec.
  const childEnv = {};
  for (const key of ['USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP']) {
    if (envByName.has(key)) childEnv[key] = envByName.get(key);
  }
  Object.assign(childEnv, {
    SystemRoot: win.dirname(system32),
    windir: win.dirname(system32),
    PATH: dirs.join(';'),
    PATHEXT: '.EXE;.CMD;.BAT',
    NoDefaultCurrentDirectoryInExePath: '1',
    COREPACK_ENABLE_NETWORK: '0',
    GOTOOLCHAIN: 'local',
    RUSTUP_AUTO_INSTALL: '0'
  });
  if (shellPath) childEnv.ComSpec = shellPath;

  const lookup = (command) => {
    if (!/^[a-z0-9_-]+(?:\.(?:exe|cmd|bat))?$/i.test(command)) return null;
    const explicitExt = win.extname(command).toLowerCase();
    for (const dir of dirs) {
      for (const ext of explicitExt ? [explicitExt] : WINDOWS_EXTENSIONS) {
        const file = resolve(win.join(dir, explicitExt ? command : `${command}${ext}`));
        if (!file || win.extname(file).toLowerCase() !== ext) continue;
        if (ext !== '.exe' && (!shellPath || /[%!&|<>^]/.test(file))) continue;
        return file;
      }
    }
    return null;
  };

  const resolved = new Map();
  const options = { cwd: system32, env: childEnv };
  return (command, args) => {
    if (!resolved.has(command)) resolved.set(command, lookup(command));
    const file = resolved.get(command);
    if (!file) return unavailable(command);

    if (win.extname(file).toLowerCase() === '.exe') {
      return { ...runProbe(spawn, file, args, options), command: file };
    }

    // cmd /s strips the outer quote pair; keep the absolute batch path quoted
    // inside it. Only literal probe tokens are supported for batch arguments.
    if (!args.every((arg) => /^[a-z0-9_.-]+$/i.test(arg))) return unavailable(command);
    const commandLine = `""${file}"${args.length ? ` ${args.join(' ')}` : ''}"`;
    return {
      ...runProbe(spawn, shellPath, ['/d', '/s', '/v:off', '/c', commandLine], {
        ...options, windowsVerbatimArguments: true
      }),
      command: file
    };
  };
}

/**
 * Default synchronous command runner.
 * On Windows, resolves a bare tool name outside the current checkout before launching it.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {{ status: number | null, stdout: string, stderr: string, error?: Error }}
 */
export function defaultCommandRunner(command, args = []) {
  return process.platform === 'win32'
    ? createWindowsRunner()(command, args)
    : runProbe(spawnSync, command, args);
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
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   spawn?: typeof spawnSync,
 *   statfs?: (targetPath: string) => { bsize?: number, frsize?: number, blocks?: number, bfree?: number, bavail?: number }
 * }} [options={}]
 */
export function envCheck(options = {}) {
  const isWindowsHost = process.platform === 'win32';
  const runner = options.runner ?? (isWindowsHost ? createWindowsRunner(options) : defaultCommandRunner);
  const platform = options.platform ?? process.platform;
  const workspaceRoot =
    options.workspaceRoot ?? process.env.REPODOCTOR_WORKSPACE ?? DEFAULT_WORKSPACE_ROOT;
  const minFreeGb = options.minFreeGb ?? 5;
  const fsImpl = options.fs ?? fs;
  const statfsFn = options.statfs ?? ((targetPath) => fsImpl.statfsSync(targetPath));

  const tools = [];

  for (const spec of TOOL_SPECS) {
    const probeCmd = !isWindowsHost && !options.runner && spec.posixFallback ? spec.posixFallback : spec.name;
    const res = runner(probeCmd, spec.args);

    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const isWindowsStoreStub =
      spec.name === 'python' && /Python was not found/i.test(combined);

    if (res.status === 0 && !isWindowsStoreStub && combined.length > 0) {
      const version = parseToolVersion(spec.name, res.stdout || res.stderr || '');
      tools.push({
        name: spec.name,
        available: true,
        version,
        command: res.command ?? probeCmd
      });
    } else {
      tools.push({
        name: spec.name,
        available: false,
        version: null,
        command: res.command ?? probeCmd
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
        diskStatus === 'ok' && cacheExists && cacheWritable
    },
    tools,
    gitConfig,
    workspace
  };
}
