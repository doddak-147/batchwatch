import { createActionClient } from './github-site.mjs';

const { origin, post } = await createActionClient();
const recorded = await post('/api/monitor/tick');
const readback = await fetch(new URL('/api/operations', origin), {
  redirect: 'error', signal: AbortSignal.timeout(15_000),
});
if (!readback.ok) throw new Error('Monitoring heartbeat could not be read back (HTTP ' + readback.status + ').');
const visible = await readback.json();
if (visible.source !== 'github-actions' || !recorded.checked_at || visible.checked_at < recorded.checked_at) {
  throw new Error('The new monitoring heartbeat was not visible after the write.');
}
const check = visible.checks?.[process.env.GITHUB_EVENT_NAME];
if (!check || check.run_id !== process.env.GITHUB_RUN_ID) {
  throw new Error('The matching workflow trigger and run ID were not recorded.');
}
console.log(JSON.stringify({ trigger: process.env.GITHUB_EVENT_NAME, run_id: check.run_id, ...visible }));
