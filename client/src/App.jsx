import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  CheckCheck,
  EllipsisVertical,
  FileText,
  Image as ImageIcon,
  Lock,
  LogOut,
  MessageCircle,
  Moon,
  Paperclip,
  Search,
  SendHorizontal,
  ShieldCheck,
  UserPen,
  Smile,
  SquarePen,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { useLocalStorage } from './useLocalStorage';
import { useSecureChannel } from './useSecureChannel';
import Splash from './components/Splash';
import Avatar from './components/Avatar';
import ProfileModal from './components/ProfileModal';
import NewChatModal from './components/NewChatModal';
import EncryptionPanel from './components/EncryptionPanel';
import SecurityModal from './components/SecurityModal';
import AuthScreen from './components/AuthScreen';
import ContactSearchModal from './components/ContactSearchModal';
import { authRequest } from './authClient';
import AttachmentBubble from './components/AttachmentBubble';
import { mediaMetadata } from './mediaFormat';
import { attachmentKey, saveAttachment, removeAttachment } from './mediaStorage';
import {
  EMOJIS,
  escapeRegExp,
  formatBytes,
  formatClock,
  formatDayLabel,
  formatListTime,
  makeThumbnail,
  newId,
  pickReply,
  previewText,
  sameDay,
} from './utils';
import './App.css';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const seedNow = Date.now();

// The encrypted chat between two browser tabs. Its messages live only in this
// tab's session, never in the shared localStorage.
const SECURE_ID = 'secure'; // placeholder chat shown until the server tells us about other people
// Developer view of the encryption (keys + ciphertext). Off for normal users; open the app with ?dev=1 to show it.
const DEV_MODE = new URLSearchParams(window.location.search).has('dev');
const isUnnamed = (profile) => !profile.name?.trim() || profile.name.trim() === 'You';
const securePeerChatId = (peerId) => `secure:${peerId}`;

// No name yet: the first-time welcome screen asks for one (an old saved "You" counts as no name).
const DEFAULT_PROFILE = {
  name: '',
  about: "Hey there! I'm using ChitChat",
  avatarImage: null,
};

const SEED_CHATS = [
  { id: 1, name: 'Alex Smith', phone: '9811223344', unread: 2 },
  { id: 2, name: 'Design Team', phone: 'Group', unread: 0 },
  { id: 3, name: 'Sarah Jenkins', phone: '9988776655', unread: 0 },
];

const SEED_MESSAGES = {
  1: [
    { id: 101, sender: 'other', kind: 'text', text: 'Hey there! How is the new ChitChat theme coming along?', ts: seedNow - 25 * MIN },
    { id: 102, sender: 'me', kind: 'text', text: 'Looking amazing with the new intro animation!', ts: seedNow - 23 * MIN, status: 'read' },
    { id: 103, sender: 'other', kind: 'text', text: 'Nice! Are we still meeting today?', ts: seedNow - 10 * MIN },
  ],
  2: [{ id: 201, sender: 'other', kind: 'text', text: 'New wireframes are uploaded. Take a look!', ts: seedNow - DAY - 2 * HOUR }],
  3: [{ id: 301, sender: 'other', kind: 'text', text: 'Document received, thank you!', ts: seedNow - 3 * DAY }],
};

function systemTheme() {
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark';
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function Highlight({ text, query }) {
  if (!query) return text;
  const parts = text.split(new RegExp(`(${escapeRegExp(query)})`, 'ig'));
  return parts.map((part, index) =>
    part.toLowerCase() === query.toLowerCase() ? <mark key={index}>{part}</mark> : part,
  );
}

function StatusTicks({ status }) {
  if (status === 'sending') return <span className="attach-sending" aria-label="Sending">…</span>;
  if (status === 'failed') return <X size={15} className="tick" />;
  if (status === 'sent') return <Check size={15} className="tick" />;
  if (status === 'delivered') return <CheckCheck size={15} className="tick" />;
  return <CheckCheck size={15} className="tick tick-read" />;
}

export default function App() {
  const [config, setConfig] = useState(null);
  const [error, setError] = useState('');
  const [session, setSession] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let mounted = true;
    authRequest('config').then((result) => { if (mounted) setConfig(result); })
      .catch((err) => { if (mounted) setError(err.message || 'Could not connect to ChitChat.'); });
    return () => { mounted = false; };
  }, [attempt]);
  const restart = () => { setConfig(null); setError(''); setAttempt((n) => n + 1); };
  const logout = () => {
    if (session) authRequest('logout', { token: session.token, body: {} }).catch(() => {});
    setSession(null); restart();
  };
  if (session) return <ChatApp key={session.account.id} session={session} onLogout={logout} />;
  if (config?.enabled) return <AuthScreen config={config} onLogin={setSession} onRestart={restart} />;
  if (config && config.enabled === false) return <ChatApp />;
  return <div className="auth-shell"><div className="modal-card auth-card"><h2>ChitChat</h2><p>{error || 'Connecting to ChitChat…'}</p>{error && <button className="btn primary" onClick={restart}>Retry</button>}</div></div>;
}

function ChatApp({ session, onLogout }) {
  const [showSplash, setShowSplash] = useState(true);
  const finishSplash = useCallback(() => setShowSplash(false), []);

  const scope = session ? ':' + session.account.id : '';
  const [profile, setProfile] = useLocalStorage('chitchat_v2_profile' + scope,
    session ? { ...DEFAULT_PROFILE, name: session.account.name } : DEFAULT_PROFILE);
  const [chats, setChats] = useLocalStorage('chitchat_v2_chats' + scope, session ? [] : SEED_CHATS);
  const [conversations, setConversations] = useLocalStorage('chitchat_v2_messages' + scope, session ? {} : SEED_MESSAGES);
  const [theme, setTheme] = useLocalStorage('chitchat_v2_theme', systemTheme());
  const [secureMessages, setSecureMessages] = useLocalStorage('chitchat_v3_secure_messages' + scope, {}); // { [peerId]: [messages] }
  const [secureUnread, setSecureUnread] = useState({}); // { [peerId]: count }
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);

  const [activeChatId, setActiveChatId] = useState(() => session ? null : SEED_CHATS[0]?.id ?? null);
  const [mobileView, setMobileView] = useState('list');
  const [filter, setFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [messageInput, setMessageInput] = useState('');
  const [typing, setTyping] = useState({});

  const [emojiOpen, setEmojiOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [mediaSending, setMediaSending] = useState(false);
  const [mediaError, setMediaError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [chatQuery, setChatQuery] = useState('');
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const unnamed = isUnnamed(profile);

  const activeChatRef = useRef(activeChatId);
  const timers = useRef([]);
  const bottomRef = useRef(null);
  const imageInputRef = useRef(null);
  const docInputRef = useRef(null);
  const messageInputRef = useRef(null);

  useEffect(() => {
    activeChatRef.current = activeChatId;
  }, [activeChatId]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // On wide screens the first chat is already on screen, so mark it read.
  useEffect(() => {
    if (window.innerWidth > 820) {
      setChats((prev) => prev.map((c) => (c.id === activeChatRef.current ? { ...c, unread: 0 } : c)));
    }
  }, [setChats]);

  // Messages restored from a previous visit are treated as already read.
  useEffect(() => {
    setConversations((prev) => {
      const next = {};
      for (const [id, list] of Object.entries(prev)) {
        next[id] = list.map((m) => (m.sender === 'me' && m.status !== 'read' ? { ...m, status: 'read' } : m));
      }
      return next;
    });
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, [setConversations]);

  // Close popovers when clicking outside of them, and on Escape.
  useEffect(() => {
    const closeAll = () => {
      setEmojiOpen(false);
      setAttachOpen(false);
      setMenuOpen(false);
    };
    const onPointer = (event) => {
      if (!event.target.closest('[data-popover]')) closeAll();
    };
    const onKey = (event) => {
      if (event.key === 'Escape') closeAll();
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const later = useCallback((fn, ms) => {
    const id = setTimeout(fn, ms);
    timers.current.push(id);
  }, []);

  const appendMessage = useCallback(
    (chatId, message) => {
      setConversations((prev) => ({ ...prev, [chatId]: [...(prev[chatId] || []), message] }));
    },
    [setConversations],
  );

  const setStatus = useCallback(
    (chatId, messageId, status) => {
      setConversations((prev) => ({
        ...prev,
        [chatId]: (prev[chatId] || []).map((m) => (m.id === messageId ? { ...m, status } : m)),
      }));
    },
    [setConversations],
  );

  const updateSecure = useCallback(
    (peerId, change) => setSecureMessages((prev) => ({ ...prev, [peerId]: change(prev[peerId] || []) })),
    [setSecureMessages],
  );

  // Real end-to-end encrypted chats through the relay server (see useSecureChannel.js).
  const secure = useSecureChannel({
    session,
    name: unnamed ? '' : profile.name.trim(), // nobody is announced to others until they have a name
    onMessage: (peerId, text, msgId, meta) => {
      updateSecure(peerId, (list) => [...list, { id: msgId, sender: 'other', kind: 'text', text, ts: meta?.sentAt || Date.now() }]);
      if (activeChatRef.current !== securePeerChatId(peerId)) {
        setSecureUnread((prev) => ({ ...prev, [peerId]: (prev[peerId] || 0) + 1 }));
      }
    },
    onMedia: async (peerId, media, msgId, meta) => {
      // A receipt is sent only after the actual bytes are saved in this browser.
      const owner = meta.ownerId;
      const id = attachmentKey(owner, peerId, 'other', msgId);
      const { bytes, kind, fileName, size, mimeType } = media;
      await saveAttachment(id, new Blob([bytes], { type: mimeType }));
      const record = { id: msgId, sender: 'other', kind, fileName, size, attachmentId: id, ts: meta?.sentAt || Date.now() };
      updateSecure(peerId, (list) => list.some((m) => m.id === msgId && m.sender === 'other') ? list : [...list, record]);
      if (activeChatRef.current !== securePeerChatId(peerId)) {
        setSecureUnread((prev) => ({ ...prev, [peerId]: (prev[peerId] || 0) + 1 }));
      }
    },
    onAck: (peerId, msgId) => {
      updateSecure(peerId, (list) => list.map((m) => (m.id === msgId ? { ...m, status: 'delivered' } : m)));
    },
  });

  // Fake delivery receipts, a typing indicator and an optional auto reply.
  const simulateDelivery = useCallback(
    (chatId, messageId, withReply) => {
      later(() => setStatus(chatId, messageId, 'delivered'), 600);
      later(() => setStatus(chatId, messageId, 'read'), 1500);
      if (!withReply) return;
      later(() => setTyping((prev) => ({ ...prev, [chatId]: true })), 1700);
      later(() => {
        setTyping((prev) => ({ ...prev, [chatId]: false }));
        appendMessage(chatId, {
          id: Date.now() + Math.random(),
          sender: 'other',
          kind: 'text',
          text: pickReply(),
          ts: Date.now(),
        });
        if (activeChatRef.current !== chatId) {
          setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, unread: (c.unread || 0) + 1 } : c)));
        }
      }, 3300 + Math.random() * 1200);
    },
    [appendMessage, later, setChats, setStatus],
  );

  // One locked chat per person the server knows. Before anyone shows up there is a single placeholder.
  const secureChats = useMemo(() => {
    if (secure.peers.length === 0) return [{ id: SECURE_ID, name: 'Secure Chat', phone: 'E2EE', unread: 0, secure: true }];
    return secure.peers.map((peer) => ({
      id: securePeerChatId(peer.id),
      peerId: peer.id,
      name: peer.name,
      phone: 'E2EE',
      unread: secureUnread[peer.id] || 0,
      secure: true,
      online: peer.online,
    }));
  }, [secure.peers, secureUnread]);
  const allChats = useMemo(() => [...secureChats, ...chats], [secureChats, chats]);
  const allConversations = useMemo(() => {
    const merged = { ...conversations, [SECURE_ID]: [] };
    for (const chat of secureChats) if (chat.peerId) merged[chat.id] = secureMessages[chat.peerId] || [];
    return merged;
  }, [conversations, secureChats, secureMessages]);

  const chatList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allChats
      .map((chat) => {
        const list = allConversations[chat.id] || [];
        return { ...chat, last: list[list.length - 1] };
      })
      .filter((chat) => {
        if (filter === 'unread' && !chat.unread) return false;
        if (!q) return true;
        return (
          chat.name.toLowerCase().includes(q) ||
          chat.phone.includes(q) ||
          previewText(chat.last).toLowerCase().includes(q)
        );
      })
      .sort((a, b) => (b.secure ? 1 : 0) - (a.secure ? 1 : 0) || (b.last?.ts || 0) - (a.last?.ts || 0));
  }, [allChats, allConversations, filter, searchQuery]);

  const unreadTotal = allChats.reduce((sum, c) => sum + (c.unread || 0), 0);
  const activeChat = allChats.find((c) => c.id === activeChatId) || null;
  const isSecureChat = Boolean(activeChat?.secure);
  const activePeer = activeChat?.peerId ? secure.peers.find((p) => p.id === activeChat.peerId) || null : null;
  const secureReady = secure.status === 'online' && Boolean(activePeer);
  const secureStatusText = !isSecureChat
    ? ''
    : secure.status === 'connecting'
      ? 'Connecting to server…'
      : secure.status === 'offline'
        ? 'Server offline'
        : !activePeer
          ? 'No contacts yet'
          : activePeer.online
            ? 'End-to-end encrypted · online'
            : 'End-to-end encrypted · offline (delivered when they return)';
  const messages = useMemo(() => (activeChat ? allConversations[activeChat.id] || [] : []), [activeChat, allConversations]);
  const visibleMessages = useMemo(() => {
    const q = chatQuery.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => m.kind === 'text' && m.text.toLowerCase().includes(q));
  }, [messages, chatQuery]);
  const isTyping = activeChat ? Boolean(typing[activeChat.id]) : false;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [visibleMessages.length, isTyping, activeChatId]);

  const openChat = (id) => {
    setActiveChatId(id);
    setMobileView('chat');
    setChats((prev) => prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)));
    const opened = allChats.find((c) => c.id === id);
    if (opened?.peerId) setSecureUnread((prev) => ({ ...prev, [opened.peerId]: 0 }));
    setChatSearchOpen(false);
    setChatQuery('');
    setEmojiOpen(false);
    setAttachOpen(false);
    setMediaError('');
    setMenuOpen(false);
    setTimeout(() => messageInputRef.current?.focus(), 0);
  };

  const handleSend = (event) => {
    event.preventDefault();
    const text = messageInput.trim();
    if (!text || !activeChat) return;
    const message = { id: newId(), sender: 'me', kind: 'text', text, ts: Date.now(), status: 'sent' };
    if (activeChat.secure) {
      if (!secureReady) return;
      const peerId = activeChat.peerId;
      updateSecure(peerId, (list) => [...list, message]);
      secure.send(peerId, text, message.id).catch(() => {
        updateSecure(peerId, (list) => list.map((m) => (m.id === message.id ? { ...m, status: 'failed' } : m)));
      });
    } else {
      appendMessage(activeChat.id, message);
      simulateDelivery(activeChat.id, message.id, true);
    }
    setMessageInput('');
    setEmojiOpen(false);
  };

  const sendSecureAttachment = async (file, kind) => {
    if (!secureReady || mediaSending) return;
    const peerId = activeChat.peerId;
    const msgId = crypto.randomUUID();
    let added = false;
    setMediaError('');
    setMediaSending(true);
    try {
      const metadata = mediaMetadata(file.name, file.size, kind);
      const bytes = await file.arrayBuffer();
      const id = attachmentKey(secure.me.id, peerId, 'me', msgId);
      await saveAttachment(id, new Blob([bytes], { type: metadata.mimeType }));
      const message = {
        ...metadata, id: msgId, sender: 'me', attachmentId: id,
        ts: Date.now(), status: 'sending',
      };
      updateSecure(peerId, (list) => [...list, message]);
      added = true;
      await secure.sendMedia(peerId, metadata, bytes, msgId);
      updateSecure(peerId, (list) => list.map((m) =>
        m.id === msgId && m.status === 'sending' ? { ...m, status: 'sent' } : m));
    } catch (error) {
      if (added) updateSecure(peerId, (list) => list.map((m) =>
        m.id === msgId ? { ...m, status: 'failed' } : m));
      setMediaError(error.message || 'Could not send attachment.');
    } finally {
      setMediaSending(false);
    }
  };

  const handleImagePicked = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !activeChat) return;
    if (activeChat.secure) { await sendSecureAttachment(file, 'image'); return; }
    try {
      const thumb = await makeThumbnail(file);
      const message = {
        id: Date.now(),
        sender: 'me',
        kind: 'image',
        thumb,
        fileName: file.name,
        ts: Date.now(),
        status: 'sent',
      };
      appendMessage(activeChat.id, message);
      simulateDelivery(activeChat.id, message.id, false);
    } catch {
      // Unreadable image: nothing to send.
    }
  };

  const handleDocPicked = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !activeChat) return;
    if (activeChat.secure) { await sendSecureAttachment(file, 'file'); return; }
    const message = {
      id: Date.now(),
      sender: 'me',
      kind: 'file',
      fileName: file.name,
      size: file.size,
      ts: Date.now(),
      status: 'sent',
    };
    appendMessage(activeChat.id, message);
    simulateDelivery(activeChat.id, message.id, false);
  };

  const handleFoundContact = async (contact) => {
    await secure.addContact(contact);
    setNewChatOpen(false);
    openChat(securePeerChatId(contact.id));
  };

  const handleCreateChat = ({ name, phone }) => {
    const id = newId();
    setChats((prev) => [{ id, name, phone, unread: 0 }, ...prev]);
    setConversations((prev) => ({
      ...prev,
      [id]: [
        {
          id: id + 1,
          sender: 'system',
          kind: 'system',
          text: `Chat started with ${name} (+91 ${phone})`,
          ts: Date.now(),
        },
      ],
    }));
    setNewChatOpen(false);
    openChat(id);
  };

  const handleClearChat = () => {
    if (!activeChat) return;
    if (!window.confirm(`Clear all messages with ${activeChat.name}?`)) return;
    if (activeChat.secure) {
      if (activeChat.peerId) {
        for (const message of secureMessages[activeChat.peerId] || []) {
          if (message.attachmentId) removeAttachment(message.attachmentId).catch(() => {});
        }
        updateSecure(activeChat.peerId, () => []);
      }
    } else setConversations((prev) => ({ ...prev, [activeChat.id]: [] }));
    setMenuOpen(false);
  };

  const handleDeleteChat = () => {
    if (!activeChat || activeChat.secure) return;
    if (!window.confirm(`Delete your chat with ${activeChat.name}?`)) return;
    const id = activeChat.id;
    const remaining = chats.filter((c) => c.id !== id);
    setChats(remaining);
    setConversations((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setActiveChatId(remaining[0]?.id ?? null);
    setMobileView('list');
    setMenuOpen(false);
  };

  const toggleChatSearch = () => {
    setChatSearchOpen((open) => !open);
    setChatQuery('');
    setMenuOpen(false);
  };

  const renderMessages = () => {
    const nodes = [];
    visibleMessages.forEach((msg, index) => {
      const prev = visibleMessages[index - 1];
      if (!prev || !sameDay(prev.ts, msg.ts)) {
        nodes.push(
          <div key={`day-${msg.id}`} className="day-chip">
            <span>{formatDayLabel(msg.ts)}</span>
          </div>,
        );
      }
      if (msg.kind === 'system') {
        nodes.push(
          <div key={msg.id} className="system-chip">
            <span>{msg.text}</span>
          </div>,
        );
        return;
      }
      const mine = msg.sender === 'me';
      const startsGroup = !prev || prev.sender !== msg.sender || prev.kind === 'system' || !sameDay(prev.ts, msg.ts);
      nodes.push(
        <div key={msg.id} className={`message-row ${mine ? 'sent' : 'received'} ${startsGroup ? 'group-start' : ''}`}>
          <div className={`bubble ${msg.kind !== 'text' ? 'bubble-media' : ''}`}>
            {msg.attachmentId && <AttachmentBubble message={msg} />}
            {msg.kind === 'image' && !msg.attachmentId && (
              <img className="bubble-image" src={msg.thumb} alt={msg.fileName} draggable="false" />
            )}
            {msg.kind === 'file' && !msg.attachmentId && (
              <div className="bubble-file">
                <span className="bubble-file-icon">
                  <FileText size={20} />
                </span>
                <span className="bubble-file-meta">
                  <strong>{msg.fileName}</strong>
                  <small>{formatBytes(msg.size)}</small>
                </span>
              </div>
            )}
            {msg.kind === 'text' && (
              <p>
                <Highlight text={msg.text} query={chatQuery.trim()} />
              </p>
            )}
            <span className="bubble-meta">
              {isSecureChat && <Lock size={11} aria-label="End-to-end encrypted" />}
              {formatClock(msg.ts)}
              {mine && <StatusTicks status={msg.status} />}
            </span>
          </div>
        </div>,
      );
    });
    return nodes;
  };

  return (
    <>
      {showSplash && <Splash onDone={finishSplash} />}

      <div className="ambient" aria-hidden="true">
        <span className="ambient-orb ambient-orb-a" />
        <span className="ambient-orb ambient-orb-b" />
      </div>

      <div className={`app-shell ${showSplash ? 'app-hidden' : 'app-visible'}`} data-view={mobileView}>
        {/* ---------- Sidebar ---------- */}
        <aside className="sidebar">
          <header className="sidebar-header">
            <button className="me-btn" onClick={() => setProfileOpen(true)} aria-label="Edit your profile">
              <Avatar name={profile.name || 'Me'} image={profile.avatarImage} size={44} online />
            </button>
            <div className="brand">
              <span className="brand-name">
                Chit<em>Chat</em>
              </span>
              <span className="brand-sub">{unreadTotal > 0 ? `${unreadTotal} unread` : 'All caught up'}</span>
            </div>
            <div className="header-actions">
              <button
                className="icon-btn"
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                title="Toggle theme"
              >
                {theme === 'dark' ? <Sun size={19} /> : <Moon size={19} />}
              </button>
              <button className="icon-btn" onClick={() => setNewChatOpen(true)} aria-label="New chat" title="New chat">
                <SquarePen size={19} />
              </button>
              <button className="icon-btn" onClick={() => setProfileOpen(true)} aria-label="Edit profile" title="Edit profile">
                <UserPen size={19} />
              </button>
              {session && <button className="icon-btn" onClick={onLogout} aria-label="Log out" title="Log out"><LogOut size={19} /></button>}
            </div>
          </header>

          {session && secure.problem && <p className="auth-connection-error" role="status">{secure.problem}</p>}
          <div className="search-wrap">
            <Search size={17} />
            <input
              type="text"
              placeholder={session ? 'Search chats' : 'Search chats or numbers'}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search chats"
            />
            {searchQuery && (
              <button className="clear-btn" onClick={() => setSearchQuery('')} aria-label="Clear search">
                <X size={15} />
              </button>
            )}
          </div>

          <div className="filter-tabs" role="tablist">
            {['all', 'unread'].map((tab) => (
              <button
                key={tab}
                role="tab"
                aria-selected={filter === tab}
                className={`filter-tab ${filter === tab ? 'active' : ''}`}
                onClick={() => setFilter(tab)}
              >
                {tab === 'all' ? 'All' : 'Unread'}
                {tab === 'unread' && unreadTotal > 0 && <span className="tab-count">{unreadTotal}</span>}
              </button>
            ))}
          </div>

          <nav className="chat-list" aria-label="Chats">
            {chatList.length > 0 ? (
              chatList.map((chat) => (
                <button
                  key={chat.id}
                  className={`chat-item ${activeChatId === chat.id ? 'active' : ''}`}
                  onClick={() => openChat(chat.id)}
                >
                  <Avatar name={chat.name} size={50} />
                  <span className="chat-body">
                    <span className="chat-row">
                      <span className="chat-name">
                        {chat.name}
                        {chat.secure && <ShieldCheck size={14} className="lock-mark" aria-label="End-to-end encrypted" />}
                      </span>
                      <span className={`chat-time ${chat.unread ? 'is-unread' : ''}`}>{formatListTime(chat.last?.ts)}</span>
                    </span>
                    <span className="chat-row">
                      <span className="chat-snippet">
                        {typing[chat.id] ? (
                          <span className="snippet-typing">typing…</span>
                        ) : (
                          <>
                            {chat.last?.sender === 'me' && <StatusTicks status={chat.last.status} />}
                            {chat.secure && !chat.last
                              ? chat.peerId
                                ? chat.online
                                  ? 'Encrypted · online'
                                  : 'Encrypted · say hello'
                                : secure.status === 'offline'
                                  ? 'Reconnecting…'
                                  : 'Encrypted · waiting for contacts'
                              : previewText(chat.last)}
                          </>
                        )}
                      </span>
                      {chat.unread > 0 && <span className="unread-badge">{chat.unread}</span>}
                    </span>
                  </span>
                </button>
              ))
            ) : (
              <div className="empty-list">
                <MessageCircle size={34} />
                <p>{searchQuery || filter === 'unread' ? 'No chats match.' : 'No chats yet.'}</p>
                <button className="btn primary small" onClick={() => setNewChatOpen(true)}>
                  Start a chat
                </button>
              </div>
            )}
          </nav>
        </aside>

        {/* ---------- Chat pane ---------- */}
        <main className="chat-pane">
          {activeChat ? (
            <>
              <header className="chat-header">
                <button className="icon-btn back-btn" onClick={() => setMobileView('list')} aria-label="Back to chats">
                  <ArrowLeft size={20} />
                </button>
                <Avatar name={activeChat.name} size={44} online={!isTyping} />
                <div className="chat-title">
                  <h2>{activeChat.name}</h2>
                  <span className={`chat-status ${isTyping || (isSecureChat && activePeer?.online) ? 'is-typing' : ''}`}>
                    {isSecureChat
                      ? secureStatusText
                      : isTyping
                        ? 'typing…'
                        : activeChat.phone === 'Group'
                          ? 'Group chat'
                          : `+91 ${activeChat.phone}`}
                  </span>
                </div>
                <div className="header-actions" data-popover>
                  {isSecureChat && DEV_MODE && (
                    <button
                      className={`icon-btn ${inspectorOpen ? 'is-on' : ''}`}
                      onClick={() => setInspectorOpen((open) => !open)}
                      aria-label="Show encryption details"
                      aria-pressed={inspectorOpen}
                      title="Show encryption details"
                    >
                      <ShieldCheck size={19} />
                    </button>
                  )}
                  <button className="icon-btn" onClick={toggleChatSearch} aria-label="Search in chat" title="Search in chat">
                    <Search size={19} />
                  </button>
                  <div className="popover-anchor">
                    <button
                      className="icon-btn"
                      onClick={() => setMenuOpen((open) => !open)}
                      aria-label="Chat options"
                      aria-expanded={menuOpen}
                    >
                      <EllipsisVertical size={19} />
                    </button>
                    {menuOpen && (
                      <div className="popover menu-popover">
                        <button onClick={toggleChatSearch}>
                          <Search size={16} /> Search messages
                        </button>
                        {isSecureChat && activePeer && (
                          <button
                            onClick={() => {
                              setMenuOpen(false);
                              setSecurityOpen(true);
                            }}
                          >
                            <ShieldCheck size={16} /> Verify security code
                          </button>
                        )}
                        <button onClick={handleClearChat}>
                          <X size={16} /> Clear chat
                        </button>
                        {!isSecureChat && (
                          <button className="danger" onClick={handleDeleteChat}>
                            <Trash2 size={16} /> Delete chat
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </header>

              {chatSearchOpen && (
                <div className="chat-search-bar">
                  <Search size={16} />
                  <input
                    autoFocus
                    type="text"
                    placeholder="Search in this chat"
                    value={chatQuery}
                    onChange={(e) => setChatQuery(e.target.value)}
                  />
                  <span className="chat-search-count">{chatQuery.trim() ? `${visibleMessages.length} found` : ''}</span>
                  <button className="clear-btn" onClick={toggleChatSearch} aria-label="Close search">
                    <X size={16} />
                  </button>
                </div>
              )}

              {isSecureChat && DEV_MODE && inspectorOpen && <EncryptionPanel me={secure.me} peer={activePeer} log={secure.log} status={secure.status} problem={secure.problem} />}

              <section className="messages" aria-live="polite">
                {isSecureChat && (
                  <div className="notice">
                    <Lock size={13} />
                    <span>End-to-end encrypted</span>
                  </div>
                )}

                {renderMessages()}

                {chatQuery.trim() && visibleMessages.length === 0 && (
                  <div className="system-chip">
                    <span>No messages match “{chatQuery.trim()}”</span>
                  </div>
                )}

                {isTyping && (
                  <div className="message-row received group-start">
                    <div className="bubble typing-bubble" aria-label={`${activeChat.name} is typing`}>
                      <span />
                      <span />
                      <span />
                    </div>
                  </div>
                )}
                <div ref={bottomRef} />
              </section>

              <footer className="composer-wrap">
                {isSecureChat && (mediaSending || mediaError) && (
                  <p className={mediaError ? 'attachment-error' : 'attachment-progress'} role="status">
                    {mediaError || 'Encrypting and sending attachment…'}
                  </p>
                )}
                <form className="composer" onSubmit={handleSend}>
                  <div className="popover-anchor" data-popover>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => {
                        setEmojiOpen((open) => !open);
                        setAttachOpen(false);
                      }}
                      aria-label="Emoji"
                      aria-expanded={emojiOpen}
                    >
                      <Smile size={21} />
                    </button>
                    {emojiOpen && (
                      <div className="popover emoji-popover">
                        {EMOJIS.map((emoji) => (
                          <button
                            type="button"
                            key={emoji}
                            onClick={() => {
                              setMessageInput((value) => value + emoji);
                              messageInputRef.current?.focus();
                            }}
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="popover-anchor" data-popover>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => {
                        setAttachOpen((open) => !open);
                        setEmojiOpen(false);
                      }}
                      aria-label="Attach"
                      aria-expanded={attachOpen}
                      disabled={isSecureChat && (!secureReady || mediaSending)}
                      title={isSecureChat ? 'Send an encrypted photo or document (up to 2 MB)' : 'Attach'}
                    >
                      <Paperclip size={20} />
                    </button>
                    {attachOpen && (
                      <div className="popover menu-popover attach-popover">
                        <button
                          type="button"
                          onClick={() => {
                            setAttachOpen(false);
                            imageInputRef.current?.click();
                          }}
                        >
                          <ImageIcon size={16} /> Photo
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setAttachOpen(false);
                            docInputRef.current?.click();
                          }}
                        >
                          <FileText size={16} /> Document
                        </button>
                      </div>
                    )}
                  </div>

                  <input ref={imageInputRef} type="file" accept={isSecureChat ? ".jpg,.jpeg,.png,.gif,.webp,.bmp,.avif" : "image/*"} hidden onChange={handleImagePicked} />
                  <input ref={docInputRef} type="file" accept=".pdf,.doc,.docx,.txt,.xlsx,.pptx" hidden onChange={handleDocPicked} />

                  <input
                    ref={messageInputRef}
                    className="composer-input"
                    type="text"
                    placeholder={isSecureChat && !secureReady ? secureStatusText || 'Waiting…' : 'Type a message'}
                    value={messageInput}
                    onChange={(e) => setMessageInput(e.target.value)}
                    disabled={isSecureChat && !secureReady}
                    aria-label="Message"
                  />

                  <button
                    type="submit"
                    className="send-btn"
                    disabled={!messageInput.trim() || (isSecureChat && !secureReady)}
                    aria-label="Send message"
                  >
                    <SendHorizontal size={20} />
                  </button>
                </form>
              </footer>
            </>
          ) : (
            <div className="welcome">
              <div className="welcome-mark">
                <MessageCircle size={42} />
              </div>
              <h2>
                Chit<em>Chat</em>
              </h2>
              <p>Pick a conversation or start a new one.</p>
              <button className="btn primary" onClick={() => setNewChatOpen(true)}>
                <SquarePen size={17} /> New chat
              </button>
            </div>
          )}
        </main>
      </div>

      {securityOpen && activePeer && <SecurityModal me={secure.me} peer={activePeer} onClose={() => setSecurityOpen(false)} />}
      {newChatOpen && (session
        ? <ContactSearchModal token={session.token} onContact={handleFoundContact} onClose={() => setNewChatOpen(false)} />
        : <NewChatModal onCreate={handleCreateChat} onClose={() => setNewChatOpen(false)} />)}
      {((unnamed && !showSplash) || profileOpen) && (
        <ProfileModal profile={profile} onSave={setProfile} onClose={() => setProfileOpen(false)} firstTime={unnamed} />
      )}
    </>
  );
}
