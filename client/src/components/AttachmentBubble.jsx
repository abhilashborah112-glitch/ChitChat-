import { useEffect, useState } from 'react';
import { Download, FileText } from 'lucide-react';
import { readAttachment } from '../mediaStorage';
import { formatBytes } from '../utils';

// The decrypted bytes are read from this browser's IndexedDB. A blob URL
// is never sent to the relay and is revoked when the bubble is unmounted.
export default function AttachmentBubble({ message }) {
  const [loaded, setLoaded] = useState(null);
  const url = loaded?.id === message.attachmentId ? loaded.url : '';
  const missing = loaded?.id === message.attachmentId && !loaded.url;

  useEffect(() => {
    let disposed = false;
    let objectUrl;
    readAttachment(message.attachmentId).then((blob) => {
      if (disposed) return;
      if (!blob) { setLoaded({ id: message.attachmentId, url: '' }); return; }
      objectUrl = URL.createObjectURL(blob);
      setLoaded({ id: message.attachmentId, url: objectUrl });
    }).catch(() => { if (!disposed) setLoaded({ id: message.attachmentId, url: '' }); });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [message.attachmentId]);

  return (
    <div className="secure-attachment">
      {message.kind === 'image' && url && (
        <img className="bubble-image" src={url} alt={message.fileName} draggable="false" />
      )}
      <div className="bubble-file">
        <span className="bubble-file-icon"><FileText size={20} /></span>
        <span className="bubble-file-meta">
          <strong>{message.fileName}</strong>
          <small>{formatBytes(message.size)}{missing ? ' · File unavailable on this device' : ''}</small>
        </span>
        {url && message.sender === 'other' && (
          <a className="attachment-download" href={url} download={message.fileName} aria-label={'Download ' + message.fileName} title="Download attachment">
            <Download size={19} />
          </a>
        )}
      </div>
    </div>
  );
}
