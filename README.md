# repodoctor

Zero-dependency Node 24 CLI and library that inspects repositories for stacks, package managers, runtime versions, Windows/PowerShell script hazards, missing `.env` keys, and canonical commands, plus local developer toolchain readiness.

## Features

- **Manifest & Stack Discovery**: Inspects `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `bun.lock`/`bun.lockb`, `yarn.lock`, `package-lock.json`, `pyproject.toml`, `requirements.txt`, `uv.lock`, `Cargo.toml`, `go.mod`, `CMakeLists.txt`, `Makefile`, `.nvmrc`, `.node-version`, `.python-version`, `.env.example`, and `.github/workflows/*.yml`.
- **Canonical Commands**: Suggests `install`, `build`, `typecheck`, `lint`, and `test` commands when supported by manifests or recognizable single commands in CI. Uses `npm.cmd` on Windows. Review suggestions before running them; inspection does not run repository commands.
- **Windows / PowerShell Hazard Detection**: Flags `rm -rf`, `cp -r`, `mkdir -p`, inline POSIX environment assignments, `chmod +x`, `ln -s`, `/tmp/` paths, and `/dev/null` redirections. Diagnostics use placeholders instead of shell assignment values or raw command operands.
- **Key-only `.env` Diffing**: Compares `.env.example` and `.env` without emitting values. Each input is limited to 1 MiB. Linked, non-regular, oversized, changing, or unreadable inputs are skipped and the comparison is reported as unavailable.
- **Local Machine `env-check`**: Audits `node`, `npm.cmd`, `pnpm`, `bun`, `python`, `uv`, `cargo`, `go`, `git`, `gh`, and `ffmpeg`, checks `git config core.autocrlf`, and reports whether workspace storage and `.cache` are ready. On Windows, it launches explicit local paths resolved from `PATH` or `System32`, excludes the working directory and enclosing Git checkouts, and runs probes from `System32`. This trusts the remaining machine paths and installed shims; it does not verify their publishers.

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
