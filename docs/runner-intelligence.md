# Runner Intelligence

Use `repodoctor runners` before dispatch. It reads a local checkout and an offline inventory. The report separates a machine that meets the declared requirements (`bestCandidate`) from one with a matching passing test (`bestRunner`). Only `bestRunner` is eligible for dispatch. RepoDoctor never dispatches jobs, contacts machines, installs packages or fetches code.

## Offline quick-start

Run this PowerShell example from the RepoDoctor Git root with Node 22 or newer. Use an empty, trusted checkout environment and a writable local temporary directory outside the checkout. The example uses the actual local Node version, illustrative capacity figures and a fictional remote machine. Replace simulated facts before making real decisions.

```powershell
$demo = Join-Path $env:TEMP ("repodoctor-demo-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $demo | Out-Null
$inventory = Join-Path $demo 'inventory.json'
$record = Join-Path $demo 'pass.json'
$here = @{
  id = 'desktop'
  kind = 'local'
  environmentId = 'demo-1'
  os = (node -p process.platform)
  arch = (node -p process.arch)
  tools = @{ node = (node -p process.versions.node) }
  memoryMiB = 2048
  diskMiB = 4096
}
$build = @{
  id = 'build'
  kind = 'remote'
  environmentId = 'demo-2'
  os = 'linux'
  tools = @{ node = '20.0.0' }
  memoryMiB = 8192
  diskMiB = 8192
}
$data = @{ schemaVersion = 1; runners = @($here, $build) }
[IO.File]::WriteAllText($inventory, ($data | ConvertTo-Json -Depth 5))
node ./bin/repodoctor.js runners . --inventory $inventory
node ./bin/repodoctor.js runners . --inventory $inventory --rehearse desktop --record $record -- node --test test/runner-versions.test.js
node ./bin/repodoctor.js runners . --inventory $inventory --evidence $record --json -- node --test test/runner-versions.test.js
```

1. The plan exits 2. It names `desktop` as a candidate. The remote machine has an older Node release and neither has a verified test.
2. The second command runs the version tests inside this checkout. Expect exit 0, `Rehearsal on desktop: passed` and a new receipt at `$record`.
3. The third command verifies the saved receipt without executing the test. Expect exit 0, `status` equal to `ready`, `bestRunner` equal to `desktop` and `baseline` equal to `null`. A new attempt populates `baseline`.

For a safe negative check, change the test filename in the last command only. Expect exit 2 and `baseline_mismatch_commandHash`. Restore the original argument to verify again. Run `node --test test/runner-versions.test.js test/runners.test.js` for the offline suite.

## Inventory version 1

Pass `--inventory <file>`. JSON paths are relative to the caller's working directory. Use UTF-8, regular files of at most 2 MiB and no secrets. The following inventory is for a remote project that uses pnpm.

```json
{
  "schemaVersion": 1,
  "runners": [
    {
      "id": "linux-a",
      "kind": "remote",
      "environmentId": "image-17",
      "os": "linux",
      "osVersion": "6.8.1",
      "arch": "x64",
      "tools": { "node": "24.2.0", "pnpm": "9.5.1" },
      "dependencies": { "npm:@scope/lib": "2.3.0" },
      "memoryMiB": 8192,
      "diskMiB": 20480
    }
  ]
}
```

- Supply a nonempty array with distinct IDs and at most one `local` candidate. Use `remote` for every other machine. IDs and environment revisions are case-sensitive and use letters, digits, dots, underscores and hyphens. Start with a letter or digit and use at most 96 characters.
- Give each machine a stable ID. Update `environmentId` whenever its image, configuration or inputs outside this checkout change. Use Node platform and architecture names, such as `win32`, `linux`, `darwin`, `x64` and `arm64`. Supply `arch` and a numeric `osVersion` when required.
- Report available memory and free checkout disk space in whole MiB. Supply installed versions as numeric strings in `tools` and `dependencies`. Missing facts, unknown versions and insufficient resources block a match. Local OS, reported architecture and reported Node version must agree with this process. Other inventory facts are trusted operator measurements. Refresh them before dispatch.
- Keep job commands out of inventory. Unknown fields, duplicate runner IDs and multiple local machines are input errors.
- Each JSON object must have unique keys, including nested objects and names written with Unicode escapes. On `duplicate_key`, correct the source document or obtain a clean receipt before retrying.

## Job requirements

RepoDoctor reads root manifests and version files as data. It ignores script bodies. The report includes the source filenames and the effective conditions. Constraints on the same tool or package must all hold.

| Root inputs | Requirements derived |
| --- | --- |
| `package.json`, `.nvmrc`, `.node-version`, Node lockfiles and pnpm workspace file | Node, engines, Volta pins, package manager, OS and CPU lists, dependencies, dev and peer dependencies under `npm:`. With direct dependencies and no manager signal, the default is npm. |
| `pyproject.toml`, `.python-version`, `requirements.txt`, `uv.lock` | Python, uv or pip for package manifests, PEP 621 and Poetry direct requirements and simple requirements lines under `pypi:`. Names use lowercase and hyphens. |
| `Cargo.toml` | `rust` minimum, `cargo`, direct, dev and build dependencies under `cargo:`. |
| `go.mod` | Go version and toolchain minima, required modules under `go:`. |
| `CMakeLists.txt` | CMake and its declared minimum. |

Use `--requirements <file>` for a specific job. Each supplied scalar or platform list replaces its default or inferred value. Tool and dependency entries replace only the named ranges. Supply additional tools, system libraries or prerequisites here. Resource defaults are 1024 MiB each. A project with no recognized tools requires an explicit tool.

```json
{
  "schemaVersion": 1,
  "os": ["linux", "!darwin"],
  "arch": ["x64"],
  "osVersion": ">=6",
  "memoryMiB": 4096,
  "diskMiB": 8192,
  "tools": { "node": ">=22 <25", "pnpm": "9.5.1" },
  "dependencies": { "npm:@scope/lib": "^2.0.0" }
}
```

Use numeric versions with one to three components and an optional leading `v`. A bare `22` or `22.x` selects that family. Supported ranges include `*`, `=`, `==`, `<`, `<=`, `>`, `>=`, `^`, `~`, `~=`, whitespace or comma intersections and `||` alternatives. Even `*` requires an installed version. Unsupported detected ranges produce a gap. Resolve them from a trusted source before supplying an override.

This is a root-level check using lightweight parsers. It does not resolve workspaces, conditional requirements, transitive dependency graphs, CI matrices or arbitrary build logic. Supply missing requirements explicitly. An unresolved requirements-file directive blocks matching. Use a checkout with explicit package specifications.

## Execution and evidence

Planning needs read access. A rehearsal also needs permission to run the exact test and create a new receipt outside the checkout. Review the test and checkout first. A baseline runs with your OS permissions and can itself write files, launch processes or use the network. Choose a trusted offline, single-process test where possible. RepoDoctor provides no sandbox.

- Only `--rehearse <local-id> --record <new-file> -- <executable> <arguments...>` runs a command, and only after local compatibility checks. Use `node` for the current runtime or an absolute local executable path (`.exe` on Windows). Arguments are passed literally without an intervening shell. Never put secrets in arguments. RepoDoctor discards child output and records only hashes, timing and outcome. The child receives a limited environment with path, system root, temp, locale and time zone variables.
- The default timeout is 30000 ms. Set `--timeout-ms` from 1 to 600000. The timeout kills the direct child. A test that starts independent descendants must manage them itself. A changed checkout blocks all candidates after a rehearsal, even if the test exited successfully.
- To use a remote runner, run the same rehearsal on that machine with its ID marked `local`. Transfer its saved receipt through an approved offline channel. Mark that same ID `remote` here, preserve its other facts and use `--evidence <file>` with the same argv. Repeat the flag for distinct machines. Supply only the latest result per machine. No automatic discovery or synchronization occurs.
- Receipts are trusted operator inputs. They are unsigned. A pass lasts 24 hours from completion. Matching checks the Git revision, SHA-256 of working paths, modes and contents, effective requirements, runner ID, environment and full argv. Local reuse also checks the host and child environment. Remote reuse relies on the supplied environment revision and facts. Use synchronized clocks and exactly the same checkout bytes.
- Evidence requires a conventional Git root with a `.git` directory and a resolved detached HEAD, loose branch or packed branch. A static plan also works on an exported directory. Evidence covers ignored and untracked files, with only root Git metadata excluded. Use a stable source tree of at most 100000 entries and 512 MiB, without nested repositories, links, special files or `.env` and `.env.*` files. Keep inventory, receipts and generated output outside that tree.

## Automation and recovery

Use `--json` before the argument separator. Stdout contains one version 1 object. Read `runners[].gaps` for stable codes and the subject, required and actual values when available. Eligible runners sort first, then compatible candidates. Within each group, highest available memory wins, then highest free disk, then ascending case-sensitive ID. No eligible runner yields `bestRunner: null`.

| Exit | Meaning and recovery |
| --- | --- |
| 0 | A verified runner is available. Use `bestRunner`. |
| 1 | Input or file error. Correct `error.code` and `error.message` before retrying. Existing receipts are never overwritten. |
| 2 | Dispatch blocked. Correct missing facts or requirements, or rehearse again after a mismatch, expiry or checkout change. |
| 3 | Requested rehearsal blocked, failed, timed out or invalidated. Check the named runner's gaps and `baseline`. A blocked attempt creates no receipt. Fix the cause and use a new record filename for the retry. |
