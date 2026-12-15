const STACK_LABELS = {
  node: 'Node.js',
  python: 'Python',
  rust: 'Rust',
  go: 'Go',
  cmake: 'C/C++ (CMake)'
};

function labelStack(id) {
  return STACK_LABELS[id] || id;
}

/**
 * Format an inspectRepo result for human terminal output.
 *
 * @param {ReturnType<import('./inspect.js').inspectRepo>} report
 * @returns {string}
 */
export function formatInspectReport(report) {
  const lines = [];
  lines.push(`Repository: ${report.repoName}`);
  lines.push(`Path:       ${report.repoDir}`);

  const stackText =
    report.stacks.length > 0 ? report.stacks.map(labelStack).join(', ') : 'Unknown';
  lines.push(`Stacks:     ${stackText}`);

  const pmText =
    report.packageManagers.length > 0 ? report.packageManagers.join(', ') : 'None detected';
  lines.push(
    `Pkg Mgr:    ${pmText}${report.packageManagerSpec ? ` (pinned: ${report.packageManagerSpec})` : ''}`
  );

  lines.push(
    `Manifests:  ${report.manifests.length > 0 ? report.manifests.join(', ') : 'None found'}`
  );

  lines.push('');
  lines.push('Required Runtimes:');
  const runtimeEntries = Object.entries(report.runtimes || {});
  if (runtimeEntries.length === 0) {
    lines.push('  (none explicitly pinned)');
  } else {
    for (const [runtime, ver] of runtimeEntries) {
      lines.push(`  ${runtime.padEnd(10)} ${ver}`);
    }
  }

  lines.push('');
  lines.push('Canonical Commands:');
  for (const slot of ['install', 'build', 'typecheck', 'lint', 'test']) {
    const val = report.commands[slot] || '(not detected)';
    lines.push(`  ${slot.padEnd(10)} ${val}`);
  }

  lines.push('');
  lines.push('Environment (.env.example vs .env):');
  if (report.env.status === 'unavailable') {
    lines.push(`  WARNING: Key comparison unavailable. Skipped: ${report.env.skippedFiles.join(', ')}.`);
  } else if (!report.env.exampleExists) {
    lines.push(
      report.env.envExists
        ? '  No .env.example present (.env exists).'
        : '  No .env.example present.'
    );
  } else if (report.env.missingKeys.length === 0) {
    lines.push(`  OK (${report.env.exampleKeys.length} required key(s) present in .env).`);
  } else if (!report.env.envExists) {
    lines.push(
      `  WARNING: .env file is missing. Missing key(s) (${report.env.missingKeys.length}): ${report.env.missingKeys.join(', ')}`
    );
  } else {
    lines.push(
      `  WARNING: Missing key(s) in .env (${report.env.missingKeys.length}): ${report.env.missingKeys.join(', ')}`
    );
  }

  lines.push('');
  lines.push(`Windows / PowerShell Compatibility (${report.windowsHazards.length} issue(s)):`);
  if (report.windowsHazards.length === 0) {
    lines.push('  OK - No POSIX-only script or workflow hazards detected.');
  } else {
    for (const hazard of report.windowsHazards) {
      lines.push(`  - [${hazard.rule}] ${hazard.source} (${hazard.location}): ${hazard.snippet}`);
      lines.push(`    Why: ${hazard.message}`);
      lines.push(`    Fix: ${hazard.suggestion}`);
    }
  }

  if (Array.isArray(report.warnings) && report.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of report.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  return lines.join('\n');
}

/**
 * Format an envCheck result for human terminal output.
 *
 * @param {ReturnType<import('./env-check.js').envCheck>} report
 * @returns {string}
 */
export function formatEnvCheckReport(report) {
  const lines = [];
  lines.push(
    `Machine Toolchain Audit (${report.platform}) - ${report.summary.availableTools}/${report.summary.totalTools} available`
  );
  lines.push('');
  lines.push('Tools:');
  for (const tool of report.tools) {
    const badge = tool.available ? '[OK]     ' : '[MISSING]';
    const ver = tool.available ? tool.version : 'not found';
    lines.push(`  ${badge} ${tool.name.padEnd(10)} ${ver}`);
  }

  lines.push('');
  lines.push('Git Configuration:');
  lines.push(`  core.autocrlf: ${report.gitConfig.coreAutocrlf} (${report.gitConfig.note})`);

  lines.push('');
  lines.push(`Workspace Storage (${report.workspace.path}):`);
  if (!report.workspace.exists) {
    lines.push('  Directory not present on this machine.');
  } else {
    const spaceText =
      report.workspace.freeGb !== null && report.workspace.totalGb !== null
        ? `${report.workspace.freeGb} GB free / ${report.workspace.totalGb} GB total [${report.workspace.diskStatus.toUpperCase()}]`
        : `Unavailable [${report.workspace.diskStatus.toUpperCase()}]`;
    lines.push(`  Disk Space:    ${spaceText}`);

    const cache = report.workspace.cacheDir;
    const cacheStatus = cache.ready
      ? `READY (writable, ${cache.entries.length} subdir(s))`
      : cache.exists
        ? 'NOT WRITABLE'
        : 'MISSING';
    lines.push(`  Shared .cache: ${cacheStatus} (${cache.path})`);
    if (report.workspace.siblingCaches.length > 0) {
      lines.push(`  Extra Caches:  ${report.workspace.siblingCaches.join(', ')}`);
    }
  }

  return lines.join('\n');
}
