import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (tool, args) => execFileSync(tool, args, {cwd: root, encoding: 'utf8'}).trim();
const run = (tool, args) => execFileSync(tool, args, {cwd: root, stdio: 'inherit'});

// Run the test:affected entry point against the PR's actual base. Never mark another checkout or a newer push Ready.
export function readyForReview(number, query = read, execute = run) {
  if (!/^[1-9]\d*$/.test(number)) throw new Error('Expected a pull request number');
  function candidate() {
    const pr = JSON.parse(query('gh', ['pr', 'view', number, '--json', 'state,isDraft,isCrossRepository,baseRefOid,headRefOid']));
    if (pr.state !== 'OPEN' || pr.isDraft !== true || pr.isCrossRepository !== false ||
        ![pr.baseRefOid, pr.headRefOid].every(oid => /^[a-f0-9]{40}$/.test(oid))) throw new Error('Expected an open draft in this repository');
    if (query('git', ['rev-parse', 'HEAD']) !== pr.headRefOid || query('git', ['status', '--porcelain', '--untracked-files=normal'])) {
      throw new Error('Run from a clean checkout of the published PR head');
    }
    return pr;
  }
  const before = candidate();
  execute(process.execPath, ['scripts/test-affected.mjs', '--base', before.baseRefOid]);
  const after = candidate();
  if (before.headRefOid !== after.headRefOid || before.baseRefOid !== after.baseRefOid) {
    throw new Error('The PR changed during validation. Check the new candidate before marking it Ready.');
  }
  execute('gh', ['pr', 'ready', number]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/ready-for-review.mjs <pr-number>');
  readyForReview(process.argv[2]);
}
