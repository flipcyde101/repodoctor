import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { formatInspectReport, inspectRepo, parseMinimalToml } from '../src/index.js';
import { withTempFixture } from './helpers.js';

test('inspects Node/pnpm monorepo with POSIX script hazards and secret-safe .env diffing', async () => {
  const secretCanary = 'ULTRA_SECRET_PROD_VALUE_DO_NOT_PRINT_987654';

  await withTempFixture(
    {
      'package.json': JSON.stringify(
        {
          name: 'acme-web',
          version: '1.2.0',
          packageManager: 'pnpm@9.15.0',
          engines: { node: '>=22.0.0' },
          scripts: {
            clean: 'rm -rf dist .turbo',
            copy: 'cp -r public/assets dist/assets && mkdir -p /tmp/acme-cache',
            build: 'NODE_ENV=production vite build',
            safeBuild: 'cross-env NODE_ENV=production vite build',
            prep: 'chmod +x ./scripts/release.sh',
            typecheck: 'tsc --noEmit',
            lint: 'eslint .',
            test: 'vitest run'
          }
        },
        null,
        2
      ),
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'pnpm-lock.yaml': 'lockfileVersion: "9.0"\n',
      '.nvmrc': '24.11.0\n',
      '.env.example': [
        '# Example configuration',
        `DATABASE_URL=postgres://user:${secretCanary}@localhost:5432/db`,
        'REDIS_URL=redis://localhost:6379',
        'export API_SIGNING_KEY=placeholder',
        'PUBLIC_APP_NAME=Acme'
      ].join('\n'),
      '.env': [
        `DATABASE_URL=postgres://prod:${secretCanary}@db.internal:5432/prod`,
        'PUBLIC_APP_NAME=AcmeProd'
      ].join('\n')
    },
    (dir) => {
      const report = inspectRepo(dir, { platform: 'win32' });

      assert.equal(report.repoName, 'acme-web');
      assert.equal(report.primaryStack, 'node');
      assert.deepEqual(report.stacks, ['node']);
      assert.equal(report.packageManager, 'pnpm');
      assert.equal(report.packageManagerSpec, 'pnpm@9.15.0');
      assert.equal(report.runtimes.node, '24.11.0');

      assert.deepEqual(report.commands, {
        install: 'pnpm install',
        build: 'pnpm run build',
        typecheck: 'pnpm run typecheck',
        lint: 'pnpm run lint',
        test: 'pnpm test'
      });

      // Env check: missing keys identified, secret values never leaked
      assert.equal(report.env.exampleExists, true);
      assert.equal(report.env.envExists, true);
      assert.deepEqual(report.env.missingKeys, ['REDIS_URL', 'API_SIGNING_KEY']);

      const serialized = JSON.stringify(report);
      const formatted = formatInspectReport(report);
      assert.equal(serialized.includes(secretCanary), false);
      assert.equal(formatted.includes(secretCanary), false);

      // Windows hazards: rm -rf, cp -r, mkdir -p, /tmp/..., NODE_ENV=production, chmod +x
      const rules = report.windowsHazards.map((h) => h.rule);
      assert.ok(rules.includes('posix-rm'));
      assert.ok(rules.includes('posix-cp'));
      assert.ok(rules.includes('posix-mkdir-p'));
      assert.ok(rules.includes('posix-tmp-path'));
      assert.ok(rules.includes('inline-posix-env'));
      assert.ok(rules.includes('posix-chmod'));

      // Verify cross-env script did NOT trigger inline-posix-env
      const safeBuildHazards = report.windowsHazards.filter(
        (h) => h.location === 'scripts.safeBuild'
      );
      assert.equal(safeBuildHazards.length, 0);

      // Every hazard provides a concrete Windows/PowerShell-safe suggestion
      for (const hazard of report.windowsHazards) {
        assert.ok(hazard.suggestion.length > 10);
      }
    }
  );
});

test('TOML records store table names as their own entries', () => {
  const { root, sections } = parseMinimalToml([
    'name = "fixture"',
    'details = { label = "example" }',
    '[toString]',
    '[project]',
    'name = "fixture"',
    '[[example]]',
    'name = "first"'
  ].join('\n'));
  assert.ok(Object.hasOwn(sections, 'toString'));
  for (const record of [root, root.details, sections, sections.toString, sections.project, sections.example[0]]) {
    assert.equal(Object.getPrototypeOf(record), null);
  }
  assert.equal(sections.example[0].name, 'first');
});

test('dotenv ignores assignment-like text inside multiline values', async () => {
  await withTempFixture({
    '.env.example': '\uFEFFexport REQUIRED=""\r\nOPTIONAL=\r\n',
    '.env': 'DESCRIPTION="fixture\r\nOPTIONAL=not-a-key\r\nend"\r\nREQUIRED=\r\n'
  }, (dir) => {
    const report = inspectRepo(dir);
    assert.deepEqual(report.env.exampleKeys, ['REQUIRED', 'OPTIONAL']);
    assert.deepEqual(report.env.missingKeys, ['OPTIONAL']);
    assert.ok(!JSON.stringify(report).includes('not-a-key'));
  });
});

test('dotenv skips oversized input rather than comparing partial keys', async () => {
  await withTempFixture({
    '.env.example': 'REQUIRED=\n',
    '.env': `REQUIRED=${'x'.repeat(1024 * 1024)}\n`
  }, (dir) => {
    const report = inspectRepo(dir);
    assert.equal(report.env.status, 'unavailable');
    assert.deepEqual(report.env.skippedFiles, ['.env']);
    assert.deepEqual(report.env.missingKeys, []);
    assert.match(formatInspectReport(report), /comparison unavailable/i);

    fs.truncateSync(path.join(dir, '.env.example'), 1024 * 1024 + 1);
    fs.writeFileSync(path.join(dir, '.env'), 'REQUIRED=\n');
    const skippedTemplate = inspectRepo(dir);
    assert.deepEqual(skippedTemplate.env.skippedFiles, ['.env.example']);
    assert.ok(!skippedTemplate.manifests.includes('.env.example'));
  });
});

test('dotenv skips a hard-linked file without using its keys', async () => {
  await withTempFixture({
    '.env.example': 'REQUIRED=\n',
    'fixture.txt': 'REQUIRED=example\n'
  }, (dir) => {
    fs.linkSync(path.join(dir, 'fixture.txt'), path.join(dir, '.env'));
    const report = inspectRepo(dir);
    assert.equal(report.env.status, 'unavailable');
    assert.deepEqual(report.env.skippedFiles, ['.env']);
    assert.deepEqual(report.env.missingKeys, []);
  });
});

test('dotenv does not inspect a symbolic link as a template', async (t) => {
  await withTempFixture({ 'fixture.txt': 'FIXTURE_KEY=example\n', '.env': '' }, (dir) => {
    try {
      fs.symlinkSync(path.join(dir, 'fixture.txt'), path.join(dir, '.env.example'), 'file');
    } catch (err) {
      if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
      t.skip('Creating file symlinks is not permitted by this Windows host');
      return;
    }
    const report = inspectRepo(dir);
    assert.equal(report.env.status, 'unavailable');
    assert.deepEqual(report.env.skippedFiles, ['.env.example']);
    assert.deepEqual(report.env.exampleKeys, []);
    assert.ok(!report.manifests.includes('.env.example'));
  });
});

test('dotenv rejects a directory link as an input file', async () => {
  await withTempFixture({ '.env.example': 'REQUIRED=\n', 'folder/fixture.txt': '' }, (dir) => {
    fs.symlinkSync(path.join(dir, 'folder'), path.join(dir, '.env'), process.platform === 'win32' ? 'junction' : 'dir');
    const report = inspectRepo(dir);
    assert.equal(report.env.status, 'unavailable');
    assert.deepEqual(report.env.skippedFiles, ['.env']);
  });
});

test('shell diagnostics do not copy inline assignment values from scripts, recipes, or workflows', async () => {
  const inertValue = 'fixture-only-canary';
  await withTempFixture({
    'package.json': JSON.stringify({ scripts: {
      build: `FIRST="/tmp/${inertValue} spaced" EMPTY= SECOND=${inertValue} node -e "0"`,
      validPrefix: `cross-env VALID="/tmp/${inertValue}" node -e "0"`
    } }),
    Makefile: `check:\n\texport SAMPLE='${inertValue} spaced'\n`,
    '.github/workflows/check.yml': `jobs:\n  check:\n    steps:\n      - run: cargo test && SAMPLE='${inertValue}' node --version\n`
  }, (dir) => {
    const report = inspectRepo(dir);
    const build = report.windowsHazards.filter((hazard) => hazard.location === 'scripts.build');
    assert.deepEqual(build.map((hazard) => hazard.rule), ['inline-posix-env']);
    assert.match(build[0].snippet, /FIRST=.*EMPTY=.*SECOND=/);
    assert.ok(report.windowsHazards.some((hazard) => hazard.rule === 'posix-export'));
    assert.ok(!report.windowsHazards.some((hazard) => hazard.location === 'scripts.validPrefix'));
    assert.ok(!JSON.stringify(report).includes(inertValue));
    assert.ok(!formatInspectReport(report).includes(inertValue));
  });
});

test('canonical commands require project evidence and do not copy shell expressions', async () => {
  await withTempFixture({
    'package.json': '{}',
    'tsconfig.json': '{}',
    'pyproject.toml': '[tool.ruff]\nline-length = 88\n[[tool.uv]]\nmanaged = true\n',
    'tests/README.md': 'Not a declaration of a test runner',
    '.github/workflows/check.yml': [
      'jobs:', '  check:', '    steps:',
      '      - run: echo build',
      '      - run: pytest && SAMPLE=fixture-only-canary node --version'
    ].join('\n')
  }, (dir) => {
    const report = inspectRepo(dir);
    assert.deepEqual(report.packageManagers, [process.platform === 'win32' ? 'npm.cmd' : 'npm', 'pip']);
    assert.deepEqual(report.commands, {
      install: process.platform === 'win32' ? 'npm.cmd install' : 'npm install',
      build: null, typecheck: null, lint: 'python -m ruff check .', test: null
    });
    assert.ok(!JSON.stringify(report).includes('fixture-only-canary'));
  });

  await withTempFixture({ 'uv.lock': 'version = 1\n', 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }, (dir) => {
    assert.equal(inspectRepo(dir).commands.install, null);
  });
});

test('uses npm.cmd on Windows when npm is detected and handles missing .env file', async () => {
  await withTempFixture(
    {
      'package.json': JSON.stringify({
        name: 'npm-service',
        devDependencies: { typescript: '^5.7.3' },
        scripts: {
          build: 'tsc -p tsconfig.build.json',
          lint: 'biome check .',
          test: 'node --test'
        }
      }),
      'package-lock.json': '{"lockfileVersion": 3}',
      'tsconfig.json': '{}',
      '.node-version': '22.12.0',
      '.env.example': 'PORT=3000\nJWT_SECRET=changeme\n'
    },
    (dir) => {
      const winReport = inspectRepo(dir, { platform: 'win32' });
      assert.equal(winReport.packageManager, 'npm.cmd');
      assert.deepEqual(winReport.commands, {
        install: 'npm.cmd install',
        build: 'npm.cmd run build',
        typecheck: 'npx.cmd --no-install tsc --noEmit',
        lint: 'npm.cmd run lint',
        test: 'npm.cmd test'
      });
      assert.equal(winReport.runtimes.node, '22.12.0');
      assert.equal(winReport.env.status, 'missing-env-file');
      assert.deepEqual(winReport.env.missingKeys, ['PORT', 'JWT_SECRET']);

      const linuxReport = inspectRepo(dir, { platform: 'linux' });
      assert.equal(linuxReport.packageManager, 'npm');
      assert.equal(linuxReport.commands.install, 'npm install');
      assert.equal(linuxReport.commands.test, 'npm test');
    }
  );
});

test('detects bun and yarn lockfiles accurately', async () => {
  await withTempFixture(
    {
      'package.json': JSON.stringify({
        name: 'bun-worker',
        scripts: { build: 'bun build ./src/index.ts --outdir ./dist', test: 'vitest run' }
      }),
      'bun.lockb': ''
    },
    (dir) => {
      const report = inspectRepo(dir, { platform: 'win32' });
      assert.equal(report.packageManager, 'bun');
      assert.equal(report.commands.install, 'bun install');
      assert.equal(report.commands.build, 'bun run build');
      assert.equal(report.commands.test, 'bun run test');
    }
  );

  await withTempFixture(
    {
      'package.json': JSON.stringify({
        name: 'yarn-lib',
        scripts: { lint: 'eslint src', test: 'jest' }
      }),
      'yarn.lock': '# yarn lockfile v1\n'
    },
    (dir) => {
      const report = inspectRepo(dir, { platform: 'win32' });
      assert.equal(report.packageManager, 'yarn');
      assert.equal(report.commands.install, 'yarn install');
      assert.equal(report.commands.lint, 'yarn run lint');
      assert.equal(report.commands.test, 'yarn test');
    }
  );
});

test('inspects Python/uv repository with .github/workflows/*.yml', async () => {
  await withTempFixture(
    {
      'pyproject.toml': [
        '[build-system]',
        'requires = ["hatchling"]',
        'build-backend = "hatchling.build"',
        '',
        '[project]',
        'name = "uv-analytics"',
        'version = "0.3.0"',
        'requires-python = ">=3.12"',
        'dependencies = [',
        '  "httpx>=0.27.0",',
        '  "pydantic>=2.9.0",',
        ']',
        '',
        '[dependency-groups]',
        'dev = [',
        '  "pytest>=8.3.0",',
        '  "ruff>=0.8.0",',
        '  "mypy>=1.13.0",',
        ']',
        '',
        '[tool.uv]',
        'managed = true'
      ].join('\n'),
      'uv.lock': 'version = 1\n',
      '.python-version': '3.12.7\n',
      '.github/workflows/ci.yml': [
        'name: Python CI',
        'on: [push, pull_request]',
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - uses: astral-sh/setup-uv@v4',
        '      - run: uv sync --frozen',
        '      - run: uv run ruff check src tests',
        '      - run: uv run mypy src',
        '      - run: |',
        '          rm -rf /tmp/uv-test-artifacts',
        '          uv run pytest -q'
      ].join('\n')
    },
    (dir) => {
      const report = inspectRepo(dir, { platform: 'win32' });

      assert.equal(report.repoName, 'uv-analytics');
      assert.equal(report.primaryStack, 'python');
      assert.deepEqual(report.stacks, ['python']);
      assert.equal(report.packageManager, 'uv');
      assert.equal(report.runtimes.python, '3.12.7');
      assert.ok(report.manifests.includes('pyproject.toml'));
      assert.ok(report.manifests.includes('uv.lock'));
      assert.ok(report.manifests.includes('.python-version'));
      assert.ok(report.manifests.includes('.github/workflows/ci.yml'));

      assert.deepEqual(report.commands, {
        install: 'uv sync',
        build: 'uv build',
        typecheck: 'uv run mypy src',
        lint: 'uv run ruff check src tests',
        test: 'uv run pytest -q'
      });

      // Workflow POSIX hazard detected cleanly
      const wfHazards = report.windowsHazards.filter(
        (h) => h.source === '.github/workflows/ci.yml'
      );
      assert.ok(wfHazards.some((h) => h.rule === 'posix-rm'));
      assert.ok(wfHazards.some((h) => h.rule === 'posix-tmp-path'));
    }
  );
});

test('inspects Rust/Cargo, Go/go.mod, and CMake/Makefile repositories', async () => {
  await withTempFixture(
    {
      'Cargo.toml': [
        '[package]',
        'name = "fast-indexer"',
        'version = "0.2.1"',
        'edition = "2021"',
        'rust-version = "1.83"',
        '',
        '[dependencies]',
        'serde = "1.0"'
      ].join('\n'),
      '.github/workflows/rust.yml': [
        'name: Rust',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: cargo clippy --all-targets -- -D warnings',
        '      - run: cargo test --all-features'
      ].join('\n')
    },
    (dir) => {
      const report = inspectRepo(dir, { platform: 'win32' });
      assert.equal(report.repoName, 'fast-indexer');
      assert.equal(report.primaryStack, 'rust');
      assert.equal(report.packageManager, 'cargo');
      assert.equal(report.runtimes.rust, '1.83 (edition 2021)');
      assert.deepEqual(report.commands, {
        install: 'cargo fetch',
        build: 'cargo build',
        typecheck: 'cargo check',
        lint: 'cargo clippy --all-targets -- -D warnings',
        test: 'cargo test --all-features'
      });
    }
  );

  await withTempFixture(
    {
      'go.mod': 'module github.com/acme/gateway\n\ngo 1.23.4\n'
    },
    (dir) => {
      const report = inspectRepo(dir, { platform: 'win32' });
      assert.equal(report.repoName, 'gateway');
      assert.equal(report.primaryStack, 'go');
      assert.equal(report.packageManager, 'go');
      assert.equal(report.runtimes.go, '1.23.4');
      assert.equal(report.commands.test, 'go test ./...');
    }
  );

  await withTempFixture(
    {
      'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.26)\nproject(native_engine LANGUAGES CXX)\nenable_testing()\n',
      Makefile: 'clean:\n\trm -rf build > /dev/null\n'
    },
    (dir) => {
      const report = inspectRepo(dir, { platform: 'win32' });
      assert.equal(report.repoName, 'native_engine');
      assert.equal(report.primaryStack, 'cmake');
      assert.equal(report.runtimes.cmake, '>=3.26');
      assert.equal(report.commands.build, 'cmake --build build');
      assert.equal(report.commands.test, 'ctest --test-dir build --output-on-failure');
      assert.ok(report.windowsHazards.some((h) => h.source === 'Makefile' && h.rule === 'posix-rm'));
      assert.ok(report.windowsHazards.some((h) => h.source === 'Makefile' && h.rule === 'posix-dev-null'));
    }
  );
});
