import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/index.js';
import { REPO_ROOT, withTempFixture } from './helpers.js';

const BIN_PATH = path.join(REPO_ROOT, 'bin', 'repodoctor.js');

function execCli(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true
  });
}

test('CLI --help and --version exit 0 with expected output', () => {
  const helpRes = execCli(['--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /repodoctor - Repository & Windows toolchain diagnostics CLI/);
  assert.match(helpRes.stdout, /env-check/);

  const verRes = execCli(['--version']);
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout.trim(), '0.1.0');
});

test('CLI inspects repodoctor itself cleanly in both default and inspect --json modes', () => {
  const defaultRes = execCli([REPO_ROOT, '--platform', 'win32']);
  assert.equal(defaultRes.status, 0);
  assert.match(defaultRes.stdout, /Repository:\s+repodoctor/);
  assert.match(defaultRes.stdout, /npm\.cmd test/);
  assert.match(defaultRes.stdout, /OK - No POSIX-only script or workflow hazards detected/);

  const jsonRes = execCli(['inspect', REPO_ROOT, '--json', '--platform', 'win32']);
  assert.equal(jsonRes.status, 0);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.repoName, 'repodoctor');
  assert.equal(parsed.primaryStack, 'node');
  assert.equal(parsed.packageManager, 'npm.cmd');
  assert.equal(parsed.commands.test, 'npm.cmd test');
  assert.equal(parsed.windowsHazards.length, 0);
});

test('CLI env-check --json emits valid structured toolchain report via runCli', async () => {
  await withTempFixture({}, (workspaceDir) => {
    fs.mkdirSync(path.join(workspaceDir, '.cache'), { recursive: true });

    let out = '';
    let err = '';
    const code = runCli(['env-check', '--workspace', workspaceDir, '--json'], {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      envCheckOptions: {
        runner: (cmd) => ({ status: 0, stdout: `${cmd} 1.0.0\n`, stderr: '' }),
        statfs: () => ({ bsize: 4096, frsize: 4096, blocks: 10000000, bavail: 5000000 })
      }
    });

    assert.equal(code, 0);
    assert.equal(err, '');
    const parsed = JSON.parse(out);
    assert.equal(parsed.summary.availableTools, 11);
    assert.equal(parsed.workspace.cacheDir.ready, true);
  });
});

test('CLI returns non-zero exit code on invalid flags or nonexistent directory', () => {
  const badFlag = execCli(['--nonexistent-flag']);
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /Unknown option/);

  const missingDir = execCli(['inspect', path.join(REPO_ROOT, 'does-not-exist-xyz')]);
  assert.equal(missingDir.status, 1);
  assert.match(missingDir.stderr, /does not exist/);
});

test('repository contains zero U+2014 em dashes across all code, comments, and docs', () => {
  const offenders = [];

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.tmp-test') {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const text = fs.readFileSync(fullPath, 'utf8');
        if (text.includes('\u2014')) {
          offenders.push(path.relative(REPO_ROOT, fullPath));
        }
      }
    }
  }

  walk(REPO_ROOT);
  assert.deepEqual(
    offenders,
    [],
    `Found forbidden U+2014 em-dash character in: ${offenders.join(', ')}`
  );
});
