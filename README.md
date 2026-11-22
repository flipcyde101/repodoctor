# repodoctor

Zero-dependency Node 24 CLI and library that inspects repositories for stacks, package managers, runtime versions, Windows/PowerShell script hazards, missing `.env` keys, and canonical commands, plus local developer toolchain readiness.

## Features

- **Manifest & Stack Discovery**: Inspects `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `bun.lock`/`bun.lockb`, `yarn.lock`, `package-lock.json`, `pyproject.toml`, `requirements.txt`, `uv.lock`, `Cargo.toml`, `go.mod`, `CMakeLists.txt`, `Makefile`, `.nvmrc`, `.node-version`, `.python-version`, `.env.example`, and `.github/workflows/*.yml`.
- **Canonical Commands**: Extracts ready-to-run `install`, `build`, `typecheck`, `lint`, and `test` commands (using `npm.cmd` on Windows when npm is detected so PowerShell execution policies never block `npm.ps1`).
- **Windows / PowerShell Hazard Detection**: Flags `rm -rf`, `cp -r`, `mkdir -p`, inline POSIX environment prefixes (`NODE_ENV=production cmd` without `cross-env`), `chmod +x`, `ln -s`, `/tmp/` paths, and `/dev/null` redirections with concrete Windows-safe replacements.
- **Secret-Safe `.env` Diffing**: Compares `.env.example` against `.env` and lists missing variable names without ever reading or printing secret values.
- **Local Machine `env-check`**: Audits `node`, `npm.cmd`, `pnpm`, `bun`, `python`, `uv`, `cargo`, `go`, `git`, `gh`, and `ffmpeg`, checks `git config core.autocrlf`, and verifies `D:\Codex\Projects` free disk space and shared `.cache` readiness.

## Usage

```powershell
# Inspect current repository
node ./bin/repodoctor.js

# Inspect a target repository and emit JSON
node ./bin/repodoctor.js inspect D:\Codex\Projects\my-repo --json

# Audit local machine toolchain, git autocrlf, and D:\Codex\Projects storage
node ./bin/repodoctor.js env-check
node ./bin/repodoctor.js env-check --json
```

## Development

```powershell
node --test
```

When running npm commands on Windows PowerShell, invoke `npm.cmd` (for example `npm.cmd test`).

## License

MIT
