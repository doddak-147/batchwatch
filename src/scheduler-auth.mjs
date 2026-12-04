import { createRemoteJWKSet, jwtVerify } from 'jose';
import { UserError } from './monitor.mjs';

const issuer = 'https://token.actions.githubusercontent.com';
const githubKeys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'), { timeoutDuration: 5000 });
export const defaultRepository = 'doddak-147/batchwatch';

export async function verifyServiceToken(authorization, expectedHash) {
  if (!/^[a-f0-9]{64}$/.test(expectedHash ?? '')) throw new UserError(503, '운영 연동 인증을 설정해 주세요.');
  const token = authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) throw new UserError(401, '운영 연동 인증이 필요합니다.');
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  let mismatch = 0;
  for (let index = 0; index < actual.length; index++) {
    mismatch |= actual[index] ^ Number.parseInt(expectedHash.slice(index * 2, index * 2 + 2), 16);
  }
  if (mismatch) throw new UserError(403, '운영 연동 인증을 확인할 수 없습니다.');
}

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
