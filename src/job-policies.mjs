export const minuteMs = 60_000;
export const dayMs = 24 * 60 * minuteMs;

export const stagingJobs = {
  contestly: {
    repository: 'doddak-147/contest-project',
    workflow: 'batchwatch-staging.yml',
    title: 'Contestly 테스트 수집',
    interval: 60 * minuteMs,
    offset: 12 * minuteMs,
    grace: 20 * minuteMs,
  },
  backup: {
    repository: 'doddak-147/batchwatch',
    workflow: 'backup-restore.yml',
    title: 'SQLite 백업 복원',
    interval: dayMs,
    offset: 23 * minuteMs,
    grace: 30 * minuteMs,
  },
  'contestly-production': {
    repository: 'doddak-147/contest-project',
    workflow: 'update-contests.yml',
    title: 'Contestly 운영 수집',
    interval: dayMs,
    offset: 0,
    grace: 60 * minuteMs,
  },
  'contestly-server': {
    title: 'Contestly 운영 DB 수집',
    interval: dayMs,
    offset: 0,
    grace: 45 * minuteMs,
    systemd: true,
  },
};

export const stagingEventJobs = {
  '/api/staging/events': 'contestly',
  '/api/staging/backup/events': 'backup',
  '/api/staging/contestly-production/events': 'contestly-production',
};

export function stagingRunUrl(job, runId, attempt) {
  if (stagingJobs[job].systemd) {
    return 'https://batchwatch-doyoon.dle7908.chatgpt.site/api/operations/collection-runs/' + runId;
  }
  return 'https://github.com/' + stagingJobs[job].repository + '/actions/runs/' + runId + '/attempts/' + attempt;
}

export function isContestlyProduction(job) {
  return job === 'contestly-production' || job === 'contestly-server';
}
