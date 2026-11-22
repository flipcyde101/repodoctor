import fs from 'node:fs';
import path from 'node:path';
import {
  checkEnvFiles,
  extractPep508Names,
  parseCMakeLists,
  parseGoMod,
  parseMakefile,
  parseMinimalToml,
  parseRequirementsTxt,
  parseWorkflowYaml
} from './parsers.js';
import { scanWindowsHazards } from './windows-hazards.js';

const ROOT_MANIFEST_CANDIDATES = [
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'yarn.lock',
  'package-lock.json',
  'pyproject.toml',
  'requirements.txt',
  'uv.lock',
  'Cargo.toml',
  'go.mod',
  'CMakeLists.txt',
  'Makefile',
  '.nvmrc',
  '.node-version',
  '.python-version',
  '.env.example'
];

function readTextIfFile(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return fs.readFileSync(filePath, 'utf8');
    }
  } catch {
    return null;
  }
  return null;
}

function readFirstVersionLine(text) {
  if (!text) return null;
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      return trimmed;
    }
  }
  return null;
}

function normalizeNpmCommand(cmd, isWindows, nodePm) {
  if (!isWindows || nodePm !== 'npm.cmd') return cmd;
  return cmd
    .replace(/^npm(?=\s|$)/, 'npm.cmd')
    .replace(/^npx(?=\s|$)/, 'npx.cmd');
}

function formatNodeScriptRun(pm, scriptName) {
  if (pm === 'pnpm') {
    return scriptName === 'test' ? 'pnpm test' : `pnpm run ${scriptName}`;
  }
  if (pm === 'bun') {
    return `bun run ${scriptName}`;
  }
  if (pm === 'yarn') {
    return scriptName === 'test' ? 'yarn test' : `yarn run ${scriptName}`;
  }
  return scriptName === 'test' ? `${pm} test` : `${pm} run ${scriptName}`;
}

function isPlaceholderNpmTest(scriptBody) {
  return typeof scriptBody === 'string' && /no test specified/i.test(scriptBody);
}

function ensureUvPrefix(cmd, pyPm) {
  if (pyPm !== 'uv') return cmd;
  if (/^uv\s+/.test(cmd)) return cmd;
  if (/^(?:pytest|ruff|mypy|pyright|basedpyright|flake8|pylint|black)\b/.test(cmd)) {
    return `uv run ${cmd}`;
  }
  if (/^python3?\s+-m\s+(.+)$/.test(cmd)) {
    return `uv run ${cmd}`;
  }
  return cmd;
}

/**
 * Inspect a repository directory for manifests, stacks, package managers, runtime versions,
 * Windows script/workflow incompatibilities, .env missing keys, and canonical commands.
 *
 * @param {string} [targetDir='.']
 * @param {{ platform?: string }} [options={}]
 */
export function inspectRepo(targetDir = '.', options = {}) {
  const repoDir = path.resolve(targetDir);
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    throw new Error(`Repository directory does not exist: ${repoDir}`);
  }

  const platform = options.platform ?? process.platform;
  const isWindows = platform === 'win32';

  const manifests = [];
  const presentSet = new Set();

  for (const rel of ROOT_MANIFEST_CANDIDATES) {
    const full = path.join(repoDir, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      manifests.push(rel);
      presentSet.add(rel);
    }
  }

  // Discover .github/workflows/*.yml and *.yaml
  const workflows = [];
  const workflowsDir = path.join(repoDir, '.github', 'workflows');
  if (fs.existsSync(workflowsDir) && fs.statSync(workflowsDir).isDirectory()) {
    const entries = fs
      .readdirSync(workflowsDir)
      .filter((name) => /\.ya?ml$/i.test(name))
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of entries) {
      const fullPath = path.join(workflowsDir, fileName);
      if (fs.statSync(fullPath).isFile()) {
        const relPath = `.github/workflows/${fileName}`;
        manifests.push(relPath);
        presentSet.add(relPath);
        const content = readTextIfFile(fullPath);
        if (content !== null) {
          workflows.push(parseWorkflowYaml(content, fileName));
        }
      }
    }
  }

  // Parse root manifests
  let packageJson = null;
  let packageJsonParseError = null;
  if (presentSet.has('package.json')) {
    const rawPkg = readTextIfFile(path.join(repoDir, 'package.json'));
    try {
      packageJson = JSON.parse(rawPkg);
    } catch (err) {
      packageJsonParseError = err.message;
    }
  }

  const pyproject = presentSet.has('pyproject.toml')
    ? parseMinimalToml(readTextIfFile(path.join(repoDir, 'pyproject.toml')) || '')
    : null;

  const requirementsPackages = presentSet.has('requirements.txt')
    ? parseRequirementsTxt(readTextIfFile(path.join(repoDir, 'requirements.txt')) || '')
    : [];

  const cargoToml = presentSet.has('Cargo.toml')
    ? parseMinimalToml(readTextIfFile(path.join(repoDir, 'Cargo.toml')) || '')
    : null;

  const goMod = presentSet.has('go.mod')
    ? parseGoMod(readTextIfFile(path.join(repoDir, 'go.mod')) || '')
    : null;

  const cmakeInfo = presentSet.has('CMakeLists.txt')
    ? parseCMakeLists(readTextIfFile(path.join(repoDir, 'CMakeLists.txt')) || '')
    : null;

  const makefileTargets = presentSet.has('Makefile')
    ? parseMakefile(readTextIfFile(path.join(repoDir, 'Makefile')) || '')
    : [];

  const nvmrcVersion = presentSet.has('.nvmrc')
    ? readFirstVersionLine(readTextIfFile(path.join(repoDir, '.nvmrc')))
    : null;

  const nodeVersionFile = presentSet.has('.node-version')
    ? readFirstVersionLine(readTextIfFile(path.join(repoDir, '.node-version')))
    : null;

  const pythonVersionFile = presentSet.has('.python-version')
    ? readFirstVersionLine(readTextIfFile(path.join(repoDir, '.python-version')))
    : null;

  const hasTsconfig =
    fs.existsSync(path.join(repoDir, 'tsconfig.json')) &&
    fs.statSync(path.join(repoDir, 'tsconfig.json')).isFile();

  // Flatten workflow info
  const allWorkflowActions = workflows.flatMap((w) => w.actions);
  const allWorkflowCommands = workflows.flatMap((w) =>
    w.runBlocks.flatMap((b) => b.commands.map((c) => c.command.trim()))
  );

  const firstWorkflowVersion = (key) => {
    for (const wf of workflows) {
      if (wf.versions[key]) return wf.versions[key];
    }
    return null;
  };

  // Detect stacks
  const stacks = [];
  const hasNode =
    presentSet.has('package.json') ||
    presentSet.has('pnpm-workspace.yaml') ||
    presentSet.has('pnpm-lock.yaml') ||
    presentSet.has('bun.lock') ||
    presentSet.has('bun.lockb') ||
    presentSet.has('yarn.lock') ||
    presentSet.has('package-lock.json') ||
    presentSet.has('.nvmrc') ||
    presentSet.has('.node-version');

  const hasPython =
    presentSet.has('pyproject.toml') ||
    presentSet.has('requirements.txt') ||
    presentSet.has('uv.lock') ||
    presentSet.has('.python-version');

  const hasRust = presentSet.has('Cargo.toml');
  const hasGo = presentSet.has('go.mod');
  const hasCMake = presentSet.has('CMakeLists.txt');

  if (hasNode) stacks.push('node');
  if (hasPython) stacks.push('python');
  if (hasRust) stacks.push('rust');
  if (hasGo) stacks.push('go');
  if (hasCMake) stacks.push('cmake');

  // Prioritize stacks backed by full project manifests over version-pin files alone
  let primaryStack = stacks[0] || null;
  if (primaryStack === 'node' && !presentSet.has('package.json')) {
    if (presentSet.has('pyproject.toml') || presentSet.has('requirements.txt')) primaryStack = 'python';
    else if (hasRust) primaryStack = 'rust';
    else if (hasGo) primaryStack = 'go';
    else if (hasCMake) primaryStack = 'cmake';
  }

  // Detect package managers
  const packageManagers = [];
  let nodePm = null;
  let packageManagerSpec = null;

  if (hasNode) {
    const rawPmField = typeof packageJson?.packageManager === 'string' ? packageJson.packageManager.trim() : '';
    if (rawPmField) {
      packageManagerSpec = rawPmField;
      if (rawPmField.startsWith('pnpm')) nodePm = 'pnpm';
      else if (rawPmField.startsWith('bun')) nodePm = 'bun';
      else if (rawPmField.startsWith('yarn')) nodePm = 'yarn';
      else if (rawPmField.startsWith('npm')) nodePm = isWindows ? 'npm.cmd' : 'npm';
    }

    if (!nodePm) {
      if (presentSet.has('pnpm-lock.yaml') || presentSet.has('pnpm-workspace.yaml')) {
        nodePm = 'pnpm';
      } else if (presentSet.has('bun.lock') || presentSet.has('bun.lockb')) {
        nodePm = 'bun';
      } else if (presentSet.has('yarn.lock')) {
        nodePm = 'yarn';
      } else if (presentSet.has('package-lock.json')) {
        nodePm = isWindows ? 'npm.cmd' : 'npm';
      } else if (allWorkflowActions.some((a) => a.startsWith('pnpm/action-setup'))) {
        nodePm = 'pnpm';
      } else if (allWorkflowActions.some((a) => a.startsWith('oven-sh/setup-bun'))) {
        nodePm = 'bun';
      } else if (presentSet.has('package.json')) {
        nodePm = isWindows ? 'npm.cmd' : 'npm';
      }
    }

    if (nodePm) packageManagers.push(nodePm);
  }

  let pyPm = null;
  if (hasPython) {
    const hasUvTool = Boolean(pyproject?.sections?.['tool.uv']);
    const hasUvWorkflow =
      allWorkflowActions.some((a) => a.startsWith('astral-sh/setup-uv')) ||
      allWorkflowCommands.some((cmd) => /\buv\s+(?:sync|run|pip|lock|build)\b/.test(cmd));

    if (presentSet.has('uv.lock') || hasUvTool || hasUvWorkflow) {
      pyPm = 'uv';
    } else if (presentSet.has('pyproject.toml') || presentSet.has('requirements.txt')) {
      pyPm = 'pip';
    }

    if (pyPm) packageManagers.push(pyPm);
  }

  if (hasRust) packageManagers.push('cargo');
  if (hasGo) packageManagers.push('go');

  let primaryPackageManager = packageManagers[0] || null;
  if (primaryStack === 'python' && pyPm) primaryPackageManager = pyPm;
  else if (primaryStack === 'rust') primaryPackageManager = 'cargo';
  else if (primaryStack === 'go') primaryPackageManager = 'go';
  else if (primaryStack === 'node' && nodePm) primaryPackageManager = nodePm;

  // Detect required runtime versions
  const runtimes = {};

  if (hasNode) {
    const nodeVer =
      nvmrcVersion ||
      nodeVersionFile ||
      packageJson?.volta?.node ||
      packageJson?.engines?.node ||
      firstWorkflowVersion('node');
    if (nodeVer) runtimes.node = String(nodeVer);
  }

  if (hasPython) {
    const pyVer =
      pythonVersionFile ||
      pyproject?.sections?.project?.['requires-python'] ||
      pyproject?.sections?.['tool.poetry.dependencies']?.python ||
      firstWorkflowVersion('python');
    if (pyVer) runtimes.python = String(pyVer);
  }

  if (hasRust) {
    const pkgSection = cargoToml?.sections?.package || {};
    const wsPkgSection = cargoToml?.sections?.['workspace.package'] || {};
    let rustVer = null;
    if (typeof pkgSection['rust-version'] === 'string') {
      rustVer = pkgSection['rust-version'];
    } else if (wsPkgSection['rust-version']) {
      rustVer = String(wsPkgSection['rust-version']);
    } else if (firstWorkflowVersion('rust')) {
      rustVer = firstWorkflowVersion('rust');
    }

    const edition =
      typeof pkgSection.edition === 'string'
        ? pkgSection.edition
        : typeof wsPkgSection.edition === 'string'
          ? wsPkgSection.edition
          : null;

    if (rustVer && edition) {
      runtimes.rust = `${rustVer} (edition ${edition})`;
    } else if (rustVer) {
      runtimes.rust = rustVer;
    } else if (edition) {
      runtimes.rust = `edition ${edition}`;
    }
  }

  if (hasGo) {
    const goVer = goMod?.goVersion || firstWorkflowVersion('go');
    if (goVer) runtimes.go = String(goVer);
  }

  if (hasCMake && cmakeInfo?.cmakeMinimumVersion) {
    runtimes.cmake = `>=${cmakeInfo.cmakeMinimumVersion}`;
  }

  // Extract canonical commands: install, build, typecheck, lint, test
  const commands = {
    install: null,
    build: null,
    typecheck: null,
    lint: null,
    test: null
  };

  if (hasNode && nodePm) {
    const scripts =
      packageJson && packageJson.scripts && typeof packageJson.scripts === 'object'
        ? packageJson.scripts
        : {};

    commands.install = `${nodePm} install`;

    for (const key of ['build', 'compile', 'bundle']) {
      if (typeof scripts[key] === 'string' && scripts[key].trim()) {
        commands.build = formatNodeScriptRun(nodePm, key);
        break;
      }
    }

    for (const key of ['typecheck', 'type-check', 'check-types', 'types', 'tsc']) {
      if (typeof scripts[key] === 'string' && scripts[key].trim()) {
        commands.typecheck = formatNodeScriptRun(nodePm, key);
        break;
      }
    }
    if (!commands.typecheck && typeof scripts.check === 'string') {
      if (/\b(?:tsc|svelte-check|vue-tsc|astro\s+check)\b/.test(scripts.check)) {
        commands.typecheck = formatNodeScriptRun(nodePm, 'check');
      }
    }
    if (!commands.typecheck && hasTsconfig) {
      if (nodePm === 'pnpm') commands.typecheck = 'pnpm exec tsc --noEmit';
      else if (nodePm === 'bun') commands.typecheck = 'bunx tsc --noEmit';
      else if (nodePm === 'yarn') commands.typecheck = 'yarn tsc --noEmit';
      else commands.typecheck = `${isWindows ? 'npx.cmd' : 'npx'} tsc --noEmit`;
    }

    for (const key of ['lint', 'lint:check', 'eslint', 'biome']) {
      if (typeof scripts[key] === 'string' && scripts[key].trim()) {
        commands.lint = formatNodeScriptRun(nodePm, key);
        break;
      }
    }
    if (!commands.lint && typeof scripts.check === 'string') {
      if (/\b(?:eslint|biome|oxlint)\b/.test(scripts.check)) {
        commands.lint = formatNodeScriptRun(nodePm, 'check');
      }
    }

    for (const key of ['test', 'test:unit', 'test:ci']) {
      if (typeof scripts[key] === 'string' && scripts[key].trim() && !isPlaceholderNpmTest(scripts[key])) {
        commands.test = formatNodeScriptRun(nodePm, key);
        break;
      }
    }
  }

  if (hasPython && pyPm) {
    const pyDeps = new Set(requirementsPackages);
    if (pyproject) {
      for (const dep of extractPep508Names(pyproject.sections?.project?.dependencies)) {
        pyDeps.add(dep);
      }
      for (const [secName, secObj] of Object.entries(pyproject.sections || {})) {
        if (
          secName === 'project.optional-dependencies' ||
          secName === 'dependency-groups' ||
          secName === 'tool.uv'
        ) {
          for (const val of Object.values(secObj || {})) {
            for (const dep of extractPep508Names(val)) pyDeps.add(dep);
          }
        }
        if (secName === 'tool.poetry.dependencies' || secName === 'tool.poetry.group.dev.dependencies') {
          for (const depKey of Object.keys(secObj || {})) {
            pyDeps.add(depKey.toLowerCase().replace(/_/g, '-'));
          }
        }
      }
    }

    const wfInstall = allWorkflowCommands.find((c) =>
      /^(?:uv\s+sync\b.*|uv\s+pip\s+install\b.*|(?:python3?|pip3?)\s+(?:-m\s+pip\s+)?install\b.*)$/.test(c)
    );
    const wfBuild = allWorkflowCommands.find((c) =>
      /^(?:uv\s+build\b.*|python3?\s+-m\s+build\b.*)$/.test(c)
    );
    const wfTypecheck = allWorkflowCommands.find((c) =>
      /^(?:(?:uv\s+run\s+|python3?\s+-m\s+)?(?:mypy|pyright|basedpyright)\b.*)$/.test(c)
    );
    const wfLint = allWorkflowCommands.find((c) =>
      /^(?:(?:uv\s+run\s+|python3?\s+-m\s+)?(?:ruff\s+check|flake8|pylint)\b.*)$/.test(c)
    );
    const wfTest = allWorkflowCommands.find((c) =>
      /^(?:(?:uv\s+run\s+|python3?\s+-m\s+)?pytest\b.*|(?:uv\s+run\s+)?python3?\s+-m\s+unittest\b.*)$/.test(c)
    );

    if (!commands.install) {
      if (pyPm === 'uv') {
        commands.install = presentSet.has('pyproject.toml')
          ? 'uv sync'
          : 'uv pip install -r requirements.txt';
      } else if (wfInstall) {
        commands.install = wfInstall;
      } else {
        commands.install = presentSet.has('requirements.txt')
          ? 'python -m pip install -r requirements.txt'
          : 'python -m pip install -e .';
      }
    }

    if (!commands.build) {
      if (wfBuild) {
        commands.build = ensureUvPrefix(wfBuild, pyPm);
      } else if (pyproject?.sections?.['build-system'] && pyPm === 'uv') {
        commands.build = 'uv build';
      }
    }

    if (!commands.typecheck) {
      if (wfTypecheck) {
        commands.typecheck = ensureUvPrefix(wfTypecheck, pyPm);
      } else if (pyDeps.has('mypy') || pyproject?.sections?.['tool.mypy']) {
        commands.typecheck = pyPm === 'uv' ? 'uv run mypy .' : 'python -m mypy .';
      } else if (pyDeps.has('pyright') || pyproject?.sections?.['tool.pyright']) {
        commands.typecheck = pyPm === 'uv' ? 'uv run pyright' : 'pyright';
      }
    }

    if (!commands.lint) {
      if (wfLint) {
        commands.lint = ensureUvPrefix(wfLint, pyPm);
      } else if (pyDeps.has('ruff') || pyproject?.sections?.['tool.ruff']) {
        commands.lint = pyPm === 'uv' ? 'uv run ruff check .' : 'python -m ruff check .';
      } else if (pyDeps.has('flake8')) {
        commands.lint = pyPm === 'uv' ? 'uv run flake8' : 'python -m flake8';
      }
    }

    if (!commands.test) {
      if (wfTest) {
        commands.test = ensureUvPrefix(wfTest, pyPm);
      } else if (
        pyDeps.has('pytest') ||
        pyproject?.sections?.['tool.pytest.ini_options'] ||
        fs.existsSync(path.join(repoDir, 'tests'))
      ) {
        commands.test = pyPm === 'uv' ? 'uv run pytest' : 'python -m pytest';
      }
    }
  }

  if (hasRust) {
    const wfBuild = allWorkflowCommands.find((c) => /^cargo\s+build\b/.test(c));
    const wfCheck = allWorkflowCommands.find((c) => /^cargo\s+check\b/.test(c));
    const wfClippy = allWorkflowCommands.find((c) => /^cargo\s+clippy\b/.test(c));
    const wfTest = allWorkflowCommands.find((c) => /^cargo\s+(?:test|nextest\s+run)\b/.test(c));

    if (!commands.install) commands.install = 'cargo fetch';
    if (!commands.build) commands.build = wfBuild || 'cargo build';
    if (!commands.typecheck) commands.typecheck = wfCheck || 'cargo check';
    if (!commands.lint) commands.lint = wfClippy || 'cargo clippy';
    if (!commands.test) commands.test = wfTest || 'cargo test';
  }

  if (hasGo) {
    const wfBuild = allWorkflowCommands.find((c) => /^go\s+build\b/.test(c));
    const wfLint = allWorkflowCommands.find((c) => /^(?:golangci-lint\s+run|go\s+vet)\b/.test(c));
    const wfTest = allWorkflowCommands.find((c) => /^go\s+test\b/.test(c));

    if (!commands.install) commands.install = 'go mod download';
    if (!commands.build) commands.build = wfBuild || 'go build ./...';
    if (!commands.typecheck) commands.typecheck = 'go vet ./...';
    if (!commands.lint) commands.lint = wfLint || 'go vet ./...';
    if (!commands.test) commands.test = wfTest || 'go test ./...';
  }

  if (hasCMake) {
    if (!commands.install) commands.install = 'cmake -B build';
    if (!commands.build) commands.build = 'cmake --build build';
    if (!commands.test) commands.test = 'ctest --test-dir build --output-on-failure';
  }

  // Final workflow command fallback for any remaining empty canonical command slot
  for (const rawCmd of allWorkflowCommands) {
    const cmd = normalizeNpmCommand(rawCmd, isWindows, nodePm);
    if (!commands.install && /\b(?:npm(?:\.cmd)?\s+(?:ci|install)|pnpm\s+install|bun\s+install|yarn\s+install)\b/.test(cmd)) {
      commands.install = cmd;
    }
    if (!commands.build && /\b(?:build|compile)\b/.test(cmd) && !/^cmake\s+-B\b/.test(cmd)) {
      commands.build = cmd;
    }
    if (!commands.typecheck && /\b(?:typecheck|type-check|tsc\b|mypy\b|pyright\b)\b/.test(cmd)) {
      commands.typecheck = cmd;
    }
    if (!commands.lint && /\b(?:lint|eslint|biome|ruff\s+check|clippy|golangci-lint)\b/.test(cmd)) {
      commands.lint = cmd;
    }
    if (!commands.test && /^(?:node\s+--test\b|(?:npm(?:\.cmd)?|pnpm|bun|yarn)\s+(?:run\s+)?test\b|pytest\b|cargo\s+test\b|go\s+test\b)/.test(cmd)) {
      commands.test = cmd;
    }
  }

  // Scan Windows incompatibilities
  const windowsHazards = scanWindowsHazards({
    packageJson,
    makefileTargets,
    workflows
  });

  // Check .env.example vs .env (names only, zero secret values)
  const env = checkEnvFiles(repoDir);

  const repoName =
    packageJson?.name ||
    pyproject?.sections?.project?.name ||
    cargoToml?.sections?.package?.name ||
    (goMod?.moduleName ? goMod.moduleName.split('/').pop() : null) ||
    cmakeInfo?.projectName ||
    path.basename(repoDir);

  return {
    repoDir,
    repoName,
    manifests,
    primaryStack,
    stacks,
    packageManager: primaryPackageManager,
    packageManagers,
    packageManagerSpec,
    runtimes,
    commands,
    windowsHazards,
    env,
    ...(packageJsonParseError ? { warnings: [`Invalid package.json: ${packageJsonParseError}`] } : {})
  };
}
