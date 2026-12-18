// Google authenticates the account; a separate browser-only passphrase protects
// its ECDH private key. The relay receives proof of key possession, never the key.
import { randomBytes, randomUUID, createHash, timingSafeEqual, webcrypto } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';

const subtle = webcrypto.subtle;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const token = () => randomBytes(32).toString('base64url');
const digest = (text) => createHash('sha256').update(text).digest('hex');
const emailOf = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const cleanName = (name) => typeof name === 'string' && name.trim().length <= 40 && name.trim().length > 0 && name.trim().toLowerCase() !== 'you' ? name.trim() : null;
const b64 = (value, length) => typeof value === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(value) &&
  Buffer.from(value, 'base64').length === length && Buffer.from(value, 'base64').toString('base64') === value;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const publicOnly = (key) => key && key.kty === 'EC' && key.crv === 'P-256' && key.d === undefined &&
  /^[A-Za-z0-9_-]{43}$/.test(key.x || '') && /^[A-Za-z0-9_-]{43}$/.test(key.y || '')
  ? { kty: 'EC', crv: 'P-256', x: key.x, y: key.y } : null;
const safeAccount = (a) => ({ id: a.id, name: a.name, email: a.email, publicKey: a.publicKey });
const backupOnly = (b) => b && b.version === 1 && b.iterations === 600000 && b64(b.salt, 16) &&
  b64(b.iv, 12) && typeof b.ct === 'string' && b.ct.length >= 32 && b.ct.length <= 4096 &&
  Buffer.from(b.ct, 'base64').toString('base64') === b.ct
  ? { version: 1, iterations: 600000, salt: b.salt, iv: b.iv, ct: b.ct } : null;

export function createAuth({ clientId, store, verifyGoogle, sessionMs = 12 * 60 * 60 * 1000 }) {
  const google = new OAuth2Client(clientId);
  const verify = verifyGoogle || (async (credential) => (await google.verifyIdToken({ idToken: credential, audience: clientId })).getPayload());
  const nonces = new Map();
  const tickets = new Map();
  const sessions = new Map();
  const rates = new Map();
  const TTL = 5 * 60 * 1000;
  const purge = (map) => {
    const now = Date.now();
    for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
  };
  function stash(map, value, ttl) {
    purge(map);
    if (map.size >= 5000) throw new Error('Too many authentication requests.');
    const raw = token();
    map.set(digest(raw), { ...value, expiresAt: Date.now() + ttl });
    return raw;
  }
  function read(map, raw, consume = false) {
    if (typeof raw !== 'string' || raw.length !== 43) return null;
    const hash = digest(raw);
    const record = map.get(hash);
    if (!record || record.expiresAt <= Date.now()) { map.delete(hash); return null; }
    if (consume) map.delete(hash);
    return record;
  }
  const session = (raw) => read(sessions, raw);
  const bearer = (req) => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') || '')?.[1];
  function limit(req, res, next) {
    purge(rates);
    const key = req.ip;
    const item = rates.get(key) || { count: 0, expiresAt: Date.now() + 60_000 };
    if (++item.count > 45 || rates.size >= 5000 && !rates.has(key)) return res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
    rates.set(key, item);
    return next();
  }
  function fail(res, status, error) { return res.status(status).json({ error }); }
  const route = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (error) {
      console.error('Authentication request failed:', error?.code || error?.name || 'error');
      if (!res.headersSent) fail(res, 500, 'Authentication could not be completed. Please try again.');
    }
  };
  async function challenge(account) {
    const ephemeral = await subtle.generateKey(ECDH, true, ['deriveKey']);
    const peer = await subtle.importKey('jwk', account.publicKey, ECDH, false, []);
    const key = await subtle.deriveKey({ name: 'ECDH', public: peer }, ephemeral.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const proof = token();
    const iv = randomBytes(12);
    const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.from(proof));
    const ticket = stash(tickets, { account, proofHash: digest(proof), stage: 'unlock' }, TTL);
    const publicKey = await subtle.exportKey('jwk', ephemeral.publicKey);
    delete publicKey.key_ops;
    return { stage: 'unlock', ticket, account: safeAccount(account), keyBackup: account.keyBackup,
      challenge: { publicKey, iv: iv.toString('base64'), ct: Buffer.from(ciphertext).toString('base64') } };
  }

  function mount(app, { onRegister, getPeer, disconnectSession }) {
    app.use('/auth', limit, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    app.get('/auth/config', route(async (_req, res) => {
      const nonce = stash(nonces, {}, TTL);
      res.json({ enabled: true, clientId, nonce });
    }));
    app.post('/auth/google', route(async (req, res) => {
      const { credential, nonce } = req.body || {};
      if (typeof credential !== 'string' || credential.length > 12000 || !read(nonces, nonce, true)) {
        return fail(res, 401, 'Sign-in challenge expired. Retry Google sign-in.');
      }
      let claims;
      try { claims = await verify(credential); } catch { return fail(res, 401, 'Google sign-in could not be verified.'); }
      const email = emailOf(claims?.email);
      // Gmail and verified Workspace domains are Google-managed email identities.
      if (!claims || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255 ||
          claims.nonce !== nonce || claims.email_verified !== true || !validEmail(email) ||
          !(email.endsWith('@gmail.com') || typeof claims.hd === 'string' && claims.hd.length > 0)) {
        return fail(res, 401, 'Use a verified Gmail or Google Workspace account.');
      }
      const existing = await store.findAccountByGoogleSub(claims.sub);
      if (existing) {
        // Google sub, not a potentially changing email address, identifies the account.
        return res.json(await challenge(existing));
      }
      const duplicate = await store.findAccountByEmail(email);
      if (duplicate) return fail(res, 409, 'This email is associated with a different account.');
      const name = cleanName(claims.name) || 'ChitChat user';
      const ticket = stash(tickets, { stage: 'register', googleSub: claims.sub, email, name }, TTL);
      return res.json({ stage: 'register', ticket, account: { email, name } });
    }));
    app.post('/auth/register', route(async (req, res) => {
      const pending = read(tickets, bearer(req));
      if (pending?.stage !== 'register') return fail(res, 401, 'Registration expired. Sign in again.');
      const name = cleanName(req.body?.name);
      const publicKey = publicOnly(req.body?.publicKey);
      const keyBackup = backupOnly(req.body?.keyBackup);
      if (!name || !publicKey || !keyBackup) return fail(res, 400, 'Invalid name, public key or encrypted backup.');
      try { await subtle.importKey('jwk', publicKey, ECDH, false, []); }
      catch { return fail(res, 400, 'Invalid public key.'); }
      const account = { id: randomUUID(), googleSub: pending.googleSub, email: pending.email,
        name, publicKey, keyBackup, createdAt: new Date() };
      try { await store.createAccount(account); } catch (error) {
        if (error?.code === 11000) return fail(res, 409, 'Account already registered. Sign in again.');
        throw error;
      }
      read(tickets, bearer(req), true);
      // Account record is the source of truth; users remains the public-key directory.
      await onRegister(account);
      return res.json(await challenge(account));
    }));
    app.post('/auth/unlock', route(async (req, res) => {
      const pending = read(tickets, bearer(req), true);
      if (pending?.stage !== 'unlock' || typeof req.body?.proof !== 'string' || req.body.proof.length !== 43 ||
          !same(digest(req.body.proof), pending.proofHash)) return fail(res, 401, 'Key verification failed. Sign in again.');
      const raw = stash(sessions, { account: pending.account }, sessionMs);
      return res.json({ token: raw, account: safeAccount(pending.account) });
    }));
    app.post('/auth/contact', route(async (req, res) => {
      const current = session(bearer(req));
      if (!current) return fail(res, 401, 'Sign in again.');
      const email = emailOf(req.body?.email);
      if (!validEmail(email)) return fail(res, 400, 'Enter a valid email address.');
      const account = await store.findAccountByEmail(email);
      if (!account || account.id === current.account.id) return fail(res, 404, 'No other registered contact found.');
      const peer = getPeer(account.id);
      return res.json({ id: account.id, name: peer?.name || account.name, publicKey: account.publicKey, online: !!peer?.online });
    }));
    app.post('/auth/logout', route(async (req, res) => {
      const raw = bearer(req);
      if (read(sessions, raw, true)) disconnectSession(raw);
      res.json({ ok: true });
    }));
  }
  return { mount, session, listAccounts: () => store.loadAccounts(), updateName: (id, name) => store.updateAccountName(id, name) };
}
