import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {describe, expect, it} from 'vitest';

describe('Ready for review', () => {
  const draft = {state: 'OPEN', isDraft: true, isCrossRepository: false, headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40)};
  const ready = async () => (await import(pathToFileURL(path.resolve('scripts/ready-for-review.mjs')).href) as {
    readyForReview(number: string, query: (tool: string, args: string[]) => string, execute: (tool: string, args: string[]) => void): void;
  }).readyForReview;
  it('runs the affected checks against the actual target before publishing a clean draft', async () => {
    const commands: string[][] = [];
    (await ready())('42', (tool, args) => tool === 'gh' ? JSON.stringify(draft) : args[0] === 'status' ? '' : draft.headRefOid,
      (tool, args) => commands.push([tool, ...args]));
    expect(commands).toEqual([[process.execPath, 'scripts/test-affected.mjs', '--base', draft.baseRefOid], ['gh', 'pr', 'ready', '42']]);
  });
  it.each(['failed checks', 'new push', 'dirty tree', 'new base', 'fork', 'wrong checkout'])('leaves the PR untouched on %s', async reason => {
    const publish = await ready();
    let checked = false, published = false;
    const query = (tool: string, args: string[]) => {
      const current = {...draft, isCrossRepository: reason === 'fork'};
      if (checked && reason === 'new push') current.headRefOid = 'c'.repeat(40);
      if (checked && reason === 'new base') current.baseRefOid = 'd'.repeat(40);
      if (tool === 'gh') return JSON.stringify(current);
      if (args[0] === 'status') return checked && reason === 'dirty tree' ? ' M file' : '';
      return reason === 'wrong checkout' ? 'e'.repeat(40) : current.headRefOid;
    };
    expect(() => publish('42', query, tool => {
      if (tool === 'gh') published = true;
      checked = true;
      if (reason === 'failed checks') throw new Error('test failed');
    })).toThrow();
    expect(published).toBe(false);
  });
});

describe('Windows CI first attempts', () => {
  const repository = 'fork-owner/ci.test';
  const actions = `repos/${repository}/actions`;
  const report = async () => (await import(pathToFileURL(path.resolve('scripts/ci/windows-reliability.mjs')).href) as {
    reliabilityReport(api: (endpoint: string) => unknown, currentRun: string, repository: string): string;
  }).reliabilityReport;
  const run = (id: number, conclusion: string, attempt = 1) => ({id, run_number: id, status: 'completed', conclusion, run_attempt: attempt});
  it('counts failures hidden by reruns, excludes draft and cancelled attempts and ignores derivative scaffold failures', async () => {
    const summarize = await report();
    const text = summarize(endpoint => {
      if (endpoint.startsWith(`${actions}/workflows/`)) return {workflow_runs: [
        run(26, 'success'), run(25, 'skipped'), run(24, 'cancelled'), run(23, 'success', 2),
        ...Array.from({length: 19}, (_, index) => run(22 - index, 'success')), run(3, 'failure')
      ]};
      if (endpoint === `${actions}/runs/23/attempts/1`) return run(23, 'failure');
      if (endpoint === `${actions}/runs/23/attempts/1/jobs?per_page=100`) return {jobs: [
        {name: 'Windows x64 scaffold', conclusion: 'failure'},
        {name: 'Windows x64 native AddressSanitizer', conclusion: 'failure'}
      ]};
      throw new Error(endpoint);
    }, '26', repository);
    expect(text).toContain('19/20 (95.0%)');
    expect(text).toContain('Native ASan | Passed on rerun (possible instability)');
    expect(text).not.toContain('Other');
  });
  it('skips non-test outcomes even on reruns and links timeouts to the active repository', async () => {
    const summarize = await report();
    const text = summarize(endpoint => {
      if (endpoint.startsWith(`${actions}/workflows/`)) return {workflow_runs: [
        run(6, 'action_required'), run(5, 'neutral'), run(4, 'startup_failure'),
        run(3, 'success', 2), run(2, 'timed_out'), run(1, 'success')
      ]};
      if (endpoint === `${actions}/runs/3/attempts/1`) return run(3, 'action_required');
      if (endpoint === `${actions}/runs/2/attempts/1/jobs?per_page=100`) return {jobs: [
        {name: 'Windows x64 tests', conclusion: 'timed_out'}
      ]};
      throw new Error(endpoint);
    }, '7', repository);
    expect(text).toContain('1/2 (50.0%)');
    expect(text).toContain(`[#2](https://github.com/${repository}/actions/runs/2/attempts/1) | Typecheck or tests | Needs triage`);
  });
  it.each(['owner/..', 'missing-repo', 'owner/repo?query', 'owner/repo#fragment'])('rejects invalid repository %s before querying', async name => {
    const summarize = await report();
    expect(() => summarize(() => { throw new Error('unexpected request'); }, '7', name)).toThrow('owner/name');
  });
  it('paginates past skipped runs and distinguishes setup from code checks without leaking job data', async () => {
    const summarize = await report();
    const text = summarize(endpoint => {
      if (endpoint.startsWith(`${actions}/workflows/`)) return {workflow_runs: endpoint.endsWith('page=1') ?
        Array.from({length: 50}, (_, index) => run(index + 3, 'skipped')) : [run(2, 'failure'), run(1, 'failure')]};
      return {jobs: [{name: 'untrusted', conclusion: 'failure', steps: [{conclusion: 'failure',
        name: endpoint.startsWith(`${actions}/runs/2/`) ? 'Run actions/setup-node@abc' : 'Lint TypeScript and JavaScript'}]}]};
    }, '53', repository);
    expect(text).toContain('0/2 (0.0%)');
    expect(text).toContain('Setup or artifact transfer');
    expect(text).toContain('Static checks');
    expect(text).not.toContain('untrusted');
  });
});
