import { createRemoteJWKSet, jwtVerify } from 'jose';
import { UserError } from './monitor.mjs';

const issuer = 'https://token.actions.githubusercontent.com';
const githubKeys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'), { timeoutDuration: 5000 });
export const defaultRepository = 'doddak-147/batchwatch';

export async function verifyScheduler(authorization, { audience, repository, workflow = 'scheduled-monitor.yml', events = ['schedule', 'workflow_dispatch'], keys = githubKeys }) {
  const token = authorization?.match(/^Bearer ([A-Za-z0-9_.-]{1,12000})$/)?.[1];
  if (!token) throw new UserError(401, '예약 감시 인증이 필요합니다.');
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'nbf'], maxTokenAge: '10 minutes',
      clockTolerance: 10,
    });
    if (
      payload.repository === repository &&
      payload.ref === 'refs/heads/main' &&
      payload.workflow_ref === repository + '/.github/workflows/' + workflow + '@refs/heads/main' &&
      events.includes(payload.event_name)
    ) return payload;
  } catch {
    throw new UserError(403, '예약 감시 인증을 확인할 수 없습니다.');
  }
  throw new UserError(403, '이 워크플로에는 예약 감시 권한이 없습니다.');
}
