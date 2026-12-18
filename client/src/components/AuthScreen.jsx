import { useEffect, useRef, useState } from 'react';
import { Lock, ShieldCheck, Eye, EyeOff, MessageCircle } from 'lucide-react';
import { authRequest } from '../authClient';
import { createKeyBackup, generateIdentity, proveKeyPossession, unlockKeyBackup } from '../crypto';

let googleScript;
function loadGoogle() {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  if (!googleScript) googleScript = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = () => window.google?.accounts?.id ? resolve(window.google.accounts.id) : reject(new Error('Google sign-in could not load.'));
    script.onerror = () => { script.remove(); reject(new Error('Could not load Google Sign-In. Check your internet connection.')); };
    document.head.appendChild(script);
  }).catch((error) => { googleScript = undefined; throw error; });
  return googleScript;
}

export default function AuthScreen({ config, onLogin, onRestart }) {
  const [pending, setPending] = useState(null);
  const [name, setName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const googleButton = useRef(null);
  const registering = pending?.stage === 'register';

  useEffect(() => {
    if (pending) return;
    let alive = true;
    const element = googleButton.current;
    loadGoogle().then((google) => {
      if (!alive || !element) return;
      google.initialize({
        client_id: config.clientId,
        nonce: config.nonce,
        auto_select: false,
        callback: async ({ credential }) => {
          if (!alive) return;
          setBusy(true); setError('');
          try {
            const result = await authRequest('google', { body: { credential, nonce: config.nonce } });
            if (alive) { setPending(result); setName(result.account.name); }
          } catch (err) { if (alive) setError(err.message || 'Google sign-in failed.'); }
          finally { if (alive) setBusy(false); }
        },
      });
      element.replaceChildren();
      google.renderButton(element, { theme: 'outline', size: 'large', text: 'continue_with', shape: 'pill', width: 280 });
    }).catch((err) => { if (alive) setError(err.message); });
    return () => { alive = false; };
  }, [config, pending]);

  async function finish(unlocking, privateJwk) {
    const proof = await proveKeyPossession(privateJwk, unlocking.challenge);
    const result = await authRequest('unlock', { token: unlocking.ticket, body: { proof } });
    onLogin({ token: result.token, account: result.account,
      identity: { id: result.account.id, privateJwk, publicJwk: result.account.publicKey } });
  }

  async function submit(event) {
    event.preventDefault();
    if (busy || !pending) return;
    setError('');
    if (registering && (!name.trim() || name.trim().toLowerCase() === 'you')) return setError('Enter your display name.');
    if (registering && (passphrase.length < 12 || passphrase.length > 128)) return setError('Use 12 to 128 characters for your encryption passphrase.');
    if (registering && passphrase !== confirm) return setError('Passphrases do not match.');
    if (registering && !accepted) return setError('Please acknowledge the key recovery limitation.');
    setBusy(true);
    try {
      if (registering) {
        const identity = await generateIdentity();
        const keyBackup = await createKeyBackup(passphrase, identity.privateJwk);
        const result = await authRequest('register', { token: pending.ticket, body: { name: name.trim(), publicKey: identity.publicJwk, keyBackup } });
        // If the next request is interrupted, the saved backup can be unlocked
        // by retrying Google Sign-In rather than creating a second identity.
        setPending(result);
        await finish(result, identity.privateJwk);
      } else {
        const privateJwk = await unlockKeyBackup(passphrase, pending.keyBackup, pending.account.publicKey);
        await finish(pending, privateJwk);
      }
      setPassphrase(''); setConfirm('');
    } catch (err) { setError(err.message || 'Unable to unlock the account.'); }
    finally { setBusy(false); }
  }

  return (
    <div className="auth-shell">
      <div className="modal-card auth-card">
        <div className="welcome-mark"><MessageCircle size={38} /></div>
        <h1 className="auth-brand">Chit<em>Chat</em></h1>
        <div className="auth-sub"><ShieldCheck size={16} /> End-to-end encrypted messaging</div>
        {!pending ? (
          <>
            <h2>Welcome to ChitChat</h2>
            <p className="auth-copy">Sign in with your Google account to access your encrypted chats.</p>
            <div className="google-button" ref={googleButton} />
            {busy && <p role="status">Verifying your Google account…</p>}
          </>
        ) : (
          <form onSubmit={submit}>
            <h2>{registering ? 'Create your secure account' : 'Unlock your chats'}</h2>
            <p className="auth-account">{pending.account.email}</p>
            {registering && <label className="field"><span>Display name</span><input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} required /></label>}
            <label className="field"><span>Encryption passphrase</span>
              <div className="auth-password">
                <input type={visible ? 'text' : 'password'} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoComplete={registering ? 'new-password' : 'current-password'} maxLength={128} required />
                <button type="button" className="icon-btn" onClick={() => setVisible(!visible)} aria-label={visible ? 'Hide passphrase' : 'Show passphrase'}>{visible ? <EyeOff size={19} /> : <Eye size={19} />}</button>
              </div>
            </label>
            {registering ? <>
              <label className="field"><span>Confirm encryption passphrase</span><input type={visible ? 'text' : 'password'} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" maxLength={128} required /></label>
              <p className="auth-copy"><Lock size={13} /> Use a separate passphrase of at least 12 characters. It encrypts your private-key backup on this device and is never sent to the server.</p>
              <label className="auth-checkbox"><input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} /> I understand that a forgotten passphrase cannot be recovered.</label>
            </> : <p className="auth-copy"><Lock size={13} /> Enter your ChitChat passphrase, not your Google password.</p>}
            <button type="submit" className="btn primary auth-submit" disabled={busy}>{busy ? 'Securing your account…' : registering ? 'Create account' : 'Unlock and sign in'}</button>
          </form>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        {(pending || error) && <button type="button" className="text-btn auth-retry" disabled={busy} onClick={onRestart}>Start Google sign-in again</button>}
      </div>
    </div>
  );
}
