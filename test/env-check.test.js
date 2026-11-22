import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { envCheck, formatEnvCheckReport } from '../src/index.js';
import { withTempFixture } from './helpers.js';

test('envCheck audits all 11 tools, git core.autocrlf, disk space, and .cache readiness deterministically', async () => {
  await withTempFixture({}, (workspaceDir) => {
    fs.mkdirSync(path.join(workspaceDir, '.cache', 'pnpm-store'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.cache', 'pip'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.npm-cache'), { recursive: true });

    const mockOutputs = {
      'node --version': { status: 0, stdout: 'v24.19.0\n' },
      'npm.cmd --version': { status: 0, stdout: '11.17.0\n' },
      'pnpm --version': { status: 0, stdout: '9.15.2\n' },
      'bun --version': { status: 0, stdout: '1.2.4\n' },
      'python --version': { status: 0, stdout: 'Python 3.12.8\n' },
      'uv --version': { status: 0, stdout: 'uv 0.5.11 (abc1234 2026-01-10)\n' },
      'cargo --version': { status: 0, stdout: 'cargo 1.84.0 (66221abde 2025-11-19)\n' },
      'go version': { status: 0, stdout: 'go version go1.23.4 windows/amd64\n' },
      'git --version': { status: 0, stdout: 'git version 2.47.1.windows.1\n' },
      'gh --version': { status: 0, stdout: 'gh version 2.65.0 (2026-01-15)\nhttps://github.com/cli/cli\n' },
      'ffmpeg -version': { status: 0, stdout: 'ffmpeg version 7.1-full_build-www.gyan.dev Copyright (c) 2000-2024\n' },
      'git config --get core.autocrlf': { status: 0, stdout: 'false\n' }
    };

    const runner = (cmd, args) => {
      const key = `${cmd} ${args.join(' ')}`;
      return mockOutputs[key] || { status: 1, stdout: '', stderr: 'not found' };
    };

    // Simulate 40 GB free out of 500 GB total (4096-byte blocks)
    const statfs = () => ({
      bsize: 4096,
      frsize: 4096,
      blocks: Math.round((500 * 1024 ** 3) / 4096),
      bavail: Math.round((40 * 1024 ** 3) / 4096),
      bfree: Math.round((40 * 1024 ** 3) / 4096)
    });

    const report = envCheck({
      runner,
      statfs,
      workspaceRoot: workspaceDir,
      platform: 'win32'
    });

    assert.equal(report.summary.totalTools, 11);
    assert.equal(report.summary.availableTools, 11);
    assert.deepEqual(report.summary.missingTools, []);
    assert.equal(report.summary.healthy, true);

    const byName = Object.fromEntries(report.tools.map((t) => [t.name, t]));
    assert.equal(byName.node.version, '24.19.0');
    assert.equal(byName['npm.cmd'].version, '11.17.0');
    assert.equal(byName.pnpm.version, '9.15.2');
    assert.equal(byName.bun.version, '1.2.4');
    assert.equal(byName.python.version, '3.12.8');
    assert.equal(byName.uv.version, '0.5.11');
    assert.equal(byName.cargo.version, '1.84.0');
    assert.equal(byName.go.version, '1.23.4');
    assert.equal(byName.git.version, '2.47.1.windows.1');
    assert.equal(byName.gh.version, '2.65.0');
    assert.equal(byName.ffmpeg.version, '7.1-full_build-www.gyan.dev');

    assert.equal(report.gitConfig.coreAutocrlf, 'false');
    assert.equal(report.gitConfig.note, 'OK');

    assert.equal(report.workspace.exists, true);
    assert.equal(report.workspace.freeGb, 40);
    assert.equal(report.workspace.totalGb, 500);
    assert.equal(report.workspace.diskStatus, 'ok');
    assert.equal(report.workspace.cacheDir.ready, true);
    assert.deepEqual(report.workspace.cacheDir.entries, ['pip', 'pnpm-store']);
    assert.deepEqual(report.workspace.siblingCaches, ['.npm-cache']);

    const formatted = formatEnvCheckReport(report);
    assert.match(formatted, /11\/11 available/);
    assert.match(formatted, /READY \(writable, 2 subdir\(s\)\)/);
  });
});

test('envCheck flags missing tools, Windows Store Python stub, core.autocrlf=true warning, and low disk space', async () => {
  await withTempFixture({}, (workspaceDir) => {
    const runner = (cmd, args) => {
      const key = `${cmd} ${args.join(' ')}`;
      if (key === 'node --version') {
        return { status: 0, stdout: 'v24.19.0\n' };
      }
      if (key === 'python --version') {
        return {
          status: 0,
          stdout: '',
          stderr: 'Python was not found; run without arguments to install from the Microsoft Store.'
        };
      }
      if (key === 'git --version') {
        return { status: 0, stdout: 'git version 2.47.0\n' };
      }
      if (key === 'git config --get core.autocrlf') {
        return { status: 0, stdout: 'true\n' };
      }
      return { status: 1, stdout: '', stderr: 'command not found' };
    };

    // Simulate 2.5 GB free (< 5 GB threshold) and missing .cache dir
    const statfs = () => ({
      bsize: 4096,
      frsize: 4096,
      blocks: Math.round((100 * 1024 ** 3) / 4096),
      bavail: Math.round((2.5 * 1024 ** 3) / 4096)
    });

    const report = envCheck({
      runner,
      statfs,
      workspaceRoot: workspaceDir,
      platform: 'win32'
    });

    assert.equal(report.summary.availableTools, 2);
    assert.ok(report.summary.missingTools.includes('python'));
    assert.ok(report.summary.missingTools.includes('ffmpeg'));
    assert.equal(report.summary.healthy, false);

    assert.equal(report.gitConfig.coreAutocrlf, 'true');
    assert.match(report.gitConfig.note, /converts LF to CRLF/);

    assert.equal(report.workspace.diskStatus, 'low');
    assert.equal(report.workspace.freeGb, 2.5);
    assert.equal(report.workspace.cacheDir.exists, false);
    assert.equal(report.workspace.cacheDir.ready, false);
  });
});
