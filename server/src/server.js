import { createServer } from 'node:http';
import express from 'express';
import { Server } from 'socket.io';
import { attachRelay, MAX_MEDIA_PACKET_BYTES } from './relay.js';
import { createAuth } from './auth.js';
import { createMemoryStore } from './store.js';

/**
 * Builds (but does not start) the HTTP + Socket.IO server.
 * `origins` are the website addresses allowed to connect, e.g. the Vite dev server.
 * `inbox` overrides the offline-inbox limits (see DEFAULT_INBOX_OPTIONS in relay.js).
 * `store` is optional storage (see store.js). With one, call `await relay.restore()`
 * before `httpServer.listen(...)` to load saved users and queued messages.
 */
export function createRelayServer({ origins = ['http://localhost:5173'], inbox, store, googleClientId, verifyGoogle, sessionMs } = {}) {
  const app = express();
  const httpServer = createServer(app);
  // Google auth uses the same store, including in-memory mode for local demo tests.
  const backingStore = googleClientId ? (store ?? createMemoryStore()) : store;
  const auth = googleClientId ? createAuth({ clientId: googleClientId, store: backingStore, verifyGoogle, sessionMs }) : null;
  app.use('/auth', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && !origins.includes(origin)) return res.status(403).json({ error: 'Origin not allowed.' });
    if (origin) res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  }, express.json({ limit: '24kb' }));
  const io = new Server(httpServer, {
    cors: { origin: origins },
    maxHttpBufferSize: MAX_MEDIA_PACKET_BYTES + 4096, // media ciphertext + Socket.IO framing
  });
  if (auth) {
    io.use((socket, next) => {
      const raw = socket.handshake.auth?.token;
      const session = auth.session(raw);
      if (!session) return next(new Error('Sign in and unlock your encryption key first.'));
      socket.data.account = session.account;
      socket.data.sessionToken = raw;
      const expiry = setTimeout(() => socket.disconnect(true), Math.max(0, session.expiresAt - Date.now()));
      expiry.unref?.();
      socket.on('disconnect', () => clearTimeout(expiry));
      return next();
    });
  }
  const relay = attachRelay(io, { inbox, store: backingStore, auth });
  if (auth) auth.mount(app, {
    onRegister: relay.registerAccount,
    getPeer: relay.getPeer,
    disconnectSession: (raw) => {
      for (const socket of io.sockets.sockets.values()) if (socket.data.sessionToken === raw) socket.disconnect(true);
    },
  });
  else app.get('/auth/config', (_req, res) => res.json({ enabled: false }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true, online: relay.onlineCount(), queued: relay.queuedCount() });
  });

  /** Stops the sweeper and closes every connection and the HTTP server. */
  const close = () =>
    new Promise((resolve) => {
      relay.close();
      io.close(() => resolve());
    });

  return { app, httpServer, io, relay, close };
}
