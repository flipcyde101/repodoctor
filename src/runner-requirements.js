import fs from 'node:fs';
import path from 'node:path';
import { parseCMakeLists, parseGoMod, parseMinimalToml } from './parsers.js';
import { checkKeys, namePattern, object, parseDocument, readText, requireInput, validId } from './runner-input.js';
import { parseRange } from './runner-versions.js';

function platforms(values) {
  requireInput(Array.isArray(values) && values.length > 0 &&
    values.every((v) => typeof v === 'string' && validId(v.replace(/^!/, ''))),
  'invalid_platform', 'Use a nonempty list of platform names, optionally prefixed with !.');
  return values;
}

function firstLine(text) {
  return text.split(/\r?\n/).map((s) => s.split('#')[0].trim()).find(Boolean) ?? '';
}

function toml(text) {
  // Older versions of the shared lightweight parser use plain objects for tables.
  for (const [, section] of text.matchAll(/^[ \t]*\[([^\]\r\n]+)\]/gm)) {
    requireInput(!Object.hasOwn(Object.prototype, section.trim()), 'invalid_manifest', 'Unsupported TOML table name.');
  }
  return parseMinimalToml(text).sections;
}

export function deriveRequirements(root, overrides = {}) {
  const job = {
    sources: [], os: [], arch: [], memoryMiB: 1024, diskMiB: 1024,
    tools: Object.create(null), dependencies: Object.create(null), unresolved: []
  };
  const read = (name) => {
    const text = readText(path.join(root, name), name, true);
    if (text !== null) job.sources.push(name);
    return text;
  };
  const present = (name) => {
    const info = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (!info) return false;
    requireInput(info.isFile(), 'invalid_manifest', `Expected a regular ${name} file.`);
    job.sources.push(name);
    return true;
  };
  function add(map, name, range, replace = false) {
    requireInput(namePattern.test(name), 'invalid_name', 'Check tool or dependency names.');
    const supported = parseRange(range) !== null;
    requireInput(!replace || supported, 'invalid_range', `Use a supported version range for ${name}.`);
    // Do not expose a URL, local path or other arbitrary manifest value.
    const value = supported ? range.trim().replace(/\s+/g, ' ') : 'unsupported';
    if (replace || !map[name] || map[name][0] === '*') map[name] = [value];
    else if (value !== '*' && !map[name].includes(value)) map[name].push(value);
  }
  const tool = (key, range = '*') => add(job.tools, key, range);
  const dependency = (key, range) => add(job.dependencies, key, range);

  const pkgText = read('package.json');
  const pkg = pkgText === null ? {} : parseDocument(pkgText, 'package.json');
  if (pkgText !== null) tool('node');
  for (const pin of ['.nvmrc', '.node-version', '.python-version']) {
    const content = read(pin);
    if (content !== null) tool(pin === '.python-version' ? 'python' : 'node', firstLine(content));
  }
  if (pkg.os !== undefined) job.os = platforms(pkg.os);
  if (pkg.cpu !== undefined) job.arch = platforms(pkg.cpu);
  for (const key of ['engines', 'volta', 'dependencies', 'devDependencies', 'peerDependencies']) {
    if (pkg[key] === undefined) continue;
    requireInput(object(pkg[key]), 'invalid_manifest', `Check package.json ${key}.`);
    for (const [name, range] of Object.entries(pkg[key])) {
      if (key === 'engines' || key === 'volta') tool(name, range);
      else dependency(`npm:${name}`, range);
    }
  }
  if (pkg.packageManager !== undefined) {
    const match = typeof pkg.packageManager === 'string' &&
      /^(npm|yarn|pnpm|bun)@([^+]+)(?:\+sha\d+\.[a-f0-9]+)?$/.exec(pkg.packageManager);
    requireInput(match, 'invalid_manifest', 'Check package.json packageManager and its version.');
    tool(match[1], match[2]);
  }
  for (const [file, manager] of Object.entries({
    'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm', 'pnpm-lock.yaml': 'pnpm',
    'pnpm-workspace.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun'
  })) {
    if (present(file)) {
      tool('node');
      tool(manager);
    }
  }
  if (Object.keys(job.dependencies).length && !['npm', 'yarn', 'pnpm', 'bun'].some((pm) => job.tools[pm])) {
    tool('npm');
  }

  const pythonDependency = (line) => {
    const match = typeof line === 'string' && /^[\w.-]+/.exec(line.trim());
    if (!match) job.unresolved.push('python_dependency');
    else dependency(`pypi:${match[0].toLowerCase().replace(/[_.-]+/g, '-')}`, line.trim().slice(match[0].length).trimStart() || '*');
  };
  const py = read('pyproject.toml');
  const requirements = read('requirements.txt');
  const uv = present('uv.lock');
  if (py !== null || requirements !== null || uv) {
    const sections = toml(py ?? '');
    tool('python', sections.project?.['requires-python'] ?? '*');
    tool(uv || sections['tool.uv'] ? 'uv' : 'pip');
    const dependencies = sections.project?.dependencies ?? [];
    requireInput(Array.isArray(dependencies), 'invalid_manifest', 'Check pyproject.toml project dependencies.');
    dependencies.forEach(pythonDependency);
    for (const [name, range] of Object.entries(sections['tool.poetry.dependencies'] ?? {})) {
      if (name === 'python') tool('python', range);
      else dependency(`pypi:${name.toLowerCase().replace(/[_.-]+/g, '-')}`, range);
    }
    for (const line of (requirements ?? '').split(/\r?\n/)) {
      const spec = line.split('#')[0].trim();
      if (spec.startsWith('-')) job.unresolved.push('requirements_directive');
      else if (spec) pythonDependency(spec);
    }
  }

  const cargo = read('Cargo.toml');
  if (cargo !== null) {
    const sections = toml(cargo);
    const min = sections.package?.['rust-version'] ?? sections['workspace.package']?.['rust-version'];
    tool('rust', min === undefined ? '*' : `>=${min}`);
    tool('cargo');
    for (const section of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
      for (const [name, spec] of Object.entries(sections[section] ?? {})) {
        const version = object(spec) ? spec.version : spec;
        dependency(`cargo:${name}`, typeof version === 'string' && /^\d+(\.\d+){0,2}$/.test(version)
          ? `^${version}` : version);
      }
    }
  }
  const go = read('go.mod');
  if (go !== null) {
    const mod = parseGoMod(go);
    tool('go', mod.goVersion ? `>=${mod.goVersion}` : '*');
    if (mod.toolchain) tool('go', `>=${mod.toolchain.replace(/^go/, '')}`);
    let block = false;
    for (const raw of go.split(/\r?\n/)) {
      const line = raw.split('//')[0].trim();
      if (!line) continue;
      if (/^require\s*\($/.test(line)) block = true;
      else if (line === ')') block = false;
      else if (block || /^require\s/.test(line)) {
        const [name, version] = line.replace(/^require\s+/, '').split(/\s+/);
        dependency(`go:${name}`, version);
      }
    }
  }
  const cmake = read('CMakeLists.txt');
  if (cmake !== null) {
    const { cmakeMinimumVersion } = parseCMakeLists(cmake);
    tool('cmake', cmakeMinimumVersion ? `>=${cmakeMinimumVersion}` : '*');
  }

  checkKeys(overrides, ['schemaVersion', 'os', 'arch', 'osVersion', 'memoryMiB', 'diskMiB', 'tools', 'dependencies'],
    'requirements');
  for (const key of ['os', 'arch']) {
    if (key in overrides) job[key] = platforms(overrides[key]);
  }
  if ('osVersion' in overrides) {
    requireInput(parseRange(overrides.osVersion), 'invalid_range', 'Use a numeric OS version range.');
    job.osVersion = overrides.osVersion;
  }
  for (const key of ['memoryMiB', 'diskMiB']) {
    if (!(key in overrides)) continue;
    requireInput(Number.isSafeInteger(overrides[key]) && overrides[key] > 0,
      'invalid_resource', `Provide a positive integer for ${key}.`);
    job[key] = overrides[key];
  }
  for (const key of ['tools', 'dependencies']) {
    if (!(key in overrides)) continue;
    requireInput(object(overrides[key]), 'invalid_schema', `Use an object for ${key}.`);
    for (const [name, range] of Object.entries(overrides[key])) add(job[key], name, range, true);
  }
  if (!Object.keys(job.tools).length) job.unresolved.push('toolchain');
  return job;
}
