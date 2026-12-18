import { useState } from 'react';
import { Search, X } from 'lucide-react';
import { authRequest } from '../authClient';

export default function ContactSearchModal({ token, onContact, onClose }) {
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    setError(''); setBusy(true);
    try {
      const contact = await authRequest('contact', { token, body: { email } });
      await onContact(contact);
    } catch (err) { setError(err.message || 'Could not find contact.'); }
    finally { setBusy(false); }
  }
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal-card" onSubmit={submit} role="dialog" aria-modal="true" aria-label="Find contact">
        <div className="modal-head"><h3><Search size={18} /> Find contact</h3><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={18} /></button></div>
        <label className="field"><span>Registered Google email</span><input type="email" placeholder="friend@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus maxLength={254} /></label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="modal-actions"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="submit" className="btn primary" disabled={busy}>{busy ? 'Searching…' : 'Start encrypted chat'}</button></div>
      </form>
    </div>
  );
}
