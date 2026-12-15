import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.js';

const bin = fileURLToPath(new URL('../bin/repodoctor.js', import.meta.url));
const command = ['--', 'node', '--test', 'baseline.test.cjs'];
const local = {
  id: 'home', kind: 'local', environmentId: 'test-v1', os: process.platform, arch: process.arch,
  tools: { node: process.versions.node }, memoryMiB: 2048, diskMiB: 4096
};
const remote = { ...local, id: 'other', kind: 'remote' };

function captureCli(args) {
  let stdout = '';
  let stderr = '';
  const code = runCli(args, {
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } }
  });
  assert.equal(stderr, '');
  return { code, stdout };
}

function invoke(args) {
  const { code, stdout } = captureCli(args);
  return { code, report: JSON.parse(stdout) };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repodoctor-runners-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name) => path.join(dir, name);
  const repo = file('test checkout');
  function write(filename, content) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, typeof content === 'string' ? content : JSON.stringify(content));
    return filename;
  }
  const source = (name, value) => write(path.join(repo, name), value);
  const save = (name, value) => write(file(name), value);
  const inventory = (...runners) => save('machines.json', { schemaVersion: 1, runners });
  const input = inventory(local, remote);
  source('.git/HEAD', 'a'.repeat(40) + '\n');
  source('package.json', {
    engines: { node: '>=22' },
    scripts: { test: 'node -e "require(\'fs\').writeFileSync(\'../unwanted\', \'ran\')"' }
  });
  source('baseline.test.cjs', [
    "const test = require('node:test');",
    "const fs = require('node:fs');",
    "test('test inside the specified checkout', () => {",
    "  if (!fs.existsSync('package.json')) throw new Error('wrong directory');",
    "  fs.appendFileSync('../runs', '1');",
    "  console.log('private-output');",
    "});"
  ].join('\n'));
  const args = ['runners', repo, '--inventory', input];
  const run = (...extra) => invoke([...args, '--json', ...extra]);
  const rehearse = (name, cmd = command, id = local.id) =>
    run('--rehearse', id, '--record', file(name), ...cmd);
  const verify = (name, cmd = command) => run('--evidence', file(name), ...cmd);
  return { file, source, save, inventory, args, run, rehearse, verify };
}

function hasGap(report, code, subject, id = 'home') {
  const row = report.runners.find((r) => r.id === id);
  assert.ok(row.gaps.some((g) => g.code === code && (!subject || g.subject === subject)),
    'expected ' + code + ' for ' + id + ' in ' + JSON.stringify(row.gaps));
}

for (const flag of ['--help', '-h']) {
  test('runners ' + flag + ' shows runner usage without an inventory', () => {
    const { code, stdout } = captureCli(['runners', flag]);
    assert.equal(code, 0);
    assert.match(stdout, /repodoctor runners \[repoDir\] --inventory <file>/);
    assert.match(stdout, /--rehearse <local-id>/);
  });
}

for (const flag of ['--version', '-v']) {
  test('runners ' + flag + ' prints only the package version without an inventory', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const { code, stdout } = captureCli(['runners', flag]);
    assert.equal(code, 0);
    assert.equal(stdout, pkg.version + '\n');
  });
}

test('runners rejects a second checkout, unknown options and malformed option values', (t) => {
  const f = fixture(t);
  const requirements = f.save('needs.json', { schemaVersion: 1, memoryMiB: 1024 });
  for (const [args, message] of [
    [[f.file('test checkout')], 'Specify only one repository directory.'],
    [['--unknown', requirements], 'Unknown runners option.'],
    [['-xrequirements', requirements], 'Unknown runners option.'],
    [['--requirements'], 'Provide a value for --requirements.'],
    [['--requirements='], 'Provide a value for --requirements.'],
    [['--requirements', '--json'], 'Provide a value for --requirements.']
  ]) {
    const { code, report } = f.run(...args);
    assert.equal(code, 1, args.join(' '));
    assert.equal(report.status, 'error');
    assert.deepEqual(report.error, { code: 'invalid_arguments', message }, args.join(' '));
  }
});

test('static plan reads manifests, intersects constraints and explains every gap', (t) => {
  const f = fixture(t);
  f.source('package.json', {
    os: ['linux', '!darwin'], cpu: ['x64'], engines: { node: '>=22 <25' }, packageManager: 'pnpm@9.5.1',
    dependencies: { '@scope/lib': '^2.0.0' }, devDependencies: { tester: '~1.3.0' }
  });
  f.source('.nvmrc', '# preferred\n24\n');
  f.source('pnpm-lock.yaml', 'lockfileVersion: 9');
  const good = {
    ...remote, id: 'build', os: 'linux', arch: 'x64', osVersion: '6.8.1', memoryMiB: 4096,
    tools: { node: '24.2.0', pnpm: '9.5.1' }, dependencies: { 'npm:@scope/lib': '2.1.0', 'npm:tester': '1.3.1' }
  };
  const bad = {
    ...good, id: 'bad', os: 'darwin', arch: 'arm64', osVersion: '5.1.0', memoryMiB: 2000, diskMiB: 0,
    tools: { node: '22.2.0', pnpm: '9.5.0' }, dependencies: { 'npm:@scope/lib': '3.0.0' }
  };
  const input = f.save('needs', { schemaVersion: 1, osVersion: '>=6', memoryMiB: 4096, diskMiB: 4096 });
  f.inventory(bad, good);
  const { code, report } = f.run('--requirements', input);
  assert.equal(code, 2);
  assert.equal(report.bestRunner, null);
  assert.equal(report.bestCandidate, 'build');
  assert.equal(report.runners[0].status, 'needs_baseline');
  assert.deepEqual(report.requirements.tools.node, ['24', '>=22 <25']);
  for (const subject of ['tools.node', 'tools.pnpm', 'dependencies.npm:@scope/lib', 'osVersion']) {
    hasGap(report, 'version_mismatch', subject, 'bad');
  }
  for (const key of ['memoryMiB', 'diskMiB']) hasGap(report, 'insufficient_resource', key, 'bad');
  hasGap(report, 'missing_fact', 'dependencies.npm:tester', 'bad');
  hasGap(report, 'os_mismatch', 'os', 'bad');
  hasGap(report, 'arch_mismatch', 'arch', 'bad');
  f.inventory(good, bad);
  assert.deepEqual(f.run('--requirements', input).report, report);
});

test('missing facts and unknown ranges never pass, explicit replacements and added tools work', (t) => {
  const f = fixture(t);
  f.inventory({ id: 'home', kind: 'remote' });
  const { report } = f.run();
  assert.equal(report.bestCandidate, null);
  for (const key of ['environmentId', 'os', 'memoryMiB', 'diskMiB', 'tools.node']) {
    hasGap(report, 'missing_fact', key);
  }
  f.source('package.json', { dependencies: { lib: 'file:../private-path' }, engines: { node: 'lts/*' } });
  f.inventory({ ...remote, tools: { node: '22.1.0', npm: '10.0.0' }, dependencies: { 'npm:lib': '1.0.0' } });
  const blocked = f.run().report;
  assert.equal(blocked.bestCandidate, null);
  assert.doesNotMatch(JSON.stringify(blocked), /private-path/);
  hasGap(blocked, 'unsupported_range', 'tools.node', 'other');
  hasGap(blocked, 'unsupported_range', 'dependencies.npm:lib', 'other');
  const needs = { schemaVersion: 1, tools: { node: '22.x', git: '*' }, dependencies: { 'npm:lib': '1.0.0' } };
  const path = f.save('req', needs);
  hasGap(f.run('--requirements', path).report, 'missing_fact', 'tools.git', 'other');
  f.inventory({ ...remote, tools: { node: '22.1.0', npm: '10.0.0', git: '2.0' }, dependencies: { 'npm:lib': '1.0.0' } });
  assert.equal(f.run('--requirements', path).report.bestCandidate, 'other');
});

test('polyglot root requirements include installed dependencies and toolchain minima', (t) => {
  const f = fixture(t);
  f.source('pyproject.toml', '[project]\nrequires-python = ">=3.11,<3.14"\ndependencies = ["My_lib>=1.2"]');
  f.source('requirements.txt', 'pytest==8.2.0 # test\n');
  f.source('uv.lock', '');
  f.source('Cargo.toml', '[package]\nrust-version = "1.75"\n[dependencies]\nserde = "1.0"');
  f.source('go.mod', 'module demo\ngo 1.22\ntoolchain go1.22.3\nrequire (\n example.org/lib v1.0.2\n)');
  f.source('CMakeLists.txt', 'cmake_minimum_required(VERSION 3.20)');
  const tools = { ...remote.tools, python: '3.12.1', uv: '0.5.0', rust: '1.78.0', cargo: '1.78.0',
    go: '1.22.4', cmake: '3.24.0' };
  const dependencies = {
    'pypi:my-lib': '1.3.0', 'pypi:pytest': '8.2.0', 'cargo:serde': '1.0.2', 'go:example.org/lib': '1.0.2'
  };
  f.inventory({ ...remote, tools, dependencies });
  assert.equal(f.run().report.bestCandidate, 'other');
  f.inventory({ ...remote, tools: { ...tools, go: '1.22.1', python: '3.9.9', rust: '1.72.0' } });
  const { report } = f.run();
  for (const key of ['go', 'python', 'rust']) hasGap(report, 'version_mismatch', 'tools.' + key, 'other');
  for (const key of Object.keys(dependencies)) hasGap(report, 'missing_fact', 'dependencies.' + key, 'other');
});

test('CLI dry run is inert. Opt-in runs a real test once and saved evidence stays runner-specific', (t) => {
  const f = fixture(t);
  function cli(extra) {
    return spawnSync(process.execPath, [bin, ...f.args, ...extra], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  }
  const plan = cli(command);
  assert.equal(plan.status, 2);
  assert.match(plan.stdout, /Dispatch: blocked/);
  assert.match(plan.stdout, /baseline_missing/);
  assert.equal(fs.existsSync(f.file('runs')), false);
  const result = cli(['--json', '--rehearse', 'home', '--record', f.file('pass'), ...command]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-output|baseline\.test\.cjs/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.bestRunner, 'home');
  assert.equal(report.baseline.status, 'passed');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('pass'), 'utf8')), report.baseline);
  hasGap(report, 'baseline_missing', null, 'other');
  const reuse = f.verify('pass');
  assert.equal(reuse.code, 0);
  assert.equal(reuse.report.bestRunner, 'home');
  assert.equal(reuse.report.baseline, null);
  assert.equal(f.rehearse('pass').report.error.code, 'record_unavailable');
  assert.equal(fs.readFileSync(f.file('runs'), 'utf8'), '1');
  assert.equal(fs.existsSync(f.file('unwanted')), false);
});

test('literal argv tail preserves option names, whitespace and shell metacharacters', (t) => {
  const f = fixture(t);
  f.source('echo.cjs', "require('node:fs').writeFileSync('../arguments', JSON.stringify(process.argv.slice(2)))");
  const args = ['--help', '--json', '--inventory', 'a b', '&& echo surprise', '$(echo text)', '>output', '--'];
  const run = f.rehearse('echo', ['--', 'node', 'echo.cjs', ...args]);
  assert.equal(run.code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('arguments'), 'utf8')), args);
  assert.doesNotMatch(JSON.stringify(run.report), /surprise/);
});

test('failure and timeout are durable, never reusable, and a new rehearsal can recover', (t) => {
  const f = fixture(t);
  const fail = ['--', 'node', '-e', "if (!require('fs').existsSync('../ready')) process.exit(7)"];
  const failed = f.rehearse('failed', fail);
  assert.equal(failed.code, 3);
  assert.equal(failed.report.baseline.status, 'failed');
  assert.equal(failed.report.baseline.exitCode, 7);
  hasGap(f.verify('failed', fail).report, 'baseline_failed');
  const slow = ['--', 'node', '-e', 'setTimeout(() => {}, 30000)'];
  const timed = f.rehearse('timeout', ['--timeout-ms', '100', ...slow]);
  assert.equal(timed.code, 3);
  assert.equal(timed.report.baseline.status, 'timeout');
  assert.equal(timed.report.bestRunner, null);
  hasGap(f.verify('timeout', slow).report, 'baseline_timeout');
  f.save('ready', '');
  assert.equal(f.rehearse('retry', fail).code, 0);
  assert.equal(f.verify('retry', fail).code, 0);
});

test('receipt validation rejects revisions, working edits, command, host, environment and job changes', (t) => {
  const f = fixture(t);
  f.source('.git/HEAD', 'ref: refs/heads/test\n');
  f.source('.git/refs/heads/test', 'a'.repeat(40));
  f.source('untracked', 'abc');
  const cmd = ['--', 'node', '-e', 'process.exit(0)'];
  const { report } = f.rehearse('ok', cmd);
  assert.equal(report.baseline.revision, 'a'.repeat(40));
  const verify = () => f.verify('ok', cmd).report;
  f.source('.git/refs/heads/test', 'b'.repeat(40));
  hasGap(verify(), 'baseline_mismatch_revision');
  f.source('.git/refs/heads/test', 'a'.repeat(40));
  f.source('untracked', 'xzy');
  hasGap(verify(), 'baseline_mismatch_contentHash');
  f.source('untracked', 'abc');
  f.source('new-file', 'content');
  hasGap(verify(), 'baseline_mismatch_contentHash');
  f.source('new-file', 'changed');
  const next = f.rehearse('next', cmd);
  const pass = next.report.baseline;
  assert.equal(next.code, 0);
  hasGap(f.verify('next', [...cmd, 'another']).report, 'baseline_mismatch_commandHash');
  const overrides = f.save('override', { schemaVersion: 1, diskMiB: 1025 });
  hasGap(f.verify('next', ['--requirements', overrides, ...cmd]).report, 'baseline_mismatch_requirementsHash');
  for (const field of [{ environmentId: 'test-v2' }, { tools: { ...local.tools, npm: '11.0.0' } },
    { dependencies: { 'npm:lib': '1.0.1' } }, { memoryMiB: 4096 }]) {
    f.inventory({ ...local, ...field });
    hasGap(f.verify('next', cmd).report, 'baseline_mismatch_environmentHash');
  }
  f.inventory(local, remote);
  f.save('changed', { ...pass, hostHash: 'f'.repeat(64) });
  hasGap(f.verify('changed', cmd).report, 'baseline_mismatch_hostHash');
  f.save('changed', { ...pass, runnerId: 'other' });
  hasGap(f.verify('changed', cmd).report, 'baseline_mismatch_environmentHash', null, 'other');
  assert.equal(f.verify('next', cmd).code, 0);
});

test('expired, future, malformed, ambiguous and inconsistent successes fail closed', (t) => {
  const f = fixture(t);
  const cmd = ['--', 'node', '-e', 'process.exit(0)'];
  const pass = f.rehearse('ok', cmd).report.baseline;
  const day = 86400000;
  const shift = (ms) => ({
    completedAt: new Date(Date.parse(pass.completedAt) + ms).toISOString(),
    expiresAt: new Date(Date.parse(pass.expiresAt) + ms).toISOString()
  });
  for (const [change, code] of [
    [shift(-2 * day), 'baseline_expired'], [shift(day), 'baseline_future'],
    [{ expiresAt: shift(day).expiresAt }, 'baseline_invalid'], [{ expiresAt: null }, 'baseline_invalid'],
    [{ exitCode: 1 }, 'baseline_invalid'], [{ signal: 'SIGTERM' }, 'baseline_invalid'],
    [{ status: 'yes' }, 'baseline_invalid'], [{ errorCode: 'ETIMEDOUT' }, 'baseline_invalid']
  ]) {
    f.save('changed', { ...pass, ...change });
    const attempt = f.verify('changed', cmd);
    assert.equal(attempt.code, 2);
    assert.equal(attempt.report.bestRunner, null);
    hasGap(attempt.report, code);
  }
  const duplicate = f.run('--evidence', f.file('ok'), '--evidence', f.file('changed'), ...cmd);
  assert.equal(duplicate.report.error.code, 'duplicate_evidence');
  f.save('wrong', { ...pass, schemaVersion: 0 });
  assert.equal(f.verify('wrong', cmd).report.error.code, 'unsupported_schema');
});

test('duplicate receipt keys block dispatch and a clean receipt can be retried', (t) => {
  const f = fixture(t);
  const run = f.rehearse('pass');
  assert.equal(run.code, 0);
  const pass = run.report.baseline;
  for (const member of [
    '"status":"failed"',
    '"commandHash":"wrong"',
    '"command\\u0048ash" : "wrong"',
    '"extra":[{"state":1,"st\\u0061te":2}]'
  ]) {
    f.save('copy', '{' + member + ',' + JSON.stringify(pass).slice(1));
    const { code, report } = f.verify('copy');
    assert.equal(code, 1, member);
    assert.equal(report.status, 'error');
    assert.equal(report.error.code, 'duplicate_key');
    assert.equal(report.error.message, 'Use unique object keys in evidence.', member);
    assert.equal(report.bestRunner, undefined);
  }
  f.save('copy', pass);
  const retry = f.verify('copy');
  assert.equal(retry.code, 0);
  assert.equal(retry.report.bestRunner, 'home');
  assert.equal(fs.readFileSync(f.file('runs'), 'utf8'), '1');
});

test('duplicate keys are scoped to each object and quoted text is never a key', (t) => {
  const f = fixture(t);
  const needs = f.save('needs.json', '{"schemaVersion":1,"tools":{"node":"99","n\\u006fde":"*"}}');
  const result = f.run('--requirements', needs);
  assert.equal(result.code, 1);
  assert.equal(result.report.error.code, 'duplicate_key');
  assert.equal(result.report.error.message, 'Use unique object keys in requirements.');
  f.source('package.json', {
    engines: { node: '>=22' }, volta: { node: process.versions.node },
    scripts: { test: 'text {"node":1,"node":2} with a backslash \\' }
  });
  const plan = f.run();
  assert.equal(plan.code, 2);
  assert.deepEqual(plan.report.runners.map((r) => r.compatible), [true, true]);
});

test('remote runners need supplied evidence and eligible ties use memory, disk, then ordinal ID', (t) => {
  const f = fixture(t);
  const cmd = ['--', 'node', '-e', 'process.exit(0)'];
  const machines = ['b', 'a', 'c', 'd'].map((id) => ({
    ...remote, id, memoryMiB: id === 'd' ? 2048 : 4096, diskMiB: id === 'c' ? 2048 : 4096
  }));
  // Simulate transferring each receipt from the machine where its ID is local.
  for (const machine of machines) {
    f.inventory({ ...machine, kind: 'local' });
    assert.equal(f.rehearse(machine.id, cmd, machine.id).code, 0);
  }
  f.inventory(...machines);
  assert.equal(f.run(...cmd).report.bestRunner, null);
  assert.equal(f.verify('d', cmd).report.bestRunner, 'd');
  const inputs = machines.flatMap(({ id }) => ['--evidence', f.file(id)]);
  const ready = f.run(...inputs, ...cmd);
  assert.equal(ready.code, 0);
  assert.equal(ready.report.bestRunner, 'a');
  assert.deepEqual(ready.report.runners.map((r) => r.id), ['a', 'b', 'c', 'd']);
  f.inventory(...machines.reverse());
  assert.deepEqual(f.run(...inputs, ...cmd), ready);
  assert.equal(f.rehearse('new', cmd, 'a').report.error.code, 'local_only');
  assert.equal(fs.existsSync(f.file('new')), false);
});

test('a command modifying the checkout invalidates local and supplied remote results', (t) => {
  const f = fixture(t);
  const cmd = ['--', 'node', '-e',
    "const fs = require('fs'); if (fs.existsSync('../modify')) fs.writeFileSync('change', 'x')"];
  f.inventory({ ...remote, kind: 'local' });
  assert.equal(f.rehearse('elsewhere', cmd, 'other').code, 0);
  f.save('modify', '');
  f.inventory(local, remote);
  const result = f.rehearse('edited', ['--evidence', f.file('elsewhere'), ...cmd]);
  assert.equal(result.code, 3);
  assert.equal(result.report.bestRunner, null);
  assert.equal(result.report.baseline.status, 'invalidated');
  hasGap(result.report, 'checkout_changed', null, 'other');
  hasGap(f.verify('edited', cmd).report, 'baseline_mismatch_contentHash');
});

test('reject ambiguous execution, unsupported inputs and in-checkout records before spawning', (t) => {
  const f = fixture(t);
  const record = f.file('blocked');
  for (const [args, code] of [
    [['--rehearse', 'home', '--record', record], 'missing_command'],
    [['--rehearse', 'home', ...command], 'invalid_arguments'],
    [['--record', record, ...command], 'invalid_arguments'],
    [['--rehearse', 'other', '--record', record, ...command], 'local_only'],
    [['--rehearse', 'home', '--record', record, '--timeout-ms', '0', ...command], 'invalid_timeout'],
    [['--rehearse', 'home', '--record', record, '--', './tool'], 'invalid_executable'],
    [['--rehearse', 'home', '--record', f.file('test checkout/proof'), ...command], 'record_location'],
    [['--inventory', f.file('machines.json')], 'invalid_arguments'],
    [['--evidence', record], 'missing_command']
  ]) {
    const result = f.run(...args);
    assert.equal(result.code, 1);
    assert.equal(result.report.error.code, code);
  }
  f.inventory({ ...local, diskMiB: 1 });
  const blocked = f.rehearse('blocked');
  assert.equal(blocked.code, 3);
  assert.equal(blocked.report.baseline, null);
  hasGap(blocked.report, 'insufficient_resource', 'diskMiB');
  f.inventory({ ...local, command: ['node', 'baseline.test.cjs'] });
  assert.equal(f.rehearse('blocked').report.error.code, 'invalid_schema');
  f.inventory(remote, remote);
  assert.equal(f.run().report.error.code, 'invalid_runner_id');
  f.inventory(local, { ...local, id: 'two' });
  assert.equal(f.run().report.error.code, 'invalid_kind');
  f.save('machines.json', { schemaVersion: 2, runners: [local] });
  assert.equal(f.run().report.error.code, 'unsupported_schema');
  f.inventory(local);
  f.source('.git/HEAD', 'ref: refs/heads/unborn');
  assert.equal(f.rehearse('blocked').report.error.code, 'missing_revision');
  f.source('package.json', '{ "untrusted-value');
  const invalid = f.run();
  assert.equal(invalid.report.error.code, 'invalid_json');
  assert.doesNotMatch(JSON.stringify(invalid), /untrusted-value/);
  assert.equal(fs.existsSync(f.file('runs')), false);
  assert.equal(fs.existsSync(record), false);
});

test('unsafe or incomplete checkout data and local inventory drift stop before any test', (t) => {
  const f = fixture(t);
  for (const [update, code] of [
    [{ os: process.platform === 'linux' ? 'win32' : 'linux' }, 'local_os_mismatch'],
    [{ tools: { node: '99.0.0' } }, 'local_runtime_mismatch'],
    [{ environmentId: 'unknown' }, 'missing_fact']
  ]) {
    f.inventory({ ...local, ...update });
    const attempt = f.rehearse('never');
    assert.equal(attempt.code, 3);
    hasGap(attempt.report, code);
  }
  f.inventory(local);
  f.source('pyproject.toml', '[__proto__]\nexample = 1');
  assert.equal(f.run().report.error.code, 'invalid_manifest');
  f.source('pyproject.toml', '[project]\ndependencies = []');
  f.source('.env', 'EXAMPLE=do-not-read');
  const attempt = f.rehearse('never');
  assert.equal(attempt.report.error.code, 'unsafe_checkout');
  assert.doesNotMatch(JSON.stringify(attempt), /do-not-read/);
  assert.equal(fs.existsSync(f.file('never')), false);
  assert.equal(fs.existsSync(f.file('runs')), false);
});

test('an unknown project needs explicit tools. A packed Git ref can identify its revision', (t) => {
  const f = fixture(t);
  const unknown = f.file('other checkout');
  f.save('other checkout/.git/HEAD', 'ref: refs/heads/branch\n');
  f.save('other checkout/.git/packed-refs', 'c'.repeat(40) + ' refs/heads/branch\n');
  const args = ['--json', 'runners', unknown, '--inventory=' + f.file('machines.json')];
  const plan = invoke(args).report;
  assert.equal(plan.checkout.revision, 'c'.repeat(40));
  assert.equal(plan.bestCandidate, null);
  hasGap(plan, 'requirement_unknown', 'toolchain');
  const needs = f.save('req', { schemaVersion: 1, tools: { node: '>=22' } });
  assert.equal(invoke([...args, '--requirements', needs]).report.bestCandidate, 'home');
});
