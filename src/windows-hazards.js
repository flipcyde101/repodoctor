/**
 * Split a shell command line at common command and pipeline separators
 * while respecting single and double quotes.
 *
 * @param {string} command
 * @returns {string[]}
 */
export function splitShellSegments(command) {
  const segments = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const str = String(command);
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && /[;&|\n]/.test(ch)) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

function splitShellWords(segment) {
  // This is token recognition, not a shell parser. Never put raw operands
  // into the report, including when an unfamiliar shell construct is used.
  return segment.match(/(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s"'\\])+/g) ?? [];
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/**
 * Inspect a single command string for POSIX-only patterns that break on Windows cmd.exe / PowerShell.
 *
 * @param {string} command
 * @param {{ source: string, location: string }} meta
 * @returns {Array<{
 *   rule: string,
 *   source: string,
 *   location: string,
 *   snippet: string,
 *   message: string,
 *   suggestion: string
 * }>}
 */
export function detectCommandHazards(command, meta) {
  const issues = [];
  const seenRules = new Set();
  const pushIssue = (rule, snippet, message, suggestion) => {
    const dedupeKey = `${rule}:${snippet}`;
    if (seenRules.has(dedupeKey)) return;
    seenRules.add(dedupeKey);
    issues.push({
      rule,
      source: meta.source,
      location: meta.location,
      snippet,
      message,
      suggestion
    });
  };

  const segments = splitShellSegments(command);

  for (const rawSegment of segments) {
    const words = splitShellWords(rawSegment);
    const exports = words[0] === 'export';
    const names = [];
    let offset = exports || words[0] === 'env' ? 1 : 0;
    for (; offset < words.length; offset += 1) {
      const match = words[offset].match(ASSIGNMENT);
      if (!match) break;
      names.push(match[1]);
    }
    if (names.length > 0) {
      const assignments = names.map((name) => `${name}=<value>`).join(' ');
      const powershell = names.map((name) => `$env:${name} = '<value>'`).join('; ');
      pushIssue(
        exports ? 'posix-export' : 'inline-posix-env',
        exports ? `export ${assignments}` : assignments,
        'POSIX environment assignment syntax is not supported by Windows cmd.exe or PowerShell.',
        `Use ${powershell} in PowerShell, or use cross-env ${assignments} <command> in package scripts.`
      );
    }

    const segment = words.filter((word) => !ASSIGNMENT.test(word)).join(' ');
    // Skip inline node -e / python -c code bodies for shell command token checks
    const isInlineEval = /^(?:node|python|python3)\s+(?:-e|-p|-c)\s+/.test(segment);

    if (!isInlineEval) {
      // 1. rm -rf / rm -fr / rm -r / rm -f
      if (/\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*/.test(segment)) {
        pushIssue(
          'posix-rm',
          'rm -r/-f <path>',
          'POSIX rm flags are not supported by Windows cmd.exe or PowerShell Remove-Item.',
          "Use Remove-Item -LiteralPath '<path>' with -Recurse or -Force as required, or use Node's fs.rmSync."
        );
      }

      // 2. cp -r / cp -R / cp -rf
      if (/\bcp\s+-[a-zA-Z]*[rR][a-zA-Z]*/.test(segment)) {
        pushIssue(
          'posix-cp',
          'cp -r <src> <dest>',
          'POSIX recursive cp flags differ from PowerShell Copy-Item.',
          "Use Copy-Item -Recurse -LiteralPath '<src>' -Destination '<dest>', or use Node's fs.cpSync."
        );
      }

      // 3. mkdir -p
      if (/\bmkdir\s+-p\b/.test(segment)) {
        pushIssue(
          'posix-mkdir-p',
          'mkdir -p <dir>',
          "POSIX 'mkdir -p' creates a literal '-p' folder in cmd.exe or errors in PowerShell.",
          "Use New-Item -ItemType Directory -Force -Path '<dir>', or use Node's fs.mkdirSync."
        );
      }

      // 4. chmod +x / chmod 755
      if (/\bchmod\s+(?:[ugoa]*[+-][rwxXst]+|[0-7]{3,4})/.test(segment)) {
        pushIssue(
          'posix-chmod',
          'chmod <mode> <file>',
          'POSIX chmod is unavailable in Windows cmd.exe and PowerShell.',
          "Invoke the interpreter directly (for example node '<file>'), or set executable permissions in Git."
        );
      }

      // 5. ln -s
      if (/\bln\s+-[a-zA-Z]*s[a-zA-Z]*/.test(segment)) {
        pushIssue(
          'posix-ln-s',
          'ln -s <target> <link>',
          'POSIX ln -s is unavailable in Windows cmd.exe and PowerShell.',
          "Use 'New-Item -ItemType SymbolicLink -Path <link> -Target <target>' in PowerShell or 'fs.symlinkSync' in Node.js."
        );
      }
    }

    // Hardcoded /tmp paths
    if (/(?:^|[\s"'=:(])\/tmp(?:\/[^\s"';&|)]*)?(?=$|[\s"';&|)])/.test(segment)) {
      pushIssue(
        'posix-tmp-path',
        '/tmp[/<path>]',
        'Hardcoded POSIX temporary paths are not portable to Windows drives.',
        "Use 'os.tmpdir()' in Node.js, 'tempfile.gettempdir()' in Python, or '$env:TEMP' in PowerShell."
      );
    }

    // 8. /dev/null redirection
    const devNullMatch = segment.match(/(?:^|[\s>=])(\/dev\/null)(?=$|[\s"';&|)])/);
    if (devNullMatch) {
      pushIssue(
        'posix-dev-null',
        '/dev/null',
        "POSIX '/dev/null' redirection fails in Windows cmd.exe and PowerShell.",
        "Redirect to '$null' in PowerShell ('cmd *> $null'), 'NUL' in cmd.exe, or use '{ stdio: \"ignore\" }' in Node.js."
      );
    }
  }

  return issues;
}

/**
 * Scan package.json scripts, Makefile targets, and GitHub Actions workflows for Windows hazards.
 *
 * @param {{
 *   packageJson?: Record<string, any> | null,
 *   makefileTargets?: Array<{ target: string, commands: Array<{ line: number, command: string }> }>,
 *   workflows?: Array<{ fileName: string, runsOn: string[], runBlocks: Array<{ line: number, shell: string | null, commands: Array<{ line: number, command: string }> }> }>
 * }} inputs
 */
export function scanWindowsHazards({ packageJson = null, makefileTargets = [], workflows = [] } = {}) {
  const hazards = [];

  if (packageJson && packageJson.scripts && typeof packageJson.scripts === 'object') {
    for (const [scriptName, scriptCmd] of Object.entries(packageJson.scripts)) {
      if (typeof scriptCmd !== 'string') continue;
      const found = detectCommandHazards(scriptCmd, {
        source: 'package.json',
        location: `scripts.${scriptName}`
      });
      hazards.push(...found);
    }
  }

  for (const targetEntry of makefileTargets) {
    for (const cmdEntry of targetEntry.commands) {
      const found = detectCommandHazards(cmdEntry.command, {
        source: 'Makefile',
        location: `${targetEntry.target}:${cmdEntry.line}`
      });
      hazards.push(...found);
    }
  }

  for (const wf of workflows) {
    for (const block of wf.runBlocks) {
      for (const cmdEntry of block.commands) {
        const found = detectCommandHazards(cmdEntry.command, {
          source: `.github/workflows/${wf.fileName}`,
          location: `line ${cmdEntry.line}`
        });
        hazards.push(...found);
      }
    }
  }

  return hazards;
}
