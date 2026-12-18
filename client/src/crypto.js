import { MAX_MEDIA_HEADER_BYTES, mediaMetadata } from './mediaFormat.js';

// End-to-end encryption helpers built on the browser's Web Crypto API.
//
//   Key agreement : ECDH on curve P-256   (each user has a key pair)
//   Message cipher: AES-GCM, 256-bit key  (derived from the ECDH shared secret)
//
// The private key never leaves the browser tab. Only public keys and
// ciphertext are ever sent anywhere.

const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  // Work in chunks so even a 2 MB attachment avoids a huge argument list.
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** Creates a fresh ECDH key pair and returns both halves as JWK objects. */
export async function generateIdentity() {
  const pair = await crypto.subtle.generateKey(ECDH, true, ['deriveKey']);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  delete publicJwk.key_ops;
  return { privateJwk, publicJwk };
}

/** Turns a stored private JWK back into a usable (non-extractable) CryptoKey. */
export function importPrivateKey(privateJwk) {
  return crypto.subtle.importKey('jwk', privateJwk, ECDH, false, ['deriveKey']);
}

/**
 * Combines our private key with the other person's public key. Both sides
 * arrive at the same AES key without that key ever being transmitted.
 */
export async function deriveSharedKey(privateKey, peerPublicJwk) {
  const peerKey = await crypto.subtle.importKey('jwk', peerPublicJwk, ECDH, false, []);
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypts text. A new random IV is used for every message. */
export async function encryptText(key, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text));
  return { iv: toBase64(iv), ct: toBase64(cipher) };
}

/** Decrypts a payload made by encryptText. Throws if the key is wrong or data was altered. */
export async function decryptText(key, { iv, ct }) {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, key, fromBase64(ct));
  return decoder.decode(plain);
}

/**
 * Short, human-comparable fingerprint of a public key (like a "safety number").
 * Both users should see the same fingerprint for each key; if they match, nobody
 * swapped the keys in transit.
 */
export async function fingerprint(publicJwk) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`${publicJwk.x}.${publicJwk.y}`));
  const hex = Array.from(new Uint8Array(digest).slice(0, 10), (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.match(/.{1,4}/g).join(' ').toUpperCase();
}


// Media has its own authenticated format: a 4-byte header length, a JSON
// metadata header, then the original file bytes. The entire envelope is
// encrypted with the existing ECDH-derived AES key and a fresh 96-bit IV.
// Domain separation prevents changing a media packet into a text packet.
const MEDIA_AAD = encoder.encode('ChitChat media v1');

export async function encryptMedia(key, metadata, fileBytes) {
  const bytes = new Uint8Array(fileBytes);
  const clean = mediaMetadata(metadata.fileName, bytes.byteLength, metadata.kind);
  const header = encoder.encode(JSON.stringify(clean));
  if (header.byteLength > MAX_MEDIA_HEADER_BYTES) throw new Error('File metadata is too large.');
  const envelope = new Uint8Array(4 + header.byteLength + bytes.byteLength);
  new DataView(envelope.buffer).setUint32(0, header.byteLength);
  envelope.set(header, 4);
  envelope.set(bytes, 4 + header.byteLength);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: MEDIA_AAD }, key, envelope);
  return { iv: toBase64(iv), ct: toBase64(cipher) };
}

export async function decryptMedia(key, { iv, ct }) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(iv), additionalData: MEDIA_AAD },
    key, fromBase64(ct),
  );
  if (plain.byteLength < 5) throw new Error('Invalid attachment.');
  const length = new DataView(plain).getUint32(0);
  if (length < 1 || length > MAX_MEDIA_HEADER_BYTES || 4 + length >= plain.byteLength) {
    throw new Error('Invalid attachment metadata.');
  }
  const header = JSON.parse(decoder.decode(new Uint8Array(plain, 4, length)));
  const bytes = new Uint8Array(plain, 4 + length);
  const metadata = mediaMetadata(header.fileName, bytes.byteLength, header.kind);
  if (header.size !== metadata.size || header.mimeType !== metadata.mimeType) {
    throw new Error('Invalid attachment metadata.');
  }
  return { ...metadata, bytes };
}

// Account key backup: the Google token authenticates the user, not the key.
// A separate passphrase derives a local AES wrapping key. Neither passphrase,
// wrapping key nor plaintext private JWK is ever sent to the server.
const BACKUP_ITERATIONS = 600000;
async function deriveBackupKey(passphrase, salt) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: BACKUP_ITERATIONS },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function createKeyBackup(passphrase, privateJwk) {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 128) {
    throw new Error('Choose a passphrase between 12 and 128 characters.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveBackupKey(passphrase, salt);
  const encrypted = await encryptText(key, JSON.stringify(privateJwk));
  return { version: 1, iterations: BACKUP_ITERATIONS, salt: toBase64(salt), ...encrypted };
}

export async function unlockKeyBackup(passphrase, backup, publicKey) {
  if (backup?.version !== 1 || backup.iterations !== BACKUP_ITERATIONS || fromBase64(backup.salt).length !== 16) {
    throw new Error('Unsupported encryption backup.');
  }
  try {
    const key = await deriveBackupKey(passphrase, fromBase64(backup.salt));
    const privateJwk = JSON.parse(await decryptText(key, backup));
    if (!privateJwk.d || privateJwk.x !== publicKey.x || privateJwk.y !== publicKey.y ||
        privateJwk.kty !== 'EC' || privateJwk.crv !== 'P-256') throw new Error('Key mismatch.');
    await importPrivateKey(privateJwk);
    return privateJwk;
  } catch {
    throw new Error('Incorrect encryption passphrase or damaged key backup.');
  }
}

export async function proveKeyPossession(privateJwk, challenge) {
  const key = await deriveSharedKey(await importPrivateKey(privateJwk), challenge.publicKey);
  return decryptText(key, challenge);
}
