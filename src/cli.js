import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envCheck } from './env-check.js';
import { formatEnvCheckReport, formatInspectReport } from './format.js';
import { inspectRepo } from './inspect.js';
import { requireInput, validId } from './runner-input.js';
import { formatRunnerReport, matchRunners } from './runners.js';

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
  repodoctor runners [repoDir] --inventory <file> [--requirements <file>] [--json]
                     [--evidence <file> ...] [-- <executable> <args...>]
  repodoctor runners [repoDir] --inventory <file> --rehearse <local-id>
                     --record <new-file> [--timeout-ms <ms>] -- node --test
  repodoctor --help
  repodoctor --version

Commands:
  inspect [repoDir]   Inspect repository manifests, stack, runtime versions,
                      Windows script/workflow hazards, .env keys, and canonical
                      install/build/typecheck/lint/test commands (default command).
  env-check           Audit local toolchain availability & versions, git
                      core.autocrlf, and D:\\Codex\\Projects disk/cache readiness.
  runners             Rank offline runner facts. Dispatch requires a current,
                      matching pass for the exact argv after --. No dispatch occurs.

Runner options:
  --inventory <file>    Version 1 JSON with local and remote runner facts
  --requirements <file> Override job requirements with version 1 JSON
  --evidence <file>     Verify a saved baseline, repeat for distinct runners
  --rehearse <local-id> Run the explicit argv once, only on this compatible runner
  --record <new-file>   Save that attempt outside the checkout, without overwriting
  --timeout-ms <ms>     Rehearsal timeout, 1 to 600000 (default 30000)
  -- <executable> ...   node or an absolute executable. Only --rehearse executes it.
                        See docs/runner-intelligence.md for an offline example.

Options:
  --json              Emit machine-readable JSON output
  --workspace <dir>   Override workspace root for env-check (default: D:\\Codex\\Projects)
  --platform <os>     Override target platform for inspect/env-check (e.g. win32, linux)
  -h, --help          Show this help message
  -v, --version       Print version
`;

function runnerCommandIndex(args) {
  const index = args.findIndex((arg) => !['--json', '--help', '-h', '--version', '-v'].includes(arg));
  return args[index] === 'runners' ? index : -1;
}

function parseRunnerArgs(args) {
  const split = args.indexOf('--');
  const flags = split === -1 ? args : args.slice(0, split);
  const argv = split === -1 ? [] : args.slice(split + 1);
  const options = { subcommand: 'runners', json: flags.includes('--json'), argv, evidence: [] };
  if (flags.includes('--help') || flags.includes('-h')) return { ...options, help: true };
  if (flags.includes('--version') || flags.includes('-v')) return { ...options, version: true };
  const keys = ['inventory', 'requirements', 'evidence', 'rehearse', 'record', 'timeout-ms'];
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    if (flag === '--json') continue;
    if (!flag.startsWith('-')) {
      requireInput(!options.repoDir && flag, 'invalid_arguments', 'Specify only one repository directory.');
      options.repoDir = flag;
      continue;
    }
    const [name] = flag.split('=');
    const key = name.slice(2);
    requireInput(name.startsWith('--') && keys.includes(key), 'invalid_arguments', 'Unknown runners option.');
    const value = flag.includes('=') ? flag.slice(name.length + 1) : flags[++i];
    requireInput(value && !value.startsWith('-'), 'invalid_arguments', `Provide a value for ${name}.`);
    if (key === 'evidence') options.evidence.push(value);
    else {
      requireInput(!Object.hasOwn(options, key), 'invalid_arguments', `Use ${name} only once.`);
      options[key] = value;
    }
  }
  options.repoDir ??= '.';
  requireInput(options.inventory, 'invalid_arguments', 'Provide --inventory <file>.');
  if (options.rehearse) {
    requireInput(validId(options.rehearse) && options.record, 'invalid_arguments',
      'Use --rehearse <local-id> with --record <new-file>.');
  } else {
    requireInput(!options.record && !options['timeout-ms'], 'invalid_arguments',
      'Use --record or --timeout-ms only with --rehearse.');
  }
  if (options.rehearse || options.evidence.length || split !== -1) {
    requireInput(argv[0]?.trim() && (argv[0] !== 'node' || argv.length > 1) && !argv.some((arg) => arg.includes('\0')),
      'missing_command', 'Provide the explicit baseline argv after --, for example -- node --test.');
  }
  const timeout = options['timeout-ms'] ?? '30000';
  requireInput(/^[1-9]\d{0,5}$/.test(timeout) && Number(timeout) <= 600000, 'invalid_timeout',
    'Use a timeout of 1 to 600000 milliseconds.');
  options.timeoutMs = Number(timeout);
  delete options['timeout-ms'];
  return options;
}

function runnerError(err, json, stdout, stderr) {
  const error = err.inputCode ? { code: err.inputCode, message: err.message }
    : { code: err.code || 'runner_error', message: 'Check local paths, file permissions and runner inputs.' };
  if (json) stdout.write(JSON.stringify({ schemaVersion: 1, status: 'error', error }) + '\n');
  else stderr.write(`Error [${error.code}]: ${error.message}\nRun 'repodoctor runners --help' for usage.\n`);
  return 1;
}

/**
 * Parse CLI arguments for repodoctor.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const args = [...argv];
  const runnerIndex = runnerCommandIndex(args);
  if (runnerIndex !== -1) {
    args.splice(runnerIndex, 1);
    return parseRunnerArgs(args);
  }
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
    if (runnerCommandIndex(argv) !== -1) {
      const flags = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
      return runnerError(err, flags.includes('--json'), stdout, stderr);
    }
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
    if (parsed.subcommand === 'runners') {
      const report = matchRunners(parsed);
      stdout.write((parsed.json ? JSON.stringify(report, null, 2) : formatRunnerReport(report)) + '\n');
      if (parsed.rehearse && report.baseline?.status !== 'passed') return 3;
      return report.bestRunner ? 0 : 2;
    }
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
    if (parsed.subcommand === 'runners') return runnerError(err, parsed.json, stdout, stderr);
    stderr.write(`Error: ${err.message}\n`);
    return 1;
  }
}
