/**
 * Split a shell command line into top-level segments separated by &&, ||, or ;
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
    if (!inSingle && !inDouble) {
      if ((ch === '&' && str[i + 1] === '&') || (ch === '|' && str[i + 1] === '|')) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }

  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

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

  for (const segment of segments) {
    // Skip inline node -e / python -c code bodies for shell command token checks
    const isInlineEval = /^(?:node|python|python3)\s+(?:-e|-p|-c)\s+/.test(segment);

    if (!isInlineEval) {
      // 1. rm -rf / rm -fr / rm -r / rm -f
      const rmMatch = segment.match(/\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*)(?:\s+([^\s;&|]+))?/);
      if (rmMatch) {
        const target = rmMatch[2] || '<path>';
        pushIssue(
          'posix-rm',
          rmMatch[0].trim(),
          `POSIX '${rmMatch[0].trim()}' fails in Windows cmd.exe and PowerShell (Remove-Item rejects '${rmMatch[1]}').`,
          `Use 'node -e "fs.rmSync('${target}', { recursive: true, force: true })"' in scripts, or 'Remove-Item -Recurse -Force ${target}' in PowerShell.`
        );
      }

      // 2. cp -r / cp -R / cp -rf
      const cpMatch = segment.match(/\bcp\s+(-[a-zA-Z]*[rR][a-zA-Z]*)(?:\s+([^\s;&|]+)\s+([^\s;&|]+))?/);
      if (cpMatch) {
        const src = cpMatch[2] || '<src>';
        const dest = cpMatch[3] || '<dest>';
        pushIssue(
          'posix-cp',
          cpMatch[0].trim(),
          `POSIX '${cpMatch[0].trim()}' fails in Windows cmd.exe and differs from PowerShell Copy-Item.`,
          `Use 'node -e "fs.cpSync('${src}', '${dest}', { recursive: true })"' in scripts, or 'Copy-Item -Recurse -Force ${src} ${dest}' in PowerShell.`
        );
      }

      // 3. mkdir -p
      const mkdirMatch = segment.match(/\bmkdir\s+-p(?:\s+([^\s;&|]+))?/);
      if (mkdirMatch) {
        const dir = mkdirMatch[1] || '<dir>';
        pushIssue(
          'posix-mkdir-p',
          mkdirMatch[0].trim(),
          "POSIX 'mkdir -p' creates a literal '-p' folder in cmd.exe or errors in PowerShell.",
          `Use 'node -e "fs.mkdirSync('${dir}', { recursive: true })"' in scripts, or 'New-Item -ItemType Directory -Force -Path ${dir}' in PowerShell.`
        );
      }

      // 4. chmod +x / chmod 755
      const chmodMatch = segment.match(/\bchmod\s+((?:[ugoa]*[+-][rwxXst]+)|(?:[0-7]{3,4}))(?:\s+([^\s;&|]+))?/);
      if (chmodMatch) {
        const target = chmodMatch[2] || '<file>';
        pushIssue(
          'posix-chmod',
          chmodMatch[0].trim(),
          `POSIX '${chmodMatch[0].trim()}' is unavailable in Windows cmd.exe and PowerShell.`,
          `Invoke the interpreter directly (for example 'node ${target}'), or set Git permissions with 'git update-index --chmod=+x ${target}'.`
        );
      }

      // 5. ln -s
      const lnMatch = segment.match(/\bln\s+-[a-zA-Z]*s[a-zA-Z]*(?:\s+([^\s;&|]+)\s+([^\s;&|]+))?/);
      if (lnMatch) {
        pushIssue(
          'posix-ln-s',
          lnMatch[0].trim(),
          `POSIX '${lnMatch[0].trim()}' is unavailable in Windows cmd.exe and PowerShell.`,
          "Use 'New-Item -ItemType SymbolicLink -Path <link> -Target <target>' in PowerShell or 'fs.symlinkSync' in Node.js."
        );
      }
    }

    // 6. Inline POSIX env assignment: KEY=val cmd (excluding cross-env)
    if (!/^cross-env\b/.test(segment)) {
      const envPrefixMatch = segment.match(
        /^(?:export\s+)?((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)+)([^\s;&|=][^\s;&|]*.*)$/
      );
      if (envPrefixMatch) {
        const rawPairs = envPrefixMatch[1].trim();
        const restCmd = envPrefixMatch[2].trim();
        const pairList = rawPairs.match(/[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)/g) || [rawPairs];
        const psExports = pairList
          .map((pair) => {
            const eq = pair.indexOf('=');
            const k = pair.slice(0, eq);
            const v = pair.slice(eq + 1).replace(/^["']|["']$/g, '');
            return `$env:${k} = '${v}'`;
          })
          .join('; ');
        pushIssue(
          'inline-posix-env',
          `${rawPairs} ${restCmd.split(/\s+/)[0]}`,
          `Inline POSIX environment assignment '${rawPairs}' before a command fails in Windows cmd.exe and PowerShell.`,
          `Use 'cross-env ${rawPairs} ${restCmd}' in package.json, or '${psExports}; ${restCmd}' in PowerShell.`
        );
      } else {
        const exportOnlyMatch = segment.match(/^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
        if (exportOnlyMatch) {
          const k = exportOnlyMatch[1];
          const v = exportOnlyMatch[2].trim().replace(/^["']|["']$/g, '');
          pushIssue(
            'posix-export',
            segment,
            `POSIX 'export ${k}=...' fails in Windows cmd.exe and PowerShell.`,
            `Use '$env:${k} = ''${v}''' in PowerShell.`
          );
        }
      }
    }

    // 7. Hardcoded /tmp paths
    const tmpMatch = segment.match(/(?:^|[\s"'=:(])(\/tmp(?:\/[^\s"';&|)]*)?)(?=$|[\s"';&|)])/);
    if (tmpMatch) {
      pushIssue(
        'posix-tmp-path',
        tmpMatch[1],
        `Hardcoded POSIX temporary path '${tmpMatch[1]}' is not portable to Windows drives.`,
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
