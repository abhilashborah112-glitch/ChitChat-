import { getServerUrl } from './useSecureChannel';

export async function authRequest(path, { body, token, method = body === undefined ? 'GET' : 'POST' } = {}) {
  const response = await fetch(getServerUrl() + '/auth/' + path, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
  });
  let data;
  try { data = await response.json(); } catch { throw new Error('The ChitChat server is unavailable or needs updating.'); }
  if (!response.ok) throw new Error(data.error || 'Authentication request failed.');
  return data;
}
