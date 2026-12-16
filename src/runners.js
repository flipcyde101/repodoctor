import fs from 'node:fs';
import { binding, evidenceGap, rehearse, revision, snapshot } from './runner-evidence.js';
import { checkKeys, localPath, namePattern, object, readDocument, requireInput, validId } from './runner-input.js';
import { deriveRequirements } from './runner-requirements.js';
import { parseRange } from './runner-versions.js';

const systems = ['aix', 'android', 'darwin', 'freebsd', 'linux', 'openbsd', 'sunos', 'win32'];
const architectures = ['arm', 'arm64', 'ia32', 'loong64', 'mips', 'mipsel', 'ppc', 'ppc64', 'riscv64', 's390', 's390x', 'x64'];
const numericVersion = parseRange('*');
const fields = ['id', 'kind', 'environmentId', 'os', 'osVersion', 'arch', 'memoryMiB', 'diskMiB', 'tools', 'dependencies'];

function inventory(file) {
  const doc = readDocument(file, 'inventory');
  checkKeys(doc, ['schemaVersion', 'runners'], 'inventory');
  requireInput(Array.isArray(doc.runners) && doc.runners.length > 0, 'invalid_inventory',
    'Provide at least one candidate in runners.');
  const ids = new Set();
  let local = false;
  for (const runner of doc.runners) {
    checkKeys(runner, fields, 'runner');
    requireInput(validId(runner.id) && !ids.has(runner.id), 'invalid_runner_id', 'Use unique runner IDs.');
    ids.add(runner.id);
    requireInput(runner.kind === 'remote' || (runner.kind === 'local' && !local),
      'invalid_kind', 'Set kind to remote or local. At most one runner can be local.');
    if (runner.kind === 'local') local = true;
    for (const key of ['tools', 'dependencies']) {
      const map = runner[key];
      requireInput(map == null || (object(map) && Object.keys(map).every((k) => namePattern.test(k))),
        'invalid_inventory', `Supply ${key} as a map of names to installed versions.`);
    }
  }
  return doc.runners;
}

function platformMatches(allowed, actual) {
  const positive = allowed.filter((value) => !value.startsWith('!'));
  return !allowed.includes('!' + actual) && (!positive.length || positive.includes(actual));
}

function checkFacts(runner, job) {
  const gaps = job.unresolved.map((subject) => ({ code: 'requirement_unknown', subject }));
  const add = (code, subject, required, actual = null) => gaps.push({ code, subject, required, actual });
  if (!validId(runner.environmentId) || /^(unknown|none|null|unspecified)$/i.test(runner.environmentId)) {
    add('missing_fact', 'environmentId', 'unique environment revision');
  }
  if (!systems.includes(runner.os)) add('missing_fact', 'os', job.os.length ? job.os : systems);
  else if (!platformMatches(job.os, runner.os)) add('os_mismatch', 'os', job.os, runner.os);
  if (job.arch.length) {
    if (!architectures.includes(runner.arch)) add('missing_fact', 'arch', job.arch);
    else if (!platformMatches(job.arch, runner.arch)) add('arch_mismatch', 'arch', job.arch, runner.arch);
  }
  if (job.osVersion) {
    if (!numericVersion(runner.osVersion)) add('missing_fact', 'osVersion', job.osVersion);
    else if (!parseRange(job.osVersion)(runner.osVersion)) {
      add('version_mismatch', 'osVersion', job.osVersion, runner.osVersion);
    }
  }
  for (const key of ['memoryMiB', 'diskMiB']) {
    const value = runner[key];
    if (!Number.isSafeInteger(value) || value < 0) add('missing_fact', key, job[key]);
    else if (value < job[key]) add('insufficient_resource', key, job[key], value);
  }
  for (const key of ['tools', 'dependencies']) {
    for (const [name, ranges] of Object.entries(job[key])) {
      const subject = key + '.' + name;
      const installed = runner[key]?.[name];
      if (ranges.includes('unsupported')) add('unsupported_range', subject, 'explicit range override');
      else if (!numericVersion(installed)) add('missing_fact', subject, ranges);
      else if (!ranges.every((range) => parseRange(range)(installed))) {
        add('version_mismatch', subject, ranges, installed);
      }
    }
  }
  if (runner.kind === 'local') {
    if (runner.os !== process.platform) add('local_os_mismatch', 'os', process.platform);
    if (runner.arch !== undefined && runner.arch !== process.arch) add('local_arch_mismatch', 'arch', process.arch);
    if (runner.tools?.node !== undefined && runner.tools.node !== process.versions.node) {
      add('local_runtime_mismatch', 'tools.node', process.versions.node);
    }
  }
  return gaps;
}

function loadEvidence(options, runners) {
  const records = new Map();
  for (const file of options.evidence) {
    const record = readDocument(file, 'evidence');
    requireInput(runners.some((r) => r.id === record.runnerId), 'unknown_runner',
      'Use evidence for a runner in this inventory.');
    requireInput(!records.has(record.runnerId) && record.runnerId !== options.rehearse, 'duplicate_evidence',
      'Use only the latest receipt per runner. Omit old receipts when rehearsing again.');
    records.set(record.runnerId, record);
  }
  return records;
}

function rank(a, b) {
  return Number(b.eligible) - Number(a.eligible) || Number(b.compatible) - Number(a.compatible) ||
    b.memoryMiB - a.memoryMiB || b.diskMiB - a.diskMiB || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function matchRunners(options) {
  const runners = inventory(options.inventory);
  if (options.rehearse) {
    requireInput(runners.some((r) => r.id === options.rehearse && r.kind === 'local'), 'local_only',
      'Use --rehearse with the ID of the local runner only.');
  }
  const records = loadEvidence(options, runners);
  const overrides = options.requirements ? readDocument(options.requirements, 'requirements') : {};
  const root = fs.realpathSync.native(localPath(options.repoDir));
  requireInput(fs.statSync(root).isDirectory(), 'invalid_checkout', 'Provide a repository directory.');
  const checkout = options.argv.length ? snapshot(root) : { revision: revision(root), contentHash: null };
  const job = deriveRequirements(root, overrides);
  const candidates = runners.map((runner) => {
    const gaps = checkFacts(runner, job);
    return {
      id: runner.id, kind: runner.kind, compatible: !gaps.length, gaps,
      memoryMiB: Number.isSafeInteger(runner.memoryMiB) ? runner.memoryMiB : null,
      diskMiB: Number.isSafeInteger(runner.diskMiB) ? runner.diskMiB : null
    };
  });
  let baseline = null;
  let unchanged = true;
  const target = candidates.findIndex((r) => r.id === options.rehearse);
  if (candidates[target]?.compatible) {
    const result = rehearse(root, binding(runners[target], checkout, job, options.argv), options);
    baseline = result.receipt;
    unchanged = result.unchanged;
    records.set(baseline.runnerId, baseline);
  }
  const now = Date.now();
  for (const [index, row] of candidates.entries()) {
    const record = records.get(row.id);
    const issue = record ? evidenceGap(record, binding(runners[index], checkout, job, options.argv), now)
      : 'baseline_missing';
    if (issue) row.gaps.push({ code: issue });
    else row.expiresAt = record.expiresAt;
    if (!unchanged) row.gaps.push({ code: 'checkout_changed' });
    row.eligible = row.gaps.length === 0;
    row.status = row.eligible ? 'ready' : !unchanged || !row.compatible ? 'blocked' : 'needs_baseline';
  }
  candidates.sort(rank);
  const bestRunner = candidates.find((r) => r.eligible)?.id ?? null;
  return {
    schemaVersion: 1, status: bestRunner ? 'ready' : 'blocked', checkout, requirements: job,
    bestRunner, bestCandidate: unchanged ? candidates.find((r) => r.compatible)?.id ?? null : null,
    runners: candidates, baseline
  };
}

export function formatRunnerReport(report) {
  const lines = [
    `Dispatch: ${report.bestRunner ?? 'blocked'}`,
    `Best compatible candidate: ${report.bestCandidate ?? 'none'}`,
    `Requirements: ${report.requirements.memoryMiB} MiB memory, ${report.requirements.diskMiB} MiB disk`
  ];
  for (const row of report.runners) {
    lines.push(`${row.id} (${row.kind})  ${row.status}${row.expiresAt ? '  baseline expires ' + row.expiresAt : ''}`);
    for (const gap of row.gaps) {
      const detail = gap.subject ? ` ${gap.subject}` : '';
      const facts = gap.required != null ? ` (need ${gap.required}, found ${gap.actual ?? 'unknown'})` : '';
      lines.push(`  - ${gap.code}${detail}${facts}`);
    }
  }
  if (report.baseline) {
    const b = report.baseline;
    lines.push(`Rehearsal on ${b.runnerId}: ${b.status}, ${b.durationMs} ms, exit ${b.exitCode ?? b.errorCode ?? b.signal}`);
  }
  if (!report.bestRunner) lines.push('Resolve gaps, then supply fresh --evidence or --rehearse the local runner.');
  return lines.join('\n');
}
