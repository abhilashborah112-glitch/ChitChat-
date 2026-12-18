// Storage for the relay: known users (public keys) and queued ciphertext.
//
// A "store" is any object with these async methods:
//
//   loadUsers()                  -> [ hello packet, ... ]
//   saveUser(hello)              -> remember (or update) one user
//   loadInbox()                  -> [ { id, userId, packet, storedAt }, ... ] oldest first
//   addInboxItem(item)           -> persist one queued packet
//   removeInboxItem(id)          -> delete it (delivered, or expired)
//   close()                      -> release connections
//
// The relay keeps working copies in memory and writes every change through to
// the store, so a restart can load everything back (see relay.restore()).
// Only public keys and ciphertext ever reach a store, never private keys or text.

/** Keeps everything in a plain object. Used by tests, and as the contract for other stores. */
export function createMemoryStore() {
  const users = new Map();
  const inbox = new Map(); // id -> item
  const accounts = new Map();
  return {
    name: 'memory',
    async loadAccounts() { return [...accounts.values()].map((a) => structuredClone(a)); },
    async findAccountByGoogleSub(sub) {
      const account = [...accounts.values()].find((a) => a.googleSub === sub);
      return account ? structuredClone(account) : null;
    },
    async findAccountByEmail(email) {
      const account = [...accounts.values()].find((a) => a.email === email);
      return account ? structuredClone(account) : null;
    },
    async createAccount(account) {
      if ([...accounts.values()].some((a) => a.googleSub === account.googleSub || a.email === account.email || a.id === account.id)) {
        throw Object.assign(new Error('Duplicate account'), { code: 11000 });
      }
      accounts.set(account.id, structuredClone(account));
    },
    async updateAccountName(id, name) {
      const account = accounts.get(id);
      if (account) account.name = name;
    },
    async loadUsers() {
      return [...users.values()].map((hello) => structuredClone(hello));
    },
    async saveUser(hello) {
      users.set(hello.from, structuredClone(hello));
    },
    async loadInbox() {
      return [...inbox.values()].sort((a, b) => a.storedAt - b.storedAt).map((item) => structuredClone(item));
    },
    async addInboxItem(item) {
      inbox.set(item.id, structuredClone(item));
    },
    async removeInboxItem(id) {
      inbox.delete(id);
    },
    async close() {},
  };
}
