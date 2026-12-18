import {execFileSync} from 'node:child_process';
import {appendFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Only print fixed labels and numeric run links. Job names and logs can contain untrusted PR data.
function area(job) {
  const step = job.steps?.find(item => item.conclusion === 'failure')?.name ?? '';
  if (/actions\/|Clean lockfile|Install pinned|Set up job/.test(step)) return 'Setup or artifact transfer';
  if (/^Lint |^Analyze PowerShell/.test(step)) return 'Static checks';
  if (job.name.includes('AddressSanitizer')) return 'Native ASan';
  if (job.name.includes('runtime and UI')) return 'Runtime or UI';
  if (job.name.includes('compiled artifacts')) return 'Build or CTest';
  if (job.name.includes('x64 tests')) return 'Typecheck or tests';
  if (job.name.includes('installer')) return 'Installer';
  return 'Other';
}

export function reliabilityReport(request, currentRun, repository) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repository) || /\/\.{1,2}$/.test(repository)) {
    throw new Error('Expected a GitHub repository in owner/name form');
  }
  const api = endpoint => request(`repos/${repository}/actions/${endpoint}`);
  const rows = [];
  for (let page = 1; rows.length < 20; page++) {
    const {workflow_runs: runs} = api(`workflows/windows-ci.yml/runs?per_page=50&page=${page}`);
    for (const run of runs) {
      if (String(run.id) === currentRun || run.status !== 'completed') continue;
      const first = run.run_attempt > 1 ? api(`runs/${run.id}/attempts/1`) : run;
      if (!['success', 'failure', 'timed_out'].includes(first.conclusion)) continue;
      const passed = first.conclusion === 'success';
      if (passed) rows.push({passed});
      else {
        const {jobs} = api(`runs/${run.id}/attempts/1/jobs?per_page=100`);
        const failures = jobs.filter(job => ['failure', 'timed_out'].includes(job.conclusion));
        const primary = failures.filter(job => job.name !== 'Windows x64 scaffold');
        const areas = [...new Set((primary.length ? primary : failures).map(area))].join(', ') || 'Unknown';
        const outcome = run.conclusion === 'success' ? 'Passed on rerun (possible instability)' : 'Needs triage';
        rows.push({passed, detail: `| [#${run.run_number}](https://github.com/${repository}/actions/runs/${run.id}/attempts/1) | ${areas} | ${outcome} |`});
      }
      if (rows.length === 20) break;
    }
    if (runs.length < 50) break;
  }
  const passed = rows.filter(row => row.passed).length;
  const rate = rows.length ? `${(100 * passed / rows.length).toFixed(1)}%` : 'n/a';
  const lines = ['## Windows CI first attempts', '', `**${passed}/${rows.length} (${rate})** · Target ≥95% · Only successes, failures and timeouts count.`];
  if (passed < rows.length) lines.push('', '| Run | First failing area | Follow-up |', '| --- | --- | --- |',
    ...rows.filter(row => !row.passed).map(row => row.detail));
  return lines.join('\n') + '\n';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const deadline = Date.now() + 30_000;
  const repository = process.env.GITHUB_REPOSITORY ?? execFileSync('gh',
    ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {encoding: 'utf8', timeout: 10_000}).trim();
  const report = reliabilityReport(endpoint => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Windows CI history unavailable within the reporting budget');
    return JSON.parse(execFileSync('gh', ['api', endpoint],
      {encoding: 'utf8', timeout: remaining, maxBuffer: 8 * 1024 * 1024}));
  }, process.env.GITHUB_RUN_ID, repository);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  else process.stdout.write(report);
}
