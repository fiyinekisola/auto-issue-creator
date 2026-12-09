#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { log as print } from 'node:console';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import process from 'node:process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = process.cwd();
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const showHelp = args.includes('--help') || args.includes('-h');

if (showHelp) {
  print('Usage: issue-machine [--dry-run] [--watch] [--interval=MINUTES] [--repo=OWNER/REPO] [--no-issue-type]');
  print('Run from the target repository. By default, findings are posted to GitHub.');
  process.exit(0);
}

async function watchScans() {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    throw new Error('Watch mode needs an interactive terminal so it can detect a key press.');
  }

  let intervalMinutes = 5;
  const scanArgs = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--watch') continue;
    if (args[i].startsWith('--interval=')) {
      intervalMinutes = Number(args[i].slice('--interval='.length));
      continue;
    }
    if (args[i] === '--interval') {
      intervalMinutes = Number(args[i + 1]);
      i += 1;
      continue;
    }
    scanArgs.push(args[i]);
  }

  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
    throw new Error('Scan interval must be a whole number of minutes from 1 to 1440.');
  }

  let stopRequested = false;
  const requestStop = () => { stopRequested = true; };
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', requestStop);

  try {
    do {
      print('\nStarting issue scan...');
      const result = await new Promise((resolve) => {
        const child = spawn(process.execPath, [scriptPath, ...scanArgs], {
          cwd: root,
          stdio: ['ignore', 'inherit', 'inherit'],
          windowsHide: true,
        });
        child.once('error', (error) => resolve({ error }));
        child.once('exit', (status, signal) => resolve({ status, signal }));
      });
      if (result.error) print(`Scan could not start: ${result.error.message}`);
      else if (result.status !== 0) print(`Scan ended with code ${result.status ?? result.signal}.`);
      if (stopRequested) break;

      print(`Next scan in ${intervalMinutes} minute(s). Press any key to stop.`);
      await Promise.race([
        delay(intervalMinutes * 60 * 1000),
        new Promise((resolve) => process.stdin.once('data', resolve)),
      ]);
    } while (!stopRequested);
  } finally {
    process.stdin.removeListener('data', requestStop);
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }

  print('Issue scan stopped.');
}

if (args.includes('--watch')) {
  try {
    await watchScans();
  } catch (error) {
    print(error.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode || 0);
}

const dryRun = process.argv.includes('--dry-run');
const repoArg = process.argv.find((arg) => arg.startsWith('--repo='))?.slice('--repo='.length);
const noIssueType = process.argv.includes('--no-issue-type');
const run = (command, args, options = {}) => execFileSync(command, args, {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
  ...options,
});

function findGh() {
  if (process.env.GH_BIN) return process.env.GH_BIN;
  return process.platform === 'win32' ? 'gh.exe' : 'gh';
}

function findCodex() {
  if (process.env.CODEX_BIN) {
    if (!existsSync(process.env.CODEX_BIN)) {
      throw new Error(`CODEX_BIN does not point to a file: ${process.env.CODEX_BIN}`);
    }
    return process.env.CODEX_BIN;
  }
  if (process.platform !== 'win32') return 'codex';

  try {
    const located = execFileSync('where.exe', ['codex.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/).map((item) => item.trim()).find(Boolean);
    if (located && existsSync(located)) return located;
  } catch {
    // The Codex desktop app executable may not be on PATH.
  }

  try {
    const install = execFileSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "(Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 -ExpandProperty InstallLocation)",
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const bundled = path.join(install, 'app', 'resources', 'codex.exe');
    if (install && existsSync(bundled)) return bundled;
  } catch {
    // Allow a standalone Codex CLI installation to be resolved below.
  }

  return 'codex.exe';
}

function getRepo() {
  if (repoArg) return repoArg;
  const remote = run('git', ['config', '--get', 'remote.origin.url']).trim();
  const match = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
  if (!match) throw new Error(`Cannot determine GitHub repository from origin: ${remote}. Pass --repo=OWNER/REPO.`);
  return match[1];
}

function normalize(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function diagnosticExcerpt(output) {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const matches = lines.filter((line) => /\bwarn(?:ing)?\b|\berror\b|failed|cannot find|not recognized|deprecated|enoent|\(!\)|✘|⚠/i.test(line));
  return (matches.length ? matches : lines.slice(-8)).slice(-8).join('\n  ');
}

const gh = findGh();
const codex = findCodex();
const repo = getRepo();
const projectPackagePath = path.join(root, 'package.json');
const projectPackage = existsSync(projectPackagePath) ? JSON.parse(readFileSync(projectPackagePath, 'utf8')) : null;
const hasBuildScript = typeof projectPackage?.scripts?.build === 'string';
const hasNpmLock = existsSync(path.join(root, 'package-lock.json')) || existsSync(path.join(root, 'npm-shrinkwrap.json'));
const schema = path.join(packageRoot, 'finding.schema.json');
const temp = mkdtempSync(path.join(tmpdir(), 'issue-machine-'));
const resultFile = path.join(temp, 'findings.json');

try {
  const existing = JSON.parse(run(gh, [
    'issue', 'list', '--repo', repo, '--state', 'all', '--limit', '1000',
    '--json', 'title,body,number,state',
  ]));
  const repoLabels = JSON.parse(run(gh, [
    'label', 'list', '--repo', repo, '--limit', '1000', '--json', 'name',
  ]));
  const availableLabels = new Map(repoLabels.map(({ name }) => [name.toLowerCase(), name]));
  const openIssues = existing.filter((issue) => issue.state === 'OPEN');
  const openTitles = new Set(openIssues.map((issue) => normalize(issue.title.replace(/^\[P[1-3]\]\s*/i, ''))));
  const fingerprints = new Set(existing.map((issue) => issue.body?.match(/<!-- issue-machine: ([a-f0-9]+) -->/)?.[1]).filter(Boolean));

  const windows = process.platform === 'win32';
  let buildContext = '\n\nNo npm build script found; build step skipped.';
  if (hasBuildScript) {
    print('Running production build...');
    const buildResult = spawnSync(windows ? (process.env.ComSpec || 'cmd.exe') : 'npm', windows
      ? ['/d', '/s', '/c', 'npm run build']
      : ['run', 'build'], {
      cwd: root,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    const buildOutput = [buildResult.stdout, buildResult.stderr].filter(Boolean).join('\n').trim();
    const buildDiagnostics = buildResult.error
      || buildResult.status !== 0
      || /\bwarn(?:ing)?\b|\berror\b|✘|⚠|\(!\)/i.test(buildOutput);
    const buildStatus = buildResult.error
      ? `could not start (${buildResult.error.message})`
      : `exited with code ${buildResult.status}`;
    print(buildDiagnostics
      ? `Build ${buildStatus}; reviewing its diagnostics.\n  ${diagnosticExcerpt(buildOutput) || '(no build output)'}`
      : 'Build succeeded without warnings or errors.');
    buildContext = buildDiagnostics
      ? `\n\nProduction build ${buildStatus}. Build output (last 20,000 characters):\n${buildOutput.slice(-20000) || '(no output)'}`
      : '\n\nProduction build succeeded with no warnings or errors.';
  } else {
    print('No npm build script found; skipping build.');
  }

  let auditContext = '\n\nNo npm lockfile found; dependency audit skipped.';
  if (hasNpmLock) {
    print('Checking dependency advisories...');
    const auditResult = spawnSync(windows ? (process.env.ComSpec || 'cmd.exe') : 'npm', windows
      ? ['/d', '/s', '/c', 'npm audit --json']
      : ['audit', '--json'], {
      cwd: root,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    try {
      const audit = JSON.parse(auditResult.stdout || '');
      if (auditResult.error || audit.error || !audit.metadata?.vulnerabilities) {
        throw new Error(audit.error?.summary || audit.error?.message || auditResult.error?.message || `npm audit exited with code ${auditResult.status}`);
      }
      const counts = audit.metadata?.vulnerabilities || {};
      const advisories = Object.entries(audit.vulnerabilities || {})
        .filter(([, vulnerability]) => ['high', 'critical'].includes(vulnerability.severity))
        .map(([name, vulnerability]) => ({
          package: name,
          severity: vulnerability.severity,
          direct: vulnerability.isDirect,
          range: vulnerability.range,
          advisories: (vulnerability.via || []).map((item) => typeof item === 'string' ? item : item.title),
          fixAvailable: vulnerability.fixAvailable,
        }));
      print(`Dependency audit: ${counts.critical || 0} critical, ${counts.high || 0} high, ${counts.moderate || 0} moderate, ${counts.low || 0} low.`);
      auditContext = `\n\nNPM audit counts: ${JSON.stringify(counts)}. High and critical dependency advisories:\n${JSON.stringify(advisories, null, 2).slice(0, 16000) || '(none)'}`;
    } catch {
      const auditError = auditResult.error?.message || diagnosticExcerpt(auditResult.stderr || auditResult.stdout || 'No audit output.');
      print(`Dependency audit could not complete: ${auditError}`);
      auditContext = `\n\nNPM audit could not complete: ${auditError}. Treat this as an environment/tooling diagnostic, not a project vulnerability.`;
    }
  } else {
    print('No npm lockfile found; skipping dependency audit.');
  }

  const prompt = [
    'Review the tracked source code in this repository for concrete, reproducible bugs or security vulnerabilities.',
    'Also review the production build output included below. Report actionable, repeatable project-owned build warnings and errors. Ignore environment-only failures such as missing tools or dependencies unless the project configuration causes them.',
    'Review npm audit results for high and critical dependency vulnerabilities. Group transitive advisories that share one practical upgrade into a single issue; avoid creating one issue per transitive package. Include the affected dependency and available fix information in the evidence.',
    'When reviewing concurrent operations, trace the final stored values and account for whether writes are atomic increments or assignments. Do not claim a value is counted twice if concurrent writes only overwrite it with the same computed value; describe duplicate records or responses separately.',
    'Do not change files or run tests. Do not report style, speculative concerns, or issues already clearly handled in the code.',
    'Return only findings supported by specific code or build evidence. Use repository-relative paths and the first relevant 1-based line number when known; use an empty path and null line when build output has no source location.',
    'Classify functional defects as Bug and actionable build-warning cleanup as Task.',
    'Set priority to Medium for an issue with meaningful user impact and Low for a limited-impact issue. Set effort to Low for a small, localized fix and Medium for work requiring broader investigation or changes.',
    'Mark good_first_issue true only if a new contributor can reasonably fix it with limited context; otherwise false.',
    'Set reduce_errors true only for build-warning or error-reduction tasks; otherwise false.',
    'Keep each title concise and phrase it as a specific problem. Explain the triggering condition in evidence and the consequence in impact.',
    `Existing open GitHub issues (do not repeat these or equivalent work):\n${openIssues.map((issue) => `#${issue.number} ${issue.title}`).join('\n') || '(none)'}`,
    'First report new, concrete bugs, high or critical dependency vulnerabilities, or project-owned build problems. If there is no new Medium-priority bug, no significant project-owned build failure, and no new High or Critical dependency issue, also look for exactly one small, self-contained improvement a new contributor could complete with limited context. Good candidates include a focused test, documentation fix, accessibility improvement, or small UX cleanup. Make this fallback a Task with Low priority, Low effort, and good_first_issue true. Do not invent busywork or suggest broad refactors; if no worthwhile item exists, return no fallback.',
    buildContext,
    auditContext,
  ].join('\n');

  print(`Reviewing ${repo} with Codex...`);
  try {
    execFileSync(codex, [
      'exec', '--ephemeral', '--sandbox', 'read-only', '--cd', root,
      '--output-schema', schema, '-o', resultFile, prompt,
    ], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (error) {
    const details = String(error.stderr || error.message).trim().split(/\r?\n/).slice(-12).join('\n');
    throw new Error(`Codex review failed${details ? `:\n${details}` : ''}`);
  }

  const findings = JSON.parse(readFileSync(resultFile, 'utf8')).findings;
  if (findings.length === 0) {
    print('No actionable findings.');
    process.exitCode = 0;
  } else {
    print(`Codex found ${findings.length} candidate finding(s).`);
  }

  for (const finding of findings) {
    const fingerprint = createHash('sha256')
      .update(`${normalize(finding.title)}\n${finding.path}\n${finding.line ?? ''}\n${normalize(finding.evidence)}`)
      .digest('hex').slice(0, 20);
    if (fingerprints.has(fingerprint) || openTitles.has(normalize(finding.title))) {
      print(`Skipping duplicate: ${finding.title}`);
      continue;
    }

    const body = [
      `**Type:** ${finding.type}`,
      `**Priority:** ${finding.priority}`,
      `**Effort:** ${finding.effort}`,
      '',
      ...(finding.path ? [`**Location:** [${finding.path}${finding.line ? `:${finding.line}` : ''}](${`https://github.com/${repo}/blob/HEAD/${finding.path}${finding.line ? `#L${finding.line}` : ''}`})`, ''] : []),
      '**Evidence**',
      finding.evidence,
      '',
      '**Impact**',
      finding.impact,
      '',
      `<!-- issue-machine: ${fingerprint} -->`,
    ].join('\n');

    const requestedLabels = finding.type === 'Bug'
      ? ['bug', 'enhancement', 'help wanted']
      : ['enhancement', 'help wanted'];
    if (finding.reduce_errors) requestedLabels.push('reduce errors');
    if (finding.good_first_issue) requestedLabels.push('good first issue');
    const labels = requestedLabels.map((label) => availableLabels.get(label)).filter(Boolean);

    if (dryRun) {
      print(`\n[${finding.type} · ${finding.priority} · ${finding.effort}] ${finding.title}\nLabels: ${labels.join(', ')}\n${body}`);
    } else {
      const args = ['issue', 'create', '--repo', repo, '--title', finding.title, '--body', body];
      if (!noIssueType) args.push('--type', finding.type);
      for (const label of labels) args.push('--label', label);
      const url = run(gh, args).trim();
      print(`Posted ${url}`);
      fingerprints.add(fingerprint);
      openTitles.add(normalize(finding.title));
    }
  }

  if (dryRun) print('\nDry run complete; no issues were posted.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
