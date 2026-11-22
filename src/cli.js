import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envCheck } from './env-check.js';
import { formatEnvCheckReport, formatInspectReport } from './format.js';
import { inspectRepo } from './inspect.js';

function getPackageVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export const HELP_TEXT = `repodoctor - Repository & Windows toolchain diagnostics CLI

Usage:
  repodoctor [repoDir] [--json]
  repodoctor inspect [repoDir] [--json]
  repodoctor env-check [--workspace <dir>] [--json]
  repodoctor --help
  repodoctor --version

Commands:
  inspect [repoDir]   Inspect repository manifests, stack, runtime versions,
                      Windows script/workflow hazards, .env keys, and canonical
                      install/build/typecheck/lint/test commands (default command).
  env-check           Audit local toolchain availability & versions, git
                      core.autocrlf, and D:\\Codex\\Projects disk/cache readiness.

Options:
  --json              Emit machine-readable JSON output
  --workspace <dir>   Override workspace root for env-check (default: D:\\Codex\\Projects)
  --platform <os>     Override target platform for inspect/env-check (e.g. win32, linux)
  -h, --help          Show this help message
  -v, --version       Print version
`;

/**
 * Parse CLI arguments for repodoctor.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const args = [...argv];
  let json = false;
  let help = false;
  let version = false;
  let workspaceRoot;
  let platform;
  const positionals = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--workspace') {
      if (i + 1 >= args.length) {
        throw new Error('Missing value for --workspace <dir>');
      }
      workspaceRoot = args[i + 1];
      i += 1;
    } else if (arg.startsWith('--workspace=')) {
      workspaceRoot = arg.slice('--workspace='.length);
    } else if (arg === '--platform') {
      if (i + 1 >= args.length) {
        throw new Error('Missing value for --platform <os>');
      }
      platform = args[i + 1];
      i += 1;
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  let subcommand = 'inspect';
  let repoDir = '.';

  if (positionals.length > 0) {
    const first = positionals[0];
    if (first === 'help') {
      help = true;
    } else if (first === 'env-check') {
      subcommand = 'env-check';
      if (positionals.length > 1) {
        throw new Error(`Unexpected positional argument for env-check: ${positionals[1]}`);
      }
    } else if (first === 'inspect') {
      subcommand = 'inspect';
      if (positionals.length > 2) {
        throw new Error(`Too many positional arguments: ${positionals.slice(2).join(' ')}`);
      }
      repoDir = positionals[1] || '.';
    } else {
      subcommand = 'inspect';
      if (positionals.length > 1) {
        throw new Error(`Too many positional arguments: ${positionals.slice(1).join(' ')}`);
      }
      repoDir = first;
    }
  }

  return {
    subcommand,
    repoDir,
    json,
    help,
    version,
    workspaceRoot,
    platform
  };
}

/**
 * Execute CLI command and write output to streams.
 *
 * @param {string[]} argv
 * @param {{
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void },
 *   envCheckOptions?: Record<string, any>
 * }} [io={}]
 * @returns {number} Exit code
 */
export function runCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${err.message}\nRun 'repodoctor --help' for usage.\n`);
    return 1;
  }

  if (parsed.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (parsed.version) {
    stdout.write(`${getPackageVersion()}\n`);
    return 0;
  }

  try {
    if (parsed.subcommand === 'env-check') {
      const report = envCheck({
        ...(io.envCheckOptions || {}),
        ...(parsed.workspaceRoot ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.platform ? { platform: parsed.platform } : {})
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        stdout.write(`${formatEnvCheckReport(report)}\n`);
      }
      return 0;
    }

    const report = inspectRepo(parsed.repoDir, {
      ...(parsed.platform ? { platform: parsed.platform } : {})
    });
    if (parsed.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(`${formatInspectReport(report)}\n`);
    }
    return 0;
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    return 1;
  }
}
