import { test } from 'node:test';
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { createRelayServer } from '../src/server.js';
import { createMemoryStore } from '../src/store.js';
import { createKeyBackup, decryptText, deriveSharedKey, encryptText, fingerprint, generateIdentity, importPrivateKey, proveKeyPossession, unlockKeyBackup } from '../../client/src/crypto.js';

const passphrase = 'a strong sample encryption passphrase';
// Test-only injection: production uses google-auth-library signature validation.
const verifyGoogle = async (credential) => JSON.parse(credential);
const clientId = 'test.apps.googleusercontent.com';

async function start(store = createMemoryStore()) {
  const srv = createRelayServer({ googleClientId: clientId, verifyGoogle, store });
  await srv.relay.restore();
  await new Promise((resolve) => srv.httpServer.listen(0, resolve));
  const url = 'http://localhost:' + srv.httpServer.address().port;
  const request = async (path, body, token) => {
    const response = await fetch(url + '/auth/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  };
  async function google(sub, email, extras = {}) {
    const { data: config } = await request('config');
    const credential = JSON.stringify({ sub, email, email_verified: true, name: sub, nonce: config.nonce, ...extras });
    return request('google', { credential, nonce: config.nonce });
  }
  async function unlock(data, privateJwk) {
    const proof = await proveKeyPossession(privateJwk, data.challenge);
    const result = await request('unlock', { proof }, data.ticket);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  }
  async function register(sub, email) {
    const initial = await google(sub, email);
    assert.equal(initial.status, 200);
    assert.equal(initial.data.stage, 'register');
    const identity = await generateIdentity();
    const keyBackup = await createKeyBackup(passphrase, identity.privateJwk);
    const result = await request('register', { name: sub, publicKey: identity.publicJwk, keyBackup }, initial.data.ticket);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const login = await unlock(result.data, identity.privateJwk);
    return { ...login, identity, keyBackup };
  }
  const sockets = [];
  async function socket(login) {
    const s = io(url, { transports: ['websocket'], auth: login ? { token: login.token } : {}, forceNew: true, reconnection: false });
    sockets.push(s);
    const received = [];
    s.on('packet', (packet, confirm) => { received.push(packet); if (confirm) confirm(); });
    await new Promise((resolve, reject) => { s.once('connect', resolve); s.once('connect_error', reject); });
    const send = (packet) => s.timeout(2000).emitWithAck('packet', packet);
    const hello = () => send({ type:'hello', from: login.account.id, name: login.account.name, publicKey: login.account.publicKey });
    async function waitFor(predicate) {
      const until = Date.now() + 3000;
      while (Date.now() < until) {
        const match = received.find(predicate); if (match) return match;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('Missing expected packet.');
    }
    return { s, received, send, hello, waitFor };
  }
  async function stop() { sockets.forEach((s) => s.disconnect()); await srv.close(); }
  return { store, request, google, register, unlock, socket, stop };
}

test('Google identity must be verified, managed by Google, and match one-time nonce', async () => {
  const h = await start();
  try {
    assert.equal((await h.google('a','a@gmail.com',{ email_verified: false })).status,401);
    assert.equal((await h.google('a','a@example.com')).status,401);
    assert.equal((await h.google('a','a@gmail.com',{ nonce: 'wrong' })).status,401);
    const { data: config } = await h.request('config');
    const body = { credential: JSON.stringify({ sub:'a',email:'a@gmail.com',email_verified:true,nonce:config.nonce }),nonce:config.nonce };
    assert.equal((await h.request('google',body)).status,200);
    assert.equal((await h.request('google',body)).status,401);
    assert.equal((await h.request('contact',{email:'a@gmail.com'})).status,401);
    await assert.rejects(h.socket(), /sign in/i);
  } finally { await h.stop(); }
});

test('registration stores only an encrypted backup; re-sign-in restores the same private key and fingerprint', async () => {
  const h = await start();
  try {
    const alice = await h.register('Alice','alice@gmail.com');
    const records = await h.store.loadAccounts();
    assert.equal(records.length,1);
    assert.ok(records[0].keyBackup.ct);
    assert.ok(!JSON.stringify(records).includes(alice.identity.privateJwk.d));
    assert.ok(!JSON.stringify(records).includes(passphrase));
    assert.ok(!('d' in records[0].publicKey));
    const returning = await h.google('Alice','alice@gmail.com');
    assert.equal(returning.data.stage,'unlock');
    assert.equal(returning.data.account.id,alice.account.id);
    await assert.rejects(unlockKeyBackup('incorrect passphrase',returning.data.keyBackup,returning.data.account.publicKey),/incorrect/i);
    const restored = await unlockKeyBackup(passphrase,returning.data.keyBackup,returning.data.account.publicKey);
    assert.deepEqual(restored,alice.identity.privateJwk);
    assert.equal(await fingerprint(returning.data.account.publicKey),await fingerprint(alice.identity.publicJwk));
    const proof = await proveKeyPossession(restored,returning.data.challenge);
    assert.equal((await h.request('unlock',{proof},returning.data.ticket)).status,200);
    assert.equal((await h.request('unlock',{proof},returning.data.ticket)).status,401);
    assert.equal((await h.google('DifferentGoogleSubject','alice@gmail.com')).status,409);
  } finally { await h.stop(); }
});

test('an authenticated session requires proof of private-key possession and rejects identity substitution', async () => {
  const h = await start();
  try {
    const alice = await h.register('Alice','alice@gmail.com');
    const bob = await h.register('Bob','bob@gmail.com');
    const unlocked = await h.google('Alice','alice@gmail.com');
    assert.equal((await h.request('unlock',{proof:'A'.repeat(43)},unlocked.data.ticket)).status,401);
    const socket = await h.socket(alice);
    assert.equal((await socket.send({type:'hello',from:bob.account.id,name:'Bob',publicKey:bob.account.publicKey})).ok,false);
    assert.equal((await socket.send({type:'hello',from:alice.account.id,name:'Alice',publicKey:bob.account.publicKey})).ok,false);
    assert.equal((await socket.hello()).ok,true);
    const contact = await h.request('contact',{email:'BOB@gmail.com'},alice.token);
    assert.equal(contact.status,200);
    assert.equal(contact.data.id,bob.account.id);
    assert.ok(!('keyBackup' in contact.data));
    assert.ok(!('email' in contact.data));
    assert.equal((await h.request('contact',{email:'unknown@gmail.com'},alice.token)).status,404);
    await h.request('logout',{},alice.token);
    await assert.rejects(h.socket(alice),/sign in/i);
  } finally { await h.stop(); }
});

test('offline encrypted message survives restart and another browser unlocks the registered identity', async () => {
  const store = createMemoryStore();
  // Anonymous demo entries survive storage but are not exposed to registered accounts.
  await store.saveUser({ type:'hello', from:'legacy', name:'You', publicKey:(await generateIdentity()).publicJwk });
  const h = await start(store);
  let h2;
  try {
    const alice = await h.register('Alice','alice@gmail.com');
    const bob = await h.register('Bob','bob@gmail.com');
    const socket = await h.socket(alice);
    assert.equal((await socket.hello()).ok,true);
    assert.ok(!socket.received.some((p) => p.from === 'legacy'));
    const key = await deriveSharedKey(await importPrivateKey(alice.identity.privateJwk),bob.account.publicKey);
    const payload = await encryptText(key,'for Bob after restart');
    assert.deepEqual(await socket.send({type:'msg',from:alice.account.id,to:bob.account.id,msgId:123,...payload}),{ok:true,queued:true});
    await h.stop();
    h2 = await start(store);
    const google = await h2.google('Bob','bob@gmail.com');
    const restored = await unlockKeyBackup(passphrase,google.data.keyBackup,google.data.account.publicKey);
    const loggedIn = await h2.unlock(google.data,restored);
    const receiver = await h2.socket(loggedIn);
    assert.equal((await receiver.hello()).ok,true);
    const delivered = await receiver.waitFor((p)=>p.type==='msg');
    const rkey = await deriveSharedKey(await importPrivateKey(restored),alice.account.publicKey);
    assert.equal(await decryptText(rkey,delivered),'for Bob after restart');
    assert.equal(delivered.queued,true);
    assert.ok((await store.loadUsers()).some((p)=>p.from==='legacy'));
  } finally { if(h2) await h2.stop(); else await h.stop(); }
});
