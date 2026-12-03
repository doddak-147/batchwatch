import { execFileSync } from 'node:child_process';
import { createActionClient } from './github-site.mjs';

const { post } = await createActionClient();
const path = '/api/staging/backup/events';
const scenario = process.env.BATCHWATCH_SCENARIO ?? 'healthy';
if (!['healthy', 'error'].includes(scenario)) throw new Error('Unsupported backup scenario.');

await post(path, { phase: 'start', scenario });
let evidence;
try {
  const result = execFileSync('python', ['scripts/backup_restore.py', '--scenario', scenario], {
    encoding: 'utf8', timeout: 30_000,
  });
  evidence = JSON.parse(result);
} catch (error) {
  await post(path, { phase: 'error' });
  throw error;
}
const recorded = await post(path, evidence);
console.log(JSON.stringify({
  url: recorded.source_url, state: recorded.status, failure: recorded.failure_kind, evidence: recorded.evidence,
}));
