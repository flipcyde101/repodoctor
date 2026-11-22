import assert from 'node:assert/strict';
import test from 'node:test';
import { formatInspectReport, inspectRepo } from '../src/index.js';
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

test('uses npm.cmd on Windows when npm is detected and handles missing .env file', async () => {
  await withTempFixture(
    {
      'package.json': JSON.stringify({
        name: 'npm-service',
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
        typecheck: 'npx.cmd tsc --noEmit',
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
      'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.26)\nproject(native_engine LANGUAGES CXX)\n',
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
