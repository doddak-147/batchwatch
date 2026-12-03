export async function createActionClient(environment = process.env) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, BATCHWATCH_URL } = environment;
  if (!ACTIONS_ID_TOKEN_REQUEST_URL || !ACTIONS_ID_TOKEN_REQUEST_TOKEN || !BATCHWATCH_URL) {
    throw new Error('Set the site URL and grant GitHub Actions id-token: write.');
  }
  const origin = new URL(BATCHWATCH_URL);
  if (origin.protocol !== 'https:') throw new Error('The monitor requires an HTTPS site URL.');
  const tokenUrl = new URL(ACTIONS_ID_TOKEN_REQUEST_URL);
  tokenUrl.searchParams.set('audience', origin.origin);
  const http = { redirect: 'error', signal: AbortSignal.timeout(15_000) };
  const response = await fetch(tokenUrl, {
    ...http, headers: { Authorization: 'Bearer ' + ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  if (!response.ok) throw new Error('OIDC token request failed (HTTP ' + response.status + ').');
  const { value } = await response.json();
  if (!value) throw new Error('OIDC token response did not contain a token.');

  return {
    origin,
    async post(path, body) {
      const options = {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
        headers: { Authorization: 'Bearer ' + value },
      };
      if (body !== undefined) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      const result = await fetch(new URL(path, origin), options);
      if (!result.ok) throw new Error(path + ' rejected the request (HTTP ' + result.status + ').');
      return result.json();
    },
  };
}
