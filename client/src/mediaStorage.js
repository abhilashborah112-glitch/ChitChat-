// Keep attachment blobs in IndexedDB, not localStorage (which fills up
// with a handful of photos). Only metadata is in the chat history.
const DB_NAME = 'chitchat_media_v1';
const STORE = 'attachments';
let dbPromise;

function openDatabase() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      dbPromise = undefined;
      throw error;
    });
  }
  return dbPromise;
}

async function runTransaction(mode, action) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error || request.error);
    transaction.onabort = () => reject(transaction.error || new Error('Attachment storage interrupted.'));
  });
}

export function attachmentKey(ownerId, peerId, sender, msgId) {
  return JSON.stringify([ownerId, peerId, sender, msgId]);
}

export function saveAttachment(id, blob) {
  return runTransaction('readwrite', (store) => store.put(blob, id));
}

export function readAttachment(id) {
  return runTransaction('readonly', (store) => store.get(id));
}

export function removeAttachment(id) {
  return runTransaction('readwrite', (store) => store.delete(id));
}
