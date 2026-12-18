import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHarness } from '../testing/helpers.js';
import { createMemoryStore } from '../src/store.js';
import { validatePacket, MAX_MEDIA_PACKET_BYTES } from '../src/relay.js';
import { decryptMedia, decryptText, deriveSharedKey, encryptMedia, generateIdentity, importPrivateKey } from '../../client/src/crypto.js';
import { MAX_MEDIA_BYTES, mediaMetadata } from '../../client/src/mediaFormat.js';

async function keys(a, b) {
  return deriveSharedKey(await importPrivateKey(a.privateJwk), b.publicJwk);
}
async function pair(h) {
  const alice = await h.person('Alice');
  const bob = await h.person('Bob');
  await alice.send(alice.hello);
  await bob.send(bob.hello);
  await alice.waitFor((p) => p.type === 'hello' && p.from === bob.id);
  return { alice, bob, ab: await keys(alice.identity, bob.identity), ba: await keys(bob.identity, alice.identity) };
}
async function packet(from, to, key, fileName, kind, bytes) {
  return { type: 'msg', kind: 'media', from: from.id, to: to.id, msgId: randomUUID(),
    ...await encryptMedia(key, mediaMetadata(fileName, bytes.length, kind), bytes) };
}

test('photo and document metadata and bytes are encrypted and authenticated', async () => {
  const [alice, bob, eve] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const ab = await keys(alice, bob);
  const ba = await keys(bob, alice);
  const wrong = await keys(eve, alice);
  const original = new Uint8Array([0, 255, 12, 42, 128, 4]);
  for (const [fileName, kind] of [['private-photo.png', 'image'], ['private-report.pdf', 'file']]) {
    const metadata = mediaMetadata(fileName, original.length, kind);
    const encrypted = await encryptMedia(ab, metadata, original);
    const output = await decryptMedia(ba, encrypted);
    assert.deepEqual(output, { ...metadata, bytes: original });
    assert.ok(!JSON.stringify(encrypted).includes(fileName));
    await assert.rejects(decryptMedia(wrong, encrypted));
    await assert.rejects(decryptText(ba, encrypted)); // kind cannot be downgraded
    const changed = Buffer.from(encrypted.ct, 'base64');
    changed[0] ^= 1;
    await assert.rejects(decryptMedia(ba, { ...encrypted, ct: changed.toString('base64') }));
    assert.notEqual((await encryptMedia(ab, metadata, original)).iv, encrypted.iv);
  }
});

test('media enforces a 2 MiB file cap and permits only supported formats', async () => {
  assert.throws(() => mediaMetadata('large.pdf', MAX_MEDIA_BYTES + 1, 'file'), /2 MB/);
  assert.throws(() => mediaMetadata('bad.svg', 1, 'image'), /format/);
  assert.throws(() => mediaMetadata('../report.pdf', 1, 'file'), /file name/);
  assert.throws(() => mediaMetadata('empty.pdf', 0, 'file'), /2 MB/);
  assert.throws(() => mediaMetadata('report.exe', 1, 'file'), /format/);
  const base = { type: 'msg', kind: 'media', from: 'a', to: 'b', msgId: 'id', iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAA' };
  assert.equal(validatePacket(base), null);
  assert.match(validatePacket({ ...base, ct: 'A'.repeat(MAX_MEDIA_PACKET_BYTES) }), /too large/);
  assert.match(validatePacket({ ...base, ct: 'bad;' }), /Invalid encrypted/);
  assert.match(validatePacket({ ...base, msgId: {} }), /message id/);
  assert.match(validatePacket({ ...base, kind: 'other' }), /Unknown message kind/);
});

test('live 2 MiB encrypted photo reaches only recipient; server sees no file metadata', async () => {
  const h = createHarness();
  await h.start();
  try {
    const { alice, bob, ab, ba } = await pair(h);
    const eve = await h.person('Eve');
    await eve.send(eve.hello);
    const bytes = new Uint8Array(MAX_MEDIA_BYTES).fill(231);
    const raw = await packet(alice, bob, ab, 'confidential-photo.png', 'image', bytes);
    const seen = [];
    h.server.io.sockets.sockets.forEach((socket) => socket.onAny((_event, data) => seen.push(data)));
    assert.deepEqual(await alice.send(raw), { ok: true });
    const delivered = await bob.waitFor((p) => p.msgId === raw.msgId);
    const decoded = await decryptMedia(ba, delivered);
    assert.equal(decoded.fileName, 'confidential-photo.png');
    assert.deepEqual(decoded.bytes, bytes);
    assert.equal(delivered.kind, 'media');
    assert.ok(seen.length > 0 && seen.every((p) => !('fileName' in p) && !JSON.stringify(p).includes('confidential-photo')));
    assert.ok(!eve.received.some((p) => p.msgId === raw.msgId));
  } finally { await h.stop(); }
});

test('offline document survives relay restart and is removed only after confirmation', async () => {
  const store = createMemoryStore();
  const first = createHarness({ store });
  await first.start();
  let second;
  try {
    const { alice, bob, ab, ba } = await pair(first);
    bob.socket.close();
    await alice.waitFor((p) => p.type === 'bye' && p.from === bob.id);
    const bytes = new TextEncoder().encode('private document content');
    const raw = await packet(alice, bob, ab, 'secret.txt', 'file', bytes);
    assert.deepEqual(await alice.send(raw), { ok: true, queued: true });
    const saved = await store.loadInbox();
    assert.equal(saved[0].packet.kind, 'media');
    assert.ok(!JSON.stringify(saved).includes('secret.txt') && !JSON.stringify(saved).includes('private document content'));
    await first.stop();
    second = createHarness({ store });
    await second.start();
    assert.equal((await second.health()).queued, 1);
    const bobAgain = await second.comeBack(bob);
    await bobAgain.send(bobAgain.hello);
    const delivered = await bobAgain.waitFor((p) => p.msgId === raw.msgId);
    assert.equal(delivered.queued, true);
    const decoded = await decryptMedia(ba, delivered);
    assert.equal(decoded.fileName, 'secret.txt');
    assert.deepEqual(decoded.bytes, bytes);
    await second.waitForQueued(0);
  } finally { if (second) await second.stop(); else await first.stop(); }
});

test('offline attachment bytes count towards inbox quota, including after restart', async () => {
  const store = createMemoryStore();
  const opts = { store, inbox: { maxBytesPerUser: 1600, maxBytesTotal: 1600 } };
  const h = createHarness(opts);
  await h.start();
  let restarted;
  try {
    const { alice, bob, ab } = await pair(h);
    bob.socket.close();
    await alice.waitFor((p) => p.type === 'bye' && p.from === bob.id);
    const bytes = new Uint8Array(800);
    const makePacket = () => packet(alice, bob, ab, 'notes.pdf', 'file', bytes);
    assert.equal((await alice.send(await makePacket())).queued, true);
    assert.match((await alice.send(await makePacket())).error, /inbox is full/i);
    await h.stop();
    restarted = createHarness(opts);
    await restarted.start();
    const sender = await restarted.comeBack(alice);
    await sender.send(sender.hello);
    assert.match((await sender.send(await makePacket())).error, /inbox is full/i);
    const receiver = await restarted.comeBack(bob);
    await receiver.send(receiver.hello);
    await restarted.waitForQueued(0);
    receiver.socket.close();
    await sender.waitFor((p) => p.type === 'bye' && p.from === bob.id);
    assert.equal((await sender.send(await makePacket())).queued, true);
  } finally { if (restarted) await restarted.stop(); else await h.stop(); }
});

test('media packets have a stricter burst limit without preventing text messages', async () => {
  const h = createHarness();
  await h.start();
  try {
    const { alice, bob, ab } = await pair(h);
    for (let i = 0; i < 6; i++) {
      assert.equal((await alice.send(await packet(alice, bob, ab, 'a.txt', 'file', new Uint8Array([1])))).ok, true);
    }
    assert.match((await alice.send(await packet(alice, bob, ab, 'a.txt', 'file', new Uint8Array([1])))).error, /too many/);
    assert.equal((await alice.send({ type: 'msg', from: alice.id, to: bob.id, msgId: 1, iv: 'aXY=', ct: 'Y3Q=' })).ok, true);
  } finally { await h.stop(); }
});
