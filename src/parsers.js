import fs from 'node:fs';
import path from 'node:path';

/**
 * Extract environment variable names from .env or .env.example text.
 * Values are only scanned to recognize quoted multiline fields, never returned.
 *
 * @param {string} content
 * @returns {string[]}
 */
export function parseEnvKeys(content) {
  const seen = new Set();
  let quote = null;

  for (const line of String(content).split(/\r\n|\n|\r/)) {
    let offset = 0;
    if (!quote) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*/);
      if (!match) continue;
      seen.add(match[1]);
      offset = match[0].length;
      const first = line[offset];
      if (first !== '"' && first !== "'" && first !== '`') continue;
      quote = first;
      offset += 1;
    }

    for (; offset < line.length; offset += 1) {
      if (quote === '"' && line[offset] === '\\') {
        offset += 1;
      } else if (line[offset] === quote) {
        quote = null;
        break;
      }
    }
  }

  return [...seen];
}

const MAX_ENV_BYTES = 1024 * 1024;
const ENV_STAT_OPTIONS = { bigint: true };

function isSafeEnvFile(stats) {
  return stats.isFile() && stats.nlink === 1n && stats.size <= BigInt(MAX_ENV_BYTES);
}

function matchesEnvSnapshot(before, after) {
  return isSafeEnvFile(after) && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function inspectEnvFile(filePath, readKeys) {
  let fd;
  let before;
  try {
    before = fs.lstatSync(filePath, ENV_STAT_OPTIONS);
    if (!isSafeEnvFile(before)) return { state: 'skipped' };
    if (!readKeys) return { state: 'ok', keys: [] };

    // O_NOFOLLOW is not available on every platform. Recheck the path and opened
    // file identity before reading, and discard results if either changes.
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    fd = fs.openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!matchesEnvSnapshot(before, fs.fstatSync(fd, ENV_STAT_OPTIONS)) ||
        !matchesEnvSnapshot(before, fs.lstatSync(filePath, ENV_STAT_OPTIONS))) {
      return { state: 'skipped' };
    }

    const expected = Number(before.size);
    const buffer = Buffer.alloc(expected + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== expected || !matchesEnvSnapshot(before, fs.fstatSync(fd, ENV_STAT_OPTIONS)) ||
        !matchesEnvSnapshot(before, fs.lstatSync(filePath, ENV_STAT_OPTIONS))) {
      return { state: 'skipped' };
    }
    return { state: 'ok', keys: parseEnvKeys(buffer.toString('utf8', 0, length)) };
  } catch (err) {
    return { state: !before && err.code === 'ENOENT' ? 'missing' : 'skipped' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Compare .env.example against .env in repoDir and return key-only diagnostics.
 *
 * @param {string} repoDir
 */
export function checkEnvFiles(repoDir) {
  const example = inspectEnvFile(path.join(repoDir, '.env.example'), true);
  const exampleKeys = example.keys ?? [];
  const actual = inspectEnvFile(path.join(repoDir, '.env'), exampleKeys.length > 0);
  const exampleExists = example.state !== 'missing';
  const envExists = actual.state !== 'missing';
  const skippedFiles = [];
  if (example.state === 'skipped') skippedFiles.push('.env.example');
  if (actual.state === 'skipped') skippedFiles.push('.env');

  if (skippedFiles.length > 0) {
    return { exampleExists, envExists, exampleKeys, missingKeys: [], status: 'unavailable', skippedFiles };
  }

  if (!exampleExists) {
    return {
      exampleExists: false,
      envExists,
      exampleKeys: [],
      missingKeys: [],
      status: envExists ? 'ok' : 'none'
    };
  }

  const definedSet = new Set(actual.keys);
  const missingKeys = exampleKeys.filter((key) => !definedSet.has(key));
  let status = 'ok';
  if (!envExists && exampleKeys.length > 0) {
    status = 'missing-env-file';
  } else if (missingKeys.length > 0) {
    status = 'missing-keys';
  }

  return {
    exampleExists: true,
    envExists,
    exampleKeys,
    missingKeys,
    status
  };
}

/**
 * Strip inline '#' comments outside single or double quotes.
 *
 * @param {string} line
 * @returns {string}
 */
function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Parse a basic TOML value (string, boolean, number, array of primitives, or inline table).
 *
 * @param {string} raw
 * @returns {any}
 */
function parseTomlValue(raw) {
  const val = raw.trim();
  if (!val) return '';

  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    return val.slice(1, -1);
  }
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return Number(val);

  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let depth = 0;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === '[' || ch === '{') depth += 1;
        else if (ch === ']' || ch === '}') depth -= 1;
        else if (ch === ',' && depth === 0) {
          if (current.trim()) items.push(parseTomlValue(current));
          current = '';
          continue;
        }
      }
      current += ch;
    }
    if (current.trim()) items.push(parseTomlValue(current));
    return items;
  }

  if (val.startsWith('{') && val.endsWith('}')) {
    const obj = Object.create(null);
    const inner = val.slice(1, -1).trim();
    if (!inner) return obj;
    const parts = inner.split(',');
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx > 0) {
        const k = part.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
        const v = part.slice(eqIdx + 1).trim();
        obj[k] = parseTomlValue(v);
      }
    }
    return obj;
  }

  return val;
}

/**
 * Lightweight zero-dependency TOML parser sufficient for pyproject.toml and Cargo.toml.
 * Sections are keyed by full dotted path in `sections` (e.g. `sections['project']`, `sections['tool.uv']`).
 *
 * @param {string} content
 * @returns {{ root: Record<string, any>, sections: Record<string, Record<string, any> | Record<string, any>[]> }}
 */
export function parseMinimalToml(content) {
  const root = Object.create(null);
  const sections = Object.create(null);
  let currentTarget = root;

  const lines = String(content).split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    i += 1;

    const cleaned = stripTomlComment(rawLine).trim();
    if (!cleaned) continue;

    // Array of tables header [[...]]
    const arrayHeader = cleaned.match(/^\[\[([^\]]+)\]\]$/);
    if (arrayHeader) {
      const sectionName = arrayHeader[1].trim();
      if (!Array.isArray(sections[sectionName])) {
        sections[sectionName] = [];
      }
      const entry = Object.create(null);
      sections[sectionName].push(entry);
      currentTarget = entry;
      continue;
    }

    // Standard table header [...]
    const tableHeader = cleaned.match(/^\[([^\]]+)\]$/);
    if (tableHeader) {
      const sectionName = tableHeader[1].trim();
      if (!sections[sectionName] || Array.isArray(sections[sectionName])) {
        sections[sectionName] = Object.create(null);
      }
      currentTarget = sections[sectionName];
      continue;
    }

    const eqIdx = cleaned.indexOf('=');
    if (eqIdx === -1) continue;

    const key = cleaned.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
    let rhs = cleaned.slice(eqIdx + 1).trim();

    // Handle multiline triple-quoted strings by skipping until closing delimiter
    if (rhs.startsWith('"""') || rhs.startsWith("'''")) {
      const delim = rhs.slice(0, 3);
      if (rhs.length >= 6 && rhs.endsWith(delim)) {
        currentTarget[key] = rhs.slice(3, -3);
        continue;
      }
      const buf = [rhs.slice(3)];
      while (i < lines.length) {
        const nextLine = lines[i];
        i += 1;
        const closeIdx = nextLine.indexOf(delim);
        if (closeIdx !== -1) {
          buf.push(nextLine.slice(0, closeIdx));
          break;
        }
        buf.push(nextLine);
      }
      currentTarget[key] = buf.join('\n');
      continue;
    }

    // Handle multiline bracket arrays
    if (rhs.startsWith('[')) {
      let bracketBalance = 0;
      let inSingle = false;
      let inDouble = false;
      const countBrackets = (str) => {
        for (let c = 0; c < str.length; c += 1) {
          const ch = str[c];
          if (ch === "'" && !inDouble) inSingle = !inSingle;
          else if (ch === '"' && !inSingle) inDouble = !inDouble;
          else if (!inSingle && !inDouble) {
            if (ch === '[') bracketBalance += 1;
            else if (ch === ']') bracketBalance -= 1;
          }
        }
      };
      countBrackets(rhs);
      while (bracketBalance > 0 && i < lines.length) {
        const nextCleaned = stripTomlComment(lines[i]).trim();
        i += 1;
        if (nextCleaned) {
          rhs += ` ${nextCleaned}`;
          countBrackets(nextCleaned);
        }
      }
    }

    currentTarget[key] = parseTomlValue(rhs);
  }

  return { root, sections };
}

/**
 * Extract normalized Python package names from requirements.txt content.
 *
 * @param {string} content
 * @returns {string[]}
 */
export function parseRequirementsTxt(content) {
  const packages = [];
  const seen = new Set();
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line || line.startsWith('-')) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)/);
    if (match) {
      const pkg = match[1].toLowerCase().replace(/_/g, '-');
      if (!seen.has(pkg)) {
        seen.add(pkg);
        packages.push(pkg);
      }
    }
  }
  return packages;
}

/**
 * Extract normalized package names from PEP 621 dependency strings.
 *
 * @param {unknown} list
 * @returns {string[]}
 */
export function extractPep508Names(list) {
  if (!Array.isArray(list)) return [];
  const names = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const match = item.trim().match(/^([A-Za-z0-9_.-]+)/);
    if (match) {
      names.push(match[1].toLowerCase().replace(/_/g, '-'));
    }
  }
  return names;
}

/**
 * Parse go.mod for module path, Go version, and optional toolchain.
 *
 * @param {string} content
 */
export function parseGoMod(content) {
  const text = String(content);
  const moduleMatch = text.match(/^\s*module\s+(\S+)/m);
  const goMatch = text.match(/^\s*go\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/m);
  const toolchainMatch = text.match(/^\s*toolchain\s+(\S+)/m);

  return {
    moduleName: moduleMatch ? moduleMatch[1] : null,
    goVersion: goMatch ? goMatch[1] : null,
    toolchain: toolchainMatch ? toolchainMatch[1] : null
  };
}

/**
 * Parse CMakeLists.txt for minimum CMake version and project name.
 *
 * @param {string} content
 */
export function parseCMakeLists(content) {
  const text = String(content);
  const versionMatch = text.match(/cmake_minimum_required\s*\(\s*VERSION\s+([0-9.]+)/i);
  const projectMatch = text.match(/project\s*\(\s*([^\s)]+)/i);

  return {
    cmakeMinimumVersion: versionMatch ? versionMatch[1] : null,
    projectName: projectMatch ? projectMatch[1] : null
  };
}

/**
 * Parse Makefile targets and tab-indented recipe commands.
 *
 * @param {string} content
 * @returns {Array<{ target: string, line: number, commands: Array<{ line: number, command: string }> }>}
 */
export function parseMakefile(content) {
  const rawLines = String(content).split(/\r?\n/);
  const targets = [];
  let current = null;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    let line = rawLines[idx];
    const lineNum = idx + 1;

    if (!line.trim() || line.trim().startsWith('#')) {
      continue;
    }

    if (line.startsWith('\t') && current) {
      let cmd = line.replace(/^\t+[@+-]*/, '').trim();
      while (cmd.endsWith('\\') && idx + 1 < rawLines.length) {
        idx += 1;
        cmd = `${cmd.slice(0, -1).trim()} ${rawLines[idx].trim()}`;
      }
      if (cmd) {
        current.commands.push({ line: lineNum, command: cmd });
      }
      continue;
    }

    const targetMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:(?!=)/);
    if (targetMatch && !targetMatch[1].startsWith('.')) {
      current = {
        target: targetMatch[1],
        line: lineNum,
        commands: []
      };
      targets.push(current);
    } else if (!line.startsWith(' ')) {
      current = null;
    }
  }

  return targets;
}

/**
 * Extract scalar or inline-list version values from workflow YAML without interpolating ${{ ... }}.
 *
 * @param {string} content
 * @param {string} key
 * @returns {string | null}
 */
function extractWorkflowVersionKey(content, key) {
  const regex = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'gm');
  const candidates = [];
  let match;
  while ((match = regex.exec(content)) !== null) {
    const raw = stripTomlComment(match[1]).trim();
    if (!raw || raw.includes('${{')) continue;
    if (raw.startsWith('[') && raw.endsWith(']')) {
      const items = raw
        .slice(1, -1)
        .split(',')
        .map((v) => v.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
      if (items.length > 0) candidates.push(items.join(', '));
    } else {
      candidates.push(raw.replace(/^["']|["']$/g, ''));
    }
  }
  return candidates.length > 0 ? candidates[0] : null;
}

/**
 * Parse a GitHub Actions workflow YAML file for setup actions, runtime versions, and `run:` commands.
 *
 * @param {string} content
 * @param {string} fileName
 */
export function parseWorkflowYaml(content, fileName) {
  const text = String(content);
  const lines = text.split(/\r?\n/);

  const actions = [];
  const runsOn = [];
  const runBlocks = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const cleaned = stripTomlComment(raw);

    const usesMatch = cleaned.match(/^\s*(?:-\s*)?uses\s*:\s*([^\s#]+)/);
    if (usesMatch) {
      actions.push(usesMatch[1].replace(/^["']|["']$/g, ''));
    }

    const runsOnMatch = cleaned.match(/^\s*runs-on\s*:\s*(.+)$/);
    if (runsOnMatch) {
      runsOn.push(runsOnMatch[1].trim());
    }

    const runMatch = cleaned.match(/^(\s*)(?:-\s*)?run\s*:\s*(.*)$/);
    if (runMatch) {
      const baseIndent = runMatch[1].length;
      const inlinePart = runMatch[2].trim();
      const startLine = i + 1;

      // Look nearby in the same step for `shell:`
      let shell = null;
      for (let back = Math.max(0, i - 4); back <= Math.min(lines.length - 1, i + 4); back += 1) {
        if (back === i) continue;
        const stepLine = lines[back];
        if (/^\s*-\s+/.test(stepLine) && back > i) break;
        const shellMatch = stepLine.match(/^\s*shell\s*:\s*(\S+)/);
        if (shellMatch) {
          shell = shellMatch[1].replace(/^["']|["']$/g, '');
          break;
        }
        if (/^\s*-\s+/.test(stepLine) && back < i) break;
      }

      if (/^[|>][-+]?$/.test(inlinePart) || inlinePart === '') {
        const blockCommands = [];
        let blockIndent = null;
        while (i + 1 < lines.length) {
          const nextRaw = lines[i + 1];
          if (!nextRaw.trim()) {
            i += 1;
            continue;
          }
          const nextIndent = nextRaw.match(/^(\s*)/)[1].length;
          if (blockIndent === null) {
            if (nextIndent <= baseIndent) break;
            blockIndent = nextIndent;
          } else if (nextIndent < blockIndent) {
            break;
          }
          i += 1;
          let cmdLine = nextRaw.trim();
          if (cmdLine.startsWith('#')) continue;
          while (cmdLine.endsWith('\\') && i + 1 < lines.length) {
            i += 1;
            cmdLine = `${cmdLine.slice(0, -1).trim()} ${lines[i].trim()}`;
          }
          blockCommands.push({ line: i + 1, command: cmdLine });
        }
        if (blockCommands.length > 0) {
          runBlocks.push({ line: startLine, shell, commands: blockCommands });
        }
      } else {
        const unquoted = inlinePart.replace(/^["']|["']$/g, '').trim();
        if (unquoted) {
          runBlocks.push({
            line: startLine,
            shell,
            commands: [{ line: startLine, command: unquoted }]
          });
        }
      }
    }
  }

  return {
    fileName,
    actions,
    runsOn,
    versions: {
      node: extractWorkflowVersionKey(text, 'node-version'),
      python: extractWorkflowVersionKey(text, 'python-version'),
      go: extractWorkflowVersionKey(text, 'go-version'),
      rust: extractWorkflowVersionKey(text, 'toolchain'),
      pnpm: extractWorkflowVersionKey(text, 'version')
        && actions.some((a) => a.startsWith('pnpm/action-setup'))
        ? extractWorkflowVersionKey(text, 'version')
        : null
    },
    runBlocks
  };
}
