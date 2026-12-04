const $ = (id) => document.getElementById(id);

const lobby = $('lobby');
const gameScreen = $('game');
const canvas = $('board');
const ctx = canvas.getContext('2d');

// index.html lives in src/renderer, while the audio files are packaged in the
// project-root assets folder. Resolve from the document URL so it works both
// from source and from inside app.asar.
const AUDIO_BASE = new URL('../../assets/audio/', document.baseURI).href;
const audioUrl = (name) => `${AUDIO_BASE}${name}`;

// Two independent music tracks. The same track keeps playing while the player
// moves between the menu, room setup and waiting screens.
const menuMusic = new Audio(audioUrl('menu.mp3'));
const gameplayMusic = new Audio(audioUrl('gameplay.mp3'));
menuMusic.loop = true;
gameplayMusic.loop = true;
let musicMode = null;

// Two completely separate effect libraries. Every entry in a library uses
// only that library's file; no collision entry can select a capture file and
// no capture entry can select a collision file.
const COLLISION_SOUNDS = Object.freeze([
  { file: audioUrl('collision.mp3'), start: 0.12, duration: 0.42, rate: 1 },
  { file: audioUrl('collision.mp3'), start: 0.58, duration: 0.38, rate: 1.08 },
  { file: audioUrl('collision.mp3'), start: 1.05, duration: 0.34, rate: 0.94 },
  { file: audioUrl('collision.mp3'), start: 1.55, duration: 0.36, rate: 1.14 },
]);
const CAPTURE_SOUNDS = Object.freeze([
  { file: audioUrl('capture.mp3'), start: 0.52, duration: 0.85, rate: 1 },
  { file: audioUrl('capture.mp3'), start: 1.60, duration: 0.85, rate: 1.06 },
  { file: audioUrl('capture.mp3'), start: 2.70, duration: 0.85, rate: 0.94 },
  { file: audioUrl('capture.mp3'), start: 4.10, duration: 0.85, rate: 1.12 },
]);
const lastSoundIndex = { collision: -1, capture: -1 };
const activeEffects = new Set();
let lastEffectKey = null;

let playerId = null;
let stats = null;
let socket = null;
let isHost = false;
let baseSocketUrl = null;
let reconnectTimer = null;
let manualDisconnect = false;
let myRole = null;
let roles = {};
let authoritative = new Map();
let localPosition = null;
let timeLeft = 60;
let running = false;
let matchId = null;
const recordedMatches = new Set();

// Room settings come from the server; the lobby controls are host-only.
let roomConfig = {
  roundSeconds: 60,
  ballRadius: 0.028,
  map: { barriers: [] },
  aspect: typeof window.innerWidth === 'number' && window.innerHeight
    ? window.innerWidth / window.innerHeight
    : 1100 / 760,
};
let letters = {};
let desiredLetter = null;
// Practice room against the built-in bot, and the live round scoreboard.
let practiceMode = false;

// Local chat storage keys (per friend code)\r\nconst CHAT_STORAGE_PREFIX = 'pc-chat-';\r\n// Maximum number of chat messages to keep per friend\r\nconst MAX_CHAT_MESSAGES = 50;
let matchScores = {};
let cachedMaps = [];
let draftMap = null;
let selectedBackground = null;
let backgroundImageElement = null;
let editorBackgroundImageElement = null;

// Map editor state.
const editorCanvas = $('editorCanvas');
const editorCtx = editorCanvas.getContext('2d');
let editorMap = { barriers: [] };
let editorTool = 'freehand';
let editorThickness = 0.006;
let editorUndo = [];
let editorRedo = [];
let editorSelection = -1;
let drawingBarrier = null;
const clone = (value) => JSON.parse(JSON.stringify(value));
const escapeHtml = (value) => String(value).replace(
  /[&<>"']/g,
  (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]),
);

function applyConfig(config) {
  if (!config) return;
  roomConfig = {
    roundSeconds: config.roundSeconds || 60,
    ballRadius: config.ballRadius || 0.028,
    map: config.map || { barriers: [] },
    aspect: config.aspect || roomConfig.aspect,
  };
  // The server distributes the host's visual background with the room config,
  // so the guest never has to choose a file.
  loadBackgroundImage(roomConfig.map && roomConfig.map.backgroundImage);
  timeLeft = roomConfig.roundSeconds;
  $('timer').textContent = String(roomConfig.roundSeconds);
}

// Live score during a round: rounds won by each side, so the result of the
// previous round is visible while the next one is being played.
function renderMatchScore(roundNumber) {
  const mine = matchScores[playerId] || 0;
  const otherId = Object.keys(matchScores || {}).find((id) => id !== playerId) || opponentId;
  const theirs = otherId ? (matchScores[otherId] || 0) : 0;
  let label = 'P2';
  if (opponentFriend) label = opponentFriend.name;
  else if (otherId === 'bot') label = 'BOT';
  else if (otherId && letters[otherId]) label = letters[otherId];
  // Each part is a separate span so the score reads at a glance in the HUD:
  // round in yellow, your goals in green, the opponent's in red.
  const roundLabel = roundNumber ? `<span class="ms-round">R${roundNumber}</span> ` : '';
  $('matchScore').innerHTML =
    `${roundLabel}<span class="ms-you-label">YOU</span> ` +
    `<span class="ms-you">${mine}</span><span class="ms-sep"> : </span>` +
    `<span class="ms-them">${theirs}</span> ` +
    `<span class="ms-name">${escapeHtml(label)}</span>`;
}

function renderLetters() {
  const labels = [];
  for (const [id, letter] of Object.entries(letters)) {
    if (letter) labels.push(`${id === playerId ? 'YOU' : 'P2'}: ${letter}`);
  }
  $('letters').textContent = labels.join('   ');
}

function showError(message) {
  $('error').textContent = message || '';
}

function renderStats() {
  if (!stats) return;
  $('stats').textContent =
    `Victories: ${stats.totalVictories}   Captures: ${stats.captures}   ` +
    `Escapes: ${stats.escapes}   Matches: ${stats.totalMatches}`;
  $('score').textContent = `W:${stats.totalVictories} C:${stats.captures} E:${stats.escapes}`;
}

async function refreshStats() {
  stats = await window.gameApi.getStats();
  renderStats();
}

function setScreen(screen) {
  lobby.classList.toggle('hidden', screen !== 'lobby');
  gameScreen.classList.toggle('hidden', screen !== 'game');
  if (screen === 'game') resizeCanvas();
}

// ---------------------------------------------------------------------------
// Audio: two looping music tracks and two independent effect libraries.
// ---------------------------------------------------------------------------
const VOLUME_KEYS = {
  menu: 'pc.menuVolume',
  game: 'pc.gameVolume',
  sfx: 'pc.sfxVolume',
};

function storedVolume(key, fallback) {
  const raw = localStorage.getItem(key);
  const value = Number(raw);
  return raw === null || !Number.isFinite(value) ? fallback : Math.min(100, Math.max(0, value));
}

function applyVolumes() {
  const menu = storedVolume(VOLUME_KEYS.menu, 60);
  const game = storedVolume(VOLUME_KEYS.game, 70);
  const sfx = storedVolume(VOLUME_KEYS.sfx, 85);
  menuMusic.volume = menu / 100;
  gameplayMusic.volume = game / 100;
  for (const effect of activeEffects) effect.volume = sfx / 100;
  $('menuVolume').value = String(menu);
  $('gameVolume').value = String(game);
  $('sfxVolume').value = String(sfx);
  $('menuVolumeValue').textContent = `${menu}%`;
  $('gameVolumeValue').textContent = `${game}%`;
  $('sfxVolumeValue').textContent = `${sfx}%`;
}

// Chat storage per friend code (localStorage, survives restarts)\r\nfunction saveChatMessage(friendCode, name, text, at) {\n  const key = CHAT_STORAGE_PREFIX + friendCode;\n  let messages = JSON.parse(localStorage.getItem(key) || '[]');\n  messages.push({ name, text, at });\n  if (messages.length > MAX_CHAT_MESSAGES) messages = messages.slice(-MAX_CHAT_MESSAGES);\n  localStorage.setItem(key, JSON.stringify(messages));\n}\nfunction loadChatMessages(friendCode) {\n  const key = CHAT_STORAGE_PREFIX + friendCode;\n  return JSON.parse(localStorage.getItem(key) || '[]');\n}\nfunction clearChatMessages(friendCode) {\n  const key = CHAT_STORAGE_PREFIX + friendCode;\n  localStorage.removeItem(key);\n}\n\nfor (const key of ['menuVolume', 'gameVolume', 'sfxVolume']) {\n  $(key).addEventListener('input', () => {\n    const storageKey = VOLUME_KEYS[key === 'menuVolume' ? 'menu' : key === 'gameVolume' ? 'game' : 'sfx'];\n    localStorage.setItem(storageKey, $(key).value);\n    applyVolumes();\n  });\n}

// Settings panel (volumes) and quitting the game. Both are reachable from the
// lobby and from the match screen, so a player never has to close the window by
// force while a round is running.
function openSettings() {
  applyVolumes();
  $('settingsModal').classList.remove('hidden');
}

function closeSettings() {
  $('settingsModal').classList.add('hidden');
}

function quitGame() {
  closeSettings();
  endCall(true);
  // Tell the room we left so the other player is not left waiting for a
  // timeout after this window disappears.
  if (socket && socket.readyState === WebSocket.OPEN) {
    try { socket.send(JSON.stringify({ type: 'leave' })); } catch { /* ignore */ }
  }
  window.gameApi.quitGame();
}

$('settingsBtn').addEventListener('click', openSettings);
$('settingsBtnGame').addEventListener('click', openSettings);
$('closeSettingsBtn').addEventListener('click', closeSettings);
$('quitBtn').addEventListener('click', quitGame);
$('quitBtnGame').addEventListener('click', quitGame);
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('settingsModal').classList.contains('hidden')) closeSettings();
});

// ---------------------------------------------------------------------------
// Chat and voice call with the other player
// ---------------------------------------------------------------------------
// Text messages travel over the room WebSocket that already carries the game
// state, so the conversation lives exactly as long as the room does. The voice
// call is a direct peer-to-peer WebRTC connection; only its offer, answer and
// ICE candidates are relayed by the room server. Both keep working while the
// settings window is open, because nothing here is tied to the game screen.
const chatPanel = $('chatPanel');
const chatMessages = $('chatMessages');
const chatInput = $('chatInput');
const remoteAudio = $('remoteAudio');
const CHAT_MAX_LENGTH = 500;
// Filled from the main process on startup: STUN is always present, and a TURN
// server can be added through the PC_TURN_* environment variables without
// rebuilding the game.
let rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

let inRoom = false;
let unreadChat = 0;
let peerConnection = null;
let localStream = null;
let remoteStream = null;
let callState = 'idle'; // idle | calling | ringing | connected
let callPeerId = null;
let pendingOffer = null;
let pendingCandidates = [];
let micMuted = false;

function setChatVisible(visible) {
  chatPanel.classList.toggle('hidden', !visible);
  const toggle = $('chatToggleBtn');
  toggle.classList.toggle('hidden', !inRoom || visible);
  if (visible) {
    unreadChat = 0;
    toggle.textContent = 'CHAT';
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
}

function showChat() {
  inRoom = true;
  setChatVisible(true);
}

function hideChat() {
  inRoom = false;
  chatPanel.classList.add('hidden');
  $('chatToggleBtn').classList.add('hidden');
}

// Windows toast when a message or call arrives while the game is in the
// background; the in-game panel still shows everything.
function notify(title, body) {
  if (document.hasFocus()) return;
  try {
    if (typeof Notification !== 'function' || Notification.permission === 'denied') return;
    const show = () => new Notification(title, { body });
    if (Notification.permission === 'granted') {
      show();
      return;
    }
    const request = Notification.requestPermission();
    if (request && request.then) request.then((permission) => { if (permission === 'granted') show(); });
  } catch { /* notifications are optional */ }
}

function appendChatMessage(entry) {
  const line = document.createElement('div');
  const mine = entry.from === playerId;
  line.className = `chat-message${mine ? ' mine' : ''}${entry.system ? ' system' : ''}`;
  if (entry.system) {
    const body = document.createElement('span');
    body.className = 'chat-text';
    body.textContent = entry.text;
    line.appendChild(body);
  } else {
    const head = document.createElement('div');
    head.className = 'chat-meta';
    const author = document.createElement('span');
    author.className = 'chat-author';
    author.textContent = mine
      ? 'YOU'
      : (entry.from === opponentId && opponentFriend
        ? opponentFriend.name
        : (entry.letter || letters[entry.from] || 'FRIEND'));
    const time = document.createElement('span');
    time.className = 'chat-time';
    const when = entry.at ? new Date(entry.at) : new Date();
    time.textContent = Number.isNaN(when.getTime())
      ? ''
      : when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const body = document.createElement('span');
    body.className = 'chat-text';
    body.textContent = entry.text;
    head.append(author, time);
    line.append(head, body);
    if (!mine) notify(author.textContent, entry.text);
  }
  chatMessages.appendChild(line);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  if (!entry.system && !mine && chatPanel.classList.contains('hidden')) {
    unreadChat += 1;
    $('chatToggleBtn').textContent = `CHAT (${unreadChat})`;
  }
}

function sendChat() {
  const text = chatInput.value.trim().slice(0, CHAT_MAX_LENGTH);
  if (!text || !socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: 'chat', text }));
  chatInput.value = '';
  chatInput.focus();
}

$('chatForm').addEventListener('submit', (event) => {
  event.preventDefault();
  sendChat();
});
$('chatHideBtn').addEventListener('click', () => setChatVisible(false));
$('chatToggleBtn').addEventListener('click', () => setChatVisible(true));

function setCallStatus(text) {
  $('chatCallStatus').textContent = text;
  $('chatCallText').textContent = text;
}

function updateCallUi() {
  const ringing = callState === 'ringing';
  const inCall = callState === 'calling' || callState === 'connected';
  const callButton = $('chatCallBtn');
  $('chatCall').classList.toggle('hidden', !ringing && !inCall);
  $('callAcceptBtn').classList.toggle('hidden', !ringing);
  $('callDeclineBtn').classList.toggle('hidden', !ringing);
  $('callEndBtn').classList.toggle('hidden', !inCall);
  $('callMuteBtn').classList.toggle('hidden', callState !== 'connected');
  $('callMuteBtn').textContent = micMuted ? 'UNMUTE' : 'MUTE';
  callButton.disabled = callState !== 'idle';
  callButton.textContent = callState === 'idle' ? 'CALL' : 'ON CALL';
  $('chatCallStatus').textContent = callState === 'connected'
    ? (micMuted ? 'VOICE ON (MUTED)' : 'VOICE ON')
    : '';
  if (ringing) setCallStatus('Incoming voice call');
  else if (callState === 'calling') setCallStatus('Calling...');
  else if (callState === 'connected') setCallStatus(micMuted ? 'On call (muted)' : 'On call');
}

function sendSignal(data) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ type: 'rtc-signal', data }));
  return true;
}

function closePeer() {
  if (peerConnection) {
    const connection = peerConnection;
    peerConnection = null;
    clearTimeout(connection.reconnectTimer);
    connection.onicecandidate = null;
    connection.ontrack = null;
    connection.onconnectionstatechange = null;
    try { connection.close(); } catch { /* ignore */ }
  }
  pendingOffer = null;
  pendingCandidates = [];
  remoteStream = null;
  try { remoteAudio.srcObject = null; } catch { /* ignore */ }
  if (localStream) {
    for (const track of localStream.getTracks()) {
      try { track.stop(); } catch { /* ignore */ }
    }
    localStream = null;
  }
  micMuted = false;
}

function buildPeer() {
  peerConnection = new RTCPeerConnection(rtcConfig);
  remoteStream = new MediaStream();
  remoteAudio.srcObject = remoteStream;
  const connection = peerConnection;
  connection.ontrack = (event) => {
    remoteStream.addTrack(event.track);
    const promise = remoteAudio.play();
    if (promise && promise.catch) promise.catch(() => {});
  };
  connection.onicecandidate = (event) => {
    if (event.candidate) sendSignal({ kind: 'ice', candidate: event.candidate });
  };
  connection.onconnectionstatechange = () => {
    if (peerConnection !== connection) return;
    const state = connection.connectionState;
    if (state === 'connected') {
      clearTimeout(connection.reconnectTimer);
      connection.reconnectTimer = null;
      if (callState !== 'connected') {
        callState = 'connected';
        updateCallUi();
      }
    } else if (state === 'failed') {
      appendChatMessage({ system: true, text: 'The voice call failed to connect.' });
      endCall(true);
    } else if (state === 'disconnected') {
      // A short network hiccup must not end the call: gather new candidates and
      // only give up when the link is still down after a while.
      if (connection.reconnectTimer) return;
      setCallStatus('Reconnecting the call...');
      try { connection.restartIce(); } catch { /* not supported by this build */ }
      connection.reconnectTimer = setTimeout(() => {
        if (peerConnection === connection && connection.connectionState !== 'connected') {
          endCall(true);
        }
      }, 15000);
    }
  };
  if (localStream) {
    for (const track of localStream.getTracks()) connection.addTrack(track, localStream);
  }
  return connection;
}

async function flushCandidates() {
  const queued = pendingCandidates;
  pendingCandidates = [];
  for (const candidate of queued) {
    try { await peerConnection.addIceCandidate(candidate); } catch { /* stale */ }
  }
}

async function startCall() {
  if (callState !== 'idle' || !socket || socket.readyState !== WebSocket.OPEN) return;
  callPeerId = null;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    appendChatMessage({ system: true, text: 'Microphone unavailable. Allow microphone access to call.' });
    return;
  }
  buildPeer();
  callState = 'calling';
  updateCallUi();
  try {
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    sendSignal({ kind: 'offer', sdp: peerConnection.localDescription });
  } catch {
    appendChatMessage({ system: true, text: 'Could not start the voice call.' });
    endCall(true);
  }
}

async function acceptCall() {
  if (callState !== 'ringing' || !pendingOffer) return;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    appendChatMessage({ system: true, text: 'Microphone unavailable. The call was declined.' });
    sendSignal({ kind: 'hangup' });
    endCall(false);
    return;
  }
  buildPeer();
  try {
    await peerConnection.setRemoteDescription(pendingOffer);
    pendingOffer = null;
    await flushCandidates();
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    sendSignal({ kind: 'answer', sdp: peerConnection.localDescription });
    callState = 'connected';
    updateCallUi();
  } catch {
    sendSignal({ kind: 'hangup' });
    appendChatMessage({ system: true, text: 'Could not answer the voice call.' });
    endCall(false);
  }
}

function endCall(notify) {
  const hadCall = callState !== 'idle' || Boolean(peerConnection);
  if (notify && hadCall) sendSignal({ kind: 'hangup' });
  closePeer();
  callState = 'idle';
  callPeerId = null;
  if (hadCall) updateCallUi();
}

function toggleMute() {
  if (!localStream) return;
  micMuted = !micMuted;
  for (const track of localStream.getAudioTracks()) track.enabled = !micMuted;
  updateCallUi();
}

async function handleSignal(message) {
  const data = message && message.data;
  if (!data || typeof data.kind !== 'string') return;
  switch (data.kind) {
    case 'offer': {
      if (callState === 'connected') {
        sendSignal({ kind: 'busy' });
        return;
      }
      if (callState === 'calling') {
        // Both sides pressed CALL at once. The lower player id keeps its call
        // and the other side drops its own offer and rings instead.
        if (String(playerId) < String(message.from)) {
          sendSignal({ kind: 'busy' });
          return;
        }
        endCall(false);
      }
      callPeerId = message.from;
      pendingOffer = data.sdp;
      pendingCandidates = [];
      callState = 'ringing';
      updateCallUi();
      notify('Voice call', 'Your friend is calling you in Police Chase.');
      return;
    }
    case 'answer':
      if (!peerConnection || callState !== 'calling') return;
      try {
        await peerConnection.setRemoteDescription(data.sdp);
        await flushCandidates();
        callState = 'connected';
        updateCallUi();
      } catch {
        endCall(true);
      }
      return;
    case 'ice':
      if (!data.candidate || callState === 'idle') return;
      if (peerConnection && peerConnection.remoteDescription) {
        try { await peerConnection.addIceCandidate(data.candidate); } catch { /* stale */ }
      } else {
        pendingCandidates.push(data.candidate);
      }
      return;
    case 'hangup':
      if (callState !== 'idle') {
        appendChatMessage({ system: true, text: 'The voice call ended.' });
        endCall(false);
      }
      return;
    case 'busy':
      appendChatMessage({ system: true, text: 'Your friend is already on another call.' });
      endCall(false);
      return;
    default:
      return;
  }
}

$('chatCallBtn').addEventListener('click', startCall);
$('callAcceptBtn').addEventListener('click', acceptCall);
$('callDeclineBtn').addEventListener('click', () => {
  sendSignal({ kind: 'hangup' });
  endCall(false);
});
$('callEndBtn').addEventListener('click', () => endCall(true));
$('callMuteBtn').addEventListener('click', toggleMute);

function resetChat() {
  endCall(false);
  hideChat();
  chatMessages.textContent = '';
  chatInput.value = '';
  unreadChat = 0;
  $('chatToggleBtn').textContent = 'CHAT';
  opponentId = null;
  opponentFriend = null;
  opponentLookupDone = false;
  $('chatFriendLabel').textContent = '';
  $('chatAddFriendBtn').classList.add('hidden');
  updateCallUi();
  renderFriends();
}

// ---------------------------------------------------------------------------
// Persistent friends
// ---------------------------------------------------------------------------
// Every installation has a permanent id, so a short friend code derived from it
// is stable across rooms and restarts. Friends are stored in the game database
// (the same file as the statistics) and recognised when they join a room.
const MAX_FRIEND_NAME = 24;
let friends = [];
let myFriendCode = '';
let opponentId = null;
let opponentFriend = null;
let opponentLookupDone = false;
let friendModalConfirm = null;

function setFriendStatus(text) {
  $('friendStatus').textContent = text || '';
}

function friendRowElement(friend) {
  const row = document.createElement('div');
  row.className = 'friend-row';

  const info = document.createElement('div');
  info.className = 'friend-info';
  const name = document.createElement('span');
  name.className = 'friend-name';
  name.textContent = friend.name;
  const code = document.createElement('span');
  code.className = 'friend-code';
  code.textContent = friend.code;
  info.append(name, code);
  if (friend.playerId && friend.playerId === opponentId) {
    const badge = document.createElement('span');
    badge.className = 'friend-badge';
    badge.textContent = 'IN ROOM';
    info.appendChild(badge);
  }
  // Click to view chat history with this friend\r\n  const clickHandler = () => {\n    renderChatHistory(friend.code, friend.name);\n    $('chatFriendName').textContent = friend.name;\n  };
  info.addEventListener('click', clickHandler);
  // Make the whole row clickable by also attaching to actions\r\n  const actions = document.createElement('div');
  actions.className = 'friend-actions';
  actions.addEventListener('click', (e) => {\n    e.stopPropagation();\n  });

  const actions = document.createElement('div');
  actions.className = 'friend-actions';
  const renameButton = document.createElement('button');
  renameButton.textContent = 'RENAME';
  renameButton.addEventListener('click', () => {
    openFriendNameModal({
      title: 'RENAME FRIEND',
      info: `Currently saved as "${friend.name}".`,
      initial: friend.name,
      confirmLabel: 'SAVE',
      onConfirm: async (value) => {
        await window.gameApi.renameFriend(friend.id, value);
        await refreshFriends();
        if (opponentFriend && opponentFriend.id === friend.id) {
          opponentFriend.name = value;
          $('chatFriendLabel').textContent = value;
        }
        setFriendStatus('Friend renamed.');
      },
    });
  });
  const removeButton = document.createElement('button');
  removeButton.textContent = 'REMOVE';
  removeButton.addEventListener('click', async () => {
    await window.gameApi.deleteFriend(friend.id);
    if (opponentFriend && opponentFriend.id === friend.id) {
      opponentFriend = null;
      $('chatFriendLabel').textContent = '';
      $('chatAddFriendBtn').classList.toggle('hidden', !opponentId);
    }
    await refreshFriends();
    setFriendStatus(`${friend.name} removed from your friends.`);
  });
  actions.append(renameButton, removeButton);
  row.append(info, actions);
  return row;
}

function renderFriends() {
  const list = $('friendsList');
  list.textContent = '';
  if (!friends.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'No friends yet. Add one by code, or press +FRIEND during a room.';
    list.appendChild(empty);
    return;
  }
  for (const friend of friends) list.appendChild(friendRowElement(friend));
}

async function refreshFriends() {
  try {
    friends = await window.gameApi.listFriends();
  } catch {
    friends = [];
  }
  renderFriends();
}

function openFriendNameModal(options) {
  const {
    title = 'ADD FRIEND',
    info = '',
    initial = '',
    confirmLabel = 'ADD FRIEND',
    onConfirm,
  } = options || {};
  $('friendModalTitle').textContent = title;
  $('friendModalInfo').textContent = info;
  $('friendModalInput').value = initial;
  $('friendModalError').textContent = '';
  $('friendModalOk').textContent = confirmLabel;
  friendModalConfirm = onConfirm;
  $('friendModal').classList.remove('hidden');
  $('friendModalInput').focus();
  $('friendModalInput').select();
}

function closeFriendModal() {
  $('friendModal').classList.add('hidden');
  friendModalConfirm = null;
}

$('friendModalCancel').addEventListener('click', closeFriendModal);
$('friendModalOk').addEventListener('click', () => {
  const value = $('friendModalInput').value.trim().replace(/\s+/g, ' ').slice(0, MAX_FRIEND_NAME);
  if (!value) {
    $('friendModalError').textContent = 'Enter a name for your friend.';
    return;
  }
  const action = friendModalConfirm;
  closeFriendModal();
  if (action) action(value);
});
$('friendModalInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('friendModalOk').click();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('friendModal').classList.contains('hidden')) closeFriendModal();
});

async function addFriendByCode() {
  const name = $('friendNameInput').value.trim();
  const code = $('friendCodeInput').value.trim();
  if (!name) {
    setFriendStatus('Enter a name for your friend.');
    return;
  }  // Always include playerId so the code is auto-derived from this installation;  // this makes the friends-panel flow consistent with the chat +FRIEND flow.  const friendData = { name };  if (code) friendData.code = code;  if (playerId) friendData.playerId = playerId;  const saved = await window.gameApi.addFriend(friendData);  if (!saved) {
    setFriendStatus('Enter a valid friend code (at least 4 letters or digits).');
    return;
  }
  $('friendNameInput').value = '';
  $('friendCodeInput').value = '';
  await refreshFriends();
  setFriendStatus(`${saved.name} added to your friends.`);
}

$('addFriendBtn').addEventListener('click', addFriendByCode);
$('friendNameInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') addFriendByCode();
});
$('copyFriendCodeBtn').addEventListener('click', () => {
  if (!myFriendCode) return;
  copyText(myFriendCode);
  $('copyFriendCodeBtn').textContent = 'COPIED!';
  setTimeout(() => { $('copyFriendCodeBtn').textContent = 'COPY'; }, 1500);
});

$('sendChatBtn').addEventListener('click', () => sendLocalChatMessage(myFriendCode, null));

// ---------------------------------------------------------------------------
// Local chat with friends (stored in localStorage per friend code)\r\n// ---------------------------------------------------------------------------
function renderChatHistory(friendCode, friendName) {\n  const chatHistoryDiv = $('chatHistory');\n  const chatMessagesList = $('chatMessagesList');\n  if (!friendCode) {\n    chatHistoryDiv.classList.add('hidden');\n    return;\n  }\n  chatHistoryDiv.classList.remove('hidden');\n  $('chatFriendName').textContent = friendName || 'Friend';\n  const messages = loadChatMessages(friendCode);\n  chatMessagesList.textContent = '';\n  if (!messages.length) {\n    const empty = document.createElement('p');\n    empty.className = 'muted';\n    empty.textContent = 'No chat messages yet.';\n    chatMessagesList.appendChild(empty);\n    return;\n  }\n  // Show newest messages at the bottom\r\n  for (const msg of messages) {\n    const line = document.createElement('div');\n    line.className = 'chat-message-small';\n    const author = document.createElement('span');\n    author.className = 'author';\n    author.textContent = msg.name + ':';\n    const time = document.createElement('span');\n    time.className = 'time';\n    const when = msg.at ? new Date(msg.at) : new Date();\n    time.textContent = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });\n    const text = document.createElement('span');\n    text.className = 'text';\n    text.textContent = msg.text;\n    line.append(author, time, text);\n    chatMessagesList.appendChild(line);\n  }\n  chatMessagesList.scrollTop = chatMessagesList.scrollHeight;\n}\n
function sendLocalChatMessage(friendCode, friendName) {\n  const input = $('newChatInput');\n  const text = input.value.trim();\n  if (!text) return;\n  const at = new Date().toISOString();\n  saveChatMessage(friendCode, friendName, text, at);\n  renderChatHistory(friendCode, friendName);\n  input.value = '';\n}\n
// The room tells us who the other player is; their permanent id is matched
// against the saved friends so their real name replaces the generic label.
function detectOpponent(ids) {
  const list = ids || Object.keys(letters || {});
  const other = list.find((id) => id && id !== playerId);
  updateOpponent(other || null);
}

function updateOpponent(id) {
  if (id === opponentId) return;
  opponentId = id;
  opponentFriend = null;
  opponentLookupDone = false;
  $('chatFriendLabel').textContent = '';
  $('chatAddFriendBtn').classList.toggle('hidden', !id);
  renderFriends();
  if (id) lookupOpponentFriend();
}

async function lookupOpponentFriend() {
  const id = opponentId;
  if (!id || opponentLookupDone) return;
  opponentLookupDone = true;
  try {
    opponentFriend = await window.gameApi.friendForPlayer(id);
  } catch {
    opponentFriend = null;
  }
  if (opponentId !== id) return;
  const known = Boolean(opponentFriend);
  $('chatAddFriendBtn').classList.toggle('hidden', known);
  if (known) {
    $('chatFriendLabel').textContent = opponentFriend.name;
    appendChatMessage({ system: true, text: `${opponentFriend.name} is in this room.` });
  }
  renderFriends();
}

$('chatAddFriendBtn').addEventListener('click', () => {
  if (!opponentId) return;
  const currentLetter = letters[opponentId];
  openFriendNameModal({
    title: 'ADD FRIEND',
    info: currentLetter
      ? `Save player ${currentLetter} so you recognise each other in later rooms.`
      : 'Save this player so you recognise each other in later rooms.',
    initial: '',
    confirmLabel: 'ADD FRIEND',
    onConfirm: async (name) => {
      const saved = await window.gameApi.addFriend({ name, playerId: opponentId });
      if (!saved) {
        appendChatMessage({ system: true, text: 'Could not save that friend.' });
        return;
      }
      opponentFriend = saved;
      $('chatAddFriendBtn').classList.add('hidden');
      $('chatFriendLabel').textContent = saved.name;
      appendChatMessage({ system: true, text: `${saved.name} saved to your friends.` });
      await refreshFriends();
    },
  });
});

function startMusic(audio) {
  const promise = audio.play();
  if (promise && promise.catch) promise.catch(() => {});
  return promise;
}

function setMusicMode(mode) {
  const next = mode === 'game' ? gameplayMusic : menuMusic;
  const previous = musicMode === 'game' ? gameplayMusic : menuMusic;
  // Keep the current position when switching back; only pause the other track.
  if (musicMode !== null && previous !== next) previous.pause();
  musicMode = mode;
  startMusic(next);
}

// Chromium requires a user gesture before audio can start. Keep these
// listeners until playback actually succeeds; a failed first attempt must not
// leave the game silent forever.
function removeUnlockListeners() {
  document.removeEventListener('pointerdown', unlockMusic);
  document.removeEventListener('keydown', unlockMusic);
}
function unlockMusic() {
  if (!musicMode) return;
  const audio = musicMode === 'game' ? gameplayMusic : menuMusic;
  const promise = audio.play();
  if (!promise || !promise.then) {
    removeUnlockListeners();
    return;
  }
  promise.then(removeUnlockListeners).catch(() => {});
}
document.addEventListener('pointerdown', unlockMusic);
document.addEventListener('keydown', unlockMusic);

function pickVariationIndex(library, category, forcedIndex) {
  if (library.length === 0) return -1;
  if (library.length === 1) return 0;
  if (Number.isInteger(forcedIndex) && forcedIndex >= 0 && forcedIndex < library.length) return forcedIndex;
  let index = lastSoundIndex[category];
  while (index === lastSoundIndex[category]) index = Math.floor(Math.random() * library.length);
  return index;
}

function playSoundEffect(category, forcedIndex) {
  const library = category === 'collision' ? COLLISION_SOUNDS : CAPTURE_SOUNDS;
  const index = pickVariationIndex(library, category, forcedIndex);
  if (index < 0) return;
  lastSoundIndex[category] = index;
  const variation = library[index];
  const audio = new Audio(variation.file);
  audio.preload = 'auto';
  audio.volume = storedVolume(VOLUME_KEYS.sfx, 85) / 100;
  audio.playbackRate = variation.rate;
  const seekToVariation = () => {
    try { audio.currentTime = variation.start; } catch { /* metadata not ready yet */ }
  };
  seekToVariation();
  audio.addEventListener('loadedmetadata', seekToVariation, { once: true });
  activeEffects.add(audio);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    activeEffects.delete(audio);
    try { audio.pause(); audio.src = ''; } catch { /* ignore */ }
  };
  audio.addEventListener('ended', finish);
  audio.addEventListener('error', finish);
  setTimeout(finish, (variation.duration / variation.rate) * 1000 + 120);
  const promise = audio.play();
  if (promise && promise.catch) promise.catch(finish);
}

function playResultSound(message) {
  const key = `${message.matchId || ''}:${message.reason || ''}:${message.loserId || ''}`;
  // One result message is one sound event, even though both clients receive it.
  if (lastEffectKey === key) return;
  lastEffectKey = key;
  const kind = message.sound && message.sound.kind;
  if (kind !== 'collision' && kind !== 'capture') return;
  playSoundEffect(kind, message.sound.index);
}

function resizeCanvas() {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  localPosition = null;
}

function clampToBoard(px, py) {
  // Same normalized bounds (and ball radius) used by the authoritative server.
  const radius = roomConfig.ballRadius;
  const x = Math.min(1 - radius, Math.max(radius, px / canvas.width));
  const y = Math.min(1 - radius, Math.max(radius, py / canvas.height));
  return { x: x * canvas.width, y: y * canvas.height };
}

window.addEventListener('resize', resizeCanvas);
resizeCanvas();

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  document.execCommand('copy');
  document.body.removeChild(area);
}

function showLetterPrompt({ title = 'CHOOSE YOUR LETTER', message = '', initial = '', onConfirm }) {
  $('letterTitle').textContent = title;
  $('letterMessage').textContent = message;
  $('letterInput').value = initial || '';
  $('letterError').textContent = '';
  $('letterModal').classList.remove('hidden');
  $('letterInput').focus();
  $('letterOk').onclick = () => {
    const letter = $('letterInput').value.trim().toUpperCase();
    if (!/^[A-Z]$/.test(letter)) {
      $('letterError').textContent = 'Enter exactly one letter from A to Z.';
      return;
    }
    $('letterModal').classList.add('hidden');
    desiredLetter = letter;
    drawBallPreview();
    onConfirm(letter);
  };
  $('letterCancel').onclick = () => $('letterModal').classList.add('hidden');
}

$('letterInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('letterOk').click();
});

$('createBtn').addEventListener('click', () => {
  showError('');
  showLetterPrompt({
    message: 'Your ball will display this letter. It stays with you when roles switch.',
    initial: desiredLetter,
    onConfirm: () => {
      // First step only: reveal the host controls. The room is not created
      // until START ROOM is pressed, so the drawn map is included in it.
      manualDisconnect = false;
      isHost = true;
      $('hostSetup').classList.remove('hidden');
      $('joinPanel').classList.add('hidden');
      $('hostPanel').classList.add('hidden');
      updateSetupStatus();
      $('startRoomBtn').focus();
    },
  });
});

$('practiceBtn').addEventListener('click', () => {
  showError('');
  showLetterPrompt({
    message: 'Practice against the bot. Your ball will display this letter.',
    initial: desiredLetter,
    onConfirm: () => startPractice(),
  });
});

// Practice uses the same local room server without a Cloudflare tunnel, so the
// bot can be played offline and immediately.
async function startPractice() {
  const roundSeconds = Number($('duration').value);
  if (!Number.isInteger(roundSeconds) || roundSeconds < 1 || roundSeconds > 3600) {
    showError('Duration must be a whole number from 1 to 3600 seconds.');
    return;
  }
  const settings = {
    roundSeconds,
    ballRadius: radiusFromControls(),
    map: roomMapData(),
    aspect: canvas.width / canvas.height,
  };
  manualDisconnect = false;
  practiceMode = true;
  isHost = false;
  $('hostSetup').classList.add('hidden');
  $('hostPanel').classList.add('hidden');
  $('joinPanel').classList.add('hidden');
  $('joinStatus').textContent = 'Starting practice against the bot...';
  try {
    const result = await window.gameApi.createPracticeRoom(settings);
    baseSocketUrl = result.localWebsocketUrl;
    await openSocket(baseSocketUrl);
  } catch (error) {
    practiceMode = false;
    $('joinStatus').textContent = '';
    showError(`Could not start practice: ${error.message || error}`);
  }
}

$('startRoomBtn').addEventListener('click', createRoomWithSettings);

async function createRoomWithSettings() {
  const roundSeconds = Number($('duration').value);
  if (!Number.isInteger(roundSeconds) || roundSeconds < 1 || roundSeconds > 3600) {
    showError('Duration must be a whole number from 1 to 3600 seconds.');
    return;
  }
  const settings = {
    roundSeconds,
    ballRadius: radiusFromControls(),
    map: roomMapData(),
    aspect: canvas.width / canvas.height,
  };
  manualDisconnect = false;
  isHost = true;
  $('hostSetup').classList.remove('hidden');
  $('hostPanel').classList.remove('hidden');
  $('joinPanel').classList.add('hidden');
  $('hostStatus').textContent = 'Starting server and Cloudflare tunnel...';
  $('setupStatus').textContent =
    `Starting room: ${roundSeconds}s, ${settings.ballRadius.toFixed(3)} radius, `
    + `${settings.map.barriers.length} barrier(s).`;
  $('startRoomBtn').disabled = true;
  try {
    const result = await window.gameApi.createRoom(settings);
    $('inviteLink').value = result.link;
    $('hostStatus').textContent = `Room ${result.roomId} ready. Waiting for Player 2...`;
    baseSocketUrl = result.localWebsocketUrl || result.websocketUrl;
    await openSocket(baseSocketUrl);
  } catch (error) {
    $('hostStatus').textContent = '';
    showError(`Could not create room: ${error.message || error}`);
  } finally {
    $('startRoomBtn').disabled = false;
  }
}

$('copyBtn').addEventListener('click', () => {
  const link = $('inviteLink').value;
  if (!link) return;
  copyText(link);
  $('copyBtn').textContent = 'COPIED!';
  setTimeout(() => { $('copyBtn').textContent = 'COPY'; }, 1500);
});

$('joinBtn').addEventListener('click', () => {
  showError('');
  showLetterPrompt({
    message: 'Your ball will display this letter. It stays with you when roles switch.',
    initial: desiredLetter,
    onConfirm: () => {
      manualDisconnect = false;
      isHost = false;
      $('hostSetup').classList.add('hidden');
      $('joinPanel').classList.remove('hidden');
      $('hostPanel').classList.add('hidden');
      $('inviteInput').focus();
    },
  });
});

async function connect(link) {
  showError('');
  $('joinStatus').textContent = 'Connecting...';
  try {
    if (!playerId) playerId = await window.gameApi.getPlayerId();
    const details = await window.gameApi.parseInvite(link);
    baseSocketUrl = details.websocketUrl;
    await openSocket(baseSocketUrl);
  } catch (error) {
    $('joinStatus').textContent = '';
    showError(`Invalid invitation: ${error.message || error}`);
  }
}

$('connectBtn').addEventListener('click', () => connect($('inviteInput').value));
window.gameApi.onDeepLink((link) => {
  $('inviteInput').value = link;
  showLetterPrompt({
    message: 'Choose the letter for your ball before joining this room.',
    initial: desiredLetter,
    onConfirm: () => {
      isHost = false;
      $('hostSetup').classList.add('hidden');
      $('joinPanel').classList.remove('hidden');
      $('hostPanel').classList.add('hidden');
      connect(link);
    },
  });
});
window.gameApi.onLog((text) => {
  if (!$('hostPanel').classList.contains('hidden')) $('hostStatus').textContent = text;
});

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (!manualDisconnect && baseSocketUrl) openSocket(baseSocketUrl);
  }, 2000);
}

async function openSocket(url) {
  manualDisconnect = false;
  clearTimeout(reconnectTimer);
  if (!playerId) playerId = await window.gameApi.getPlayerId();
  if (socket) {
    try {
      socket.onclose = null;
      socket.close();
    } catch { /* ignore */ }
  }
  const target = new URL(url);
  target.searchParams.set('player', playerId);
  socket = new WebSocket(target.toString());
  $('connection').textContent = 'Connecting';

  socket.onopen = () => {
    $('connection').textContent = 'Connected';
    showChat();
    if (isHost) {
      $('hostStatus').textContent = 'Connected. Waiting for Player 2...';
    } else {
      $('joinStatus').textContent = 'Connected. Waiting for the other player...';
      setScreen('game');
    }
  };

  socket.onmessage = (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    handleMessage(message);
  };

  socket.onclose = () => {
    $('connection').textContent = 'Disconnected';
    endCall(false);
    if (isHost) $('hostStatus').textContent = 'Connection lost. Reconnecting...';
    if (!manualDisconnect) scheduleReconnect();
  };

  socket.onerror = () => {
    $('connection').textContent = 'Connection error';
  };
}

function leaveRoom() {
  const leaving = socket;
  endCall(true);
  manualDisconnect = true;
  clearTimeout(reconnectTimer);
  if (leaving) {
    leaving.onclose = null;
    if (leaving.readyState === WebSocket.OPEN) {
      // The server marks this player as deliberately gone instead of ending
      // the round for the person who remains in the room.
      leaving.send(JSON.stringify({ type: 'leave' }));
      setTimeout(() => { try { leaving.close(); } catch { /* ignore */ } }, 20);
    } else {
      try { leaving.close(); } catch { /* ignore */ }
    }
  }
  socket = null;
  baseSocketUrl = null;
  running = false;
  localPosition = null;
  authoritative = new Map();
  roles = {};
  letters = {};
  myRole = null;
  matchId = null;
  lastEffectKey = null;
  $('winner').classList.add('hidden');
  $('connection').textContent = 'Disconnected';
  $('hostStatus').textContent = '';
  $('joinStatus').textContent = '';
  setMusicMode('menu');
  setScreen('lobby');
  showError('');
  practiceMode = false;
  matchScores = {};
  $('matchScore').textContent = '';
  resetChat();
}

$('leaveBtn').addEventListener('click', leaveRoom);

// BACK TO MENU while the room is still waiting for the second player: closes
// the room, stops the tunnel and returns to a clean lobby.
async function backToMenu() {
  closeSettings();
  leaveRoom();
  try { await window.gameApi.closeRoom(); } catch { /* ignore */ }
  $('hostSetup').classList.add('hidden');
  $('hostPanel').classList.add('hidden');
  $('joinPanel').classList.add('hidden');
  $('inviteLink').value = '';
  $('startRoomBtn').disabled = false;
  $('hostStatus').textContent = '';
}

$('backBtn').addEventListener('click', backToMenu);

function handleMessage(message) {
  // Messages already queued when RETURN TO MENU closes the socket must not
  // put the app back into game state.
  if (!socket) return;
  switch (message.type) {
    case 'welcome':
      playerId = message.playerId;
      myRole = message.role;
      applyConfig(message.config);
      letters = message.letters || letters;
      renderLetters();
      detectOpponent();
      $('role').textContent = myRole === 'police' ? 'POLICE (blue)' : 'CRIMINAL (red)';
      // The letter is chosen before joining and confirmed by the server here.
      if (desiredLetter && socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'letter', letter: desiredLetter }));
      }
      break;
    case 'room_config':
      applyConfig(message.config);
      break;
    case 'letters':
      letters = message.letters || {};
      renderLetters();
      detectOpponent();
      break;
    case 'chat':
      appendChatMessage(message);
      break;
    case 'rtc-signal':
      handleSignal(message);
      break;
    case 'letter_error': {
      showError(message.message || 'That letter was not accepted.');
      showLetterPrompt({
        title: 'LETTER NOT ACCEPTED',
        message: message.message || 'Choose another letter.',
        initial: desiredLetter,
        onConfirm: () => {
          showError('');
          if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'letter', letter: desiredLetter }));
          }
        },
      });
      break;
    }
    case 'notice':
      showError(message.message || '');
      break;
    case 'round_start':
      setScreen('game');
      setMusicMode('game');
      localPosition = null;
      lastEffectKey = null;
      roles = message.roles || {};
      myRole = roles[playerId] || myRole;
      $('role').textContent = myRole === 'police' ? 'POLICE (blue)' : 'CRIMINAL (red)';
      matchId = message.matchId;
      $('winner').classList.add('hidden');
      break;
    case 'state':
      timeLeft = message.timeLeft;
      running = message.running;
      matchId = message.matchId || matchId;
      if (message.roundSeconds) roomConfig.roundSeconds = message.roundSeconds;
      if (message.ballRadius) roomConfig.ballRadius = message.ballRadius;
      letters = message.letters || letters;
      renderLetters();
      // Rebuild from the authoritative list so a player who leaves is not
      // drawn as a stale ball on the remaining player's screen.
      roles = {};
      authoritative = new Map();
      for (const player of message.players) {
        roles[player.id] = player.role;
        authoritative.set(player.id, { x: player.x, y: player.y });
      }
      detectOpponent(message.players.map((player) => player.id));
      matchScores = message.scores || {};
      renderMatchScore(message.round);
      if (message.players.find((player) => player.id === playerId)) {
        myRole = roles[playerId];
        $('role').textContent = myRole === 'police' ? 'POLICE (blue)' : 'CRIMINAL (red)';
      }
      break;
    case 'status':
      $('connection').textContent = `${message.connected}/${message.total} connected`;
      if (isHost && message.connected < 2) {
        $('hostStatus').textContent = 'Connected. Waiting for Player 2...';
      }
      break;
    case 'result': {
      playResultSound(message);
      setMusicMode('menu');
      matchScores = message.scores || matchScores;
      renderMatchScore(message.round);
      const myCurrentRole = (message.roles && message.roles[playerId]) || myRole;
      $('winner').textContent =
        (message.winner === myCurrentRole ? 'YOU WIN' : 'YOU LOSE') +
        ` - ${message.winner.toUpperCase()}`;
      $('winner').classList.remove('hidden');
      if (message.matchId && !recordedMatches.has(message.matchId)) {
        recordedMatches.add(message.matchId);
        if (message.practice || practiceMode) break;
        window.gameApi.recordResult({
          matchId: message.matchId,
          winnerId: message.winnerId,
          role: myCurrentRole,
          roomId: message.roomId,
          playedAt: message.playedAt,
        }).then(refreshStats);
      }
      break;
    }
    default:
      break;
  }
}

// Pointer updates are batched to at most one message every POINTER_INTERVAL ms.
// The server is authoritative but does not need hundreds of packets per second,
// which used to flood the Cloudflare tunnel on fast mouse movement.
const POINTER_INTERVAL = 33;
let pendingPointer = null;
let pointerTimer = null;

function flushPointer() {
  pointerTimer = null;
  if (!pendingPointer) return;
  const position = pendingPointer;
  pendingPointer = null;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: 'position', x: position.x, y: position.y }));
}

function reportPointer(event) {
  if (!socket || socket.readyState !== WebSocket.OPEN || !myRole) return;
  const rect = canvas.getBoundingClientRect();
  const point = clampToBoard(event.clientX - rect.left, event.clientY - rect.top);
  // clampToBoard returns pixels; draw() expects normalized coordinates, so keep
  // the local prediction and the network message in the same normalized units.
  const normalized = { x: point.x / canvas.width, y: point.y / canvas.height };
  localPosition = normalized;
  pendingPointer = normalized;
  if (!pointerTimer) pointerTimer = setTimeout(flushPointer, POINTER_INTERVAL);
}

canvas.addEventListener('pointermove', reportPointer);

// ---------------------------------------------------------------------------
// Host-only room settings: ball size, map selection and the map editor.
// ---------------------------------------------------------------------------
const RADIUS_PRESETS = { small: 0.02, medium: 0.028, large: 0.038 };

function radiusFromControls() {
  const size = $('ballSize').value;
  if (size === 'custom') return Number($('customSize').value) / 1000;
  return RADIUS_PRESETS[size] || 0.028;
}

function drawBallPreview() {
  const preview = $('ballPreview');
  const previewCtx = preview.getContext('2d');
  previewCtx.fillStyle = '#000';
  previewCtx.fillRect(0, 0, preview.width, preview.height);
  const radiusPx = Math.max(3, radiusFromControls() * preview.height * 2.2);
  drawBall(previewCtx, preview.width / 2, preview.height / 2, radiusPx, '#1565ff', desiredLetter);
}

function loadBackgroundImage(dataUrl) {
  if (!dataUrl) {
    backgroundImageElement = null;
    return;
  }
  const image = new Image();
  image.onload = () => { backgroundImageElement = image; };
  image.onerror = () => { backgroundImageElement = null; };
  image.src = dataUrl;
}

function loadEditorBackgroundImage(dataUrl) {
  if (!dataUrl) {
    editorBackgroundImageElement = null;
    return;
  }
  const image = new Image();
  image.onload = () => { editorBackgroundImageElement = image; };
  image.onerror = () => { editorBackgroundImageElement = null; };
  image.src = dataUrl;
}

function drawBackgroundImage(target, image, width, height) {
  target.fillStyle = '#000';
  target.fillRect(0, 0, width, height);
  if (!image || !image.complete || !image.naturalWidth) return;
  // Contain: keep the image proportions and letterbox any extra space.
  const imageRatio = image.naturalWidth / image.naturalHeight;
  const boardRatio = width / height;
  let drawWidth = width;
  let drawHeight = height;
  if (imageRatio > boardRatio) drawHeight = width / imageRatio;
  else drawWidth = height * imageRatio;
  target.drawImage(image, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
}

async function compressBackgroundFile(file) {
  if (!file || !/^image\/(png|jpeg)$/.test(file.type)) {
    throw new Error('Choose a PNG or JPG image.');
  }
  const bitmap = await createImageBitmap(file);
  const sourceWidth = bitmap.width;
  const sourceHeight = bitmap.height;
  let scale = Math.min(1, 1600 / sourceWidth, 900 / sourceHeight);
  let dataUrl = '';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sourceWidth * scale));
    c.height = Math.max(1, Math.round(sourceHeight * scale));
    const cctx = c.getContext('2d');
    cctx.fillStyle = '#000';
    cctx.fillRect(0, 0, c.width, c.height);
    cctx.drawImage(bitmap, 0, 0, c.width, c.height);
    const quality = 0.82 - attempt * 0.1;
    dataUrl = c.toDataURL('image/jpeg', quality);
    if (dataUrl.length <= 700000) break;
    scale *= 0.8;
  }
  bitmap.close();
  if (dataUrl.length > 700000) throw new Error('The image is still too large after compression.');
  return dataUrl;
}

function updateBackgroundPreview() {
  const preview = $('backgroundPreview');
  const remove = $('removeBackgroundBtn');
  const status = $('backgroundStatus');
  if (selectedBackground) {
    preview.src = selectedBackground;
    preview.classList.remove('hidden');
    remove.classList.remove('hidden');
    status.textContent = 'Custom background selected. It is shared with the other player.';
  } else {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
    remove.classList.add('hidden');
    status.textContent = '';
  }
}

function updateEditorBackgroundPreview() {
  const preview = $('editorBackgroundPreview');
  const remove = $('removeEditorBackgroundBtn');
  if (editorMap.backgroundImage) {
    preview.src = editorMap.backgroundImage;
    preview.classList.remove('hidden');
    remove.classList.remove('hidden');
  } else {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
    remove.classList.add('hidden');
  }
  loadEditorBackgroundImage(editorMap.backgroundImage);
}

function selectBackgroundFromMap() {
  const data = currentMapData();
  selectedBackground = data.backgroundImage || null;
  loadBackgroundImage(selectedBackground);
  updateBackgroundPreview();
}

function roomMapData() {
  const data = currentMapData();
  if (selectedBackground) data.backgroundImage = selectedBackground;
  else delete data.backgroundImage;
  return data;
}

$('backgroundFile').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    selectedBackground = await compressBackgroundFile(file);
    showError('');
    loadBackgroundImage(selectedBackground);
    updateBackgroundPreview();
    updateSetupStatus();
    if ($('mapSelect').value === '__draft__' && draftMap) {
      draftMap.backgroundImage = selectedBackground;
    }
  } catch (error) {
    showError(`Could not use that image: ${error.message || error}`);
    event.target.value = '';
  }
});

$('removeBackgroundBtn').addEventListener('click', () => {
  selectedBackground = null;
  loadBackgroundImage(null);
  updateBackgroundPreview();
  if ($('mapSelect').value === '__draft__' && draftMap) delete draftMap.backgroundImage;
});

$('editorBackgroundFile').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    editorMap.backgroundImage = await compressBackgroundFile(file);
    updateEditorBackgroundPreview();
    drawEditor();
  } catch (error) {
    $('editorStatus').textContent = `Could not use that image: ${error.message || error}`;
    event.target.value = '';
  }
});

$('removeEditorBackgroundBtn').addEventListener('click', () => {
  delete editorMap.backgroundImage;
  updateEditorBackgroundPreview();
  drawEditor();
});

function updateSizeControls() {
  const custom = $('ballSize').value === 'custom';
  $('customSizeRow').classList.toggle('hidden', !custom);
  $('customSizeValue').textContent = $('customSize').value;
  drawBallPreview();
}

$('ballSize').addEventListener('change', updateSizeControls);
$('customSize').addEventListener('input', updateSizeControls);
$('duration').addEventListener('input', updateSetupStatus);

function updateSetupStatus() {
  const element = $('setupStatus');
  if (!element) return;
  const data = currentMapData();
  const count = (data.barriers || []).length;
  element.textContent = `Current selection: ${$('duration').value}s, `
    + `${count} danger barrier(s). Press START ROOM to fix these settings.`;
}

async function refreshMapSelect(selected) {
  cachedMaps = await window.gameApi.listMaps();
  const select = $('mapSelect');
  const previous = selected || select.value || '__none__';
  select.textContent = '';
  const addOption = (value, label) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  };
  addOption('__none__', 'No barriers (empty map)');
  if (draftMap) addOption('__draft__', 'Current draft');
  for (const map of cachedMaps) addOption(map.id, map.name);
  const stillExists = previous === '__none__'
    || (previous === '__draft__' && draftMap)
    || cachedMaps.some((map) => map.id === previous);
  select.value = stillExists ? previous : '__none__';
  updateSetupStatus();
}

$('mapSelect').addEventListener('change', () => {
  selectBackgroundFromMap();
  updateSetupStatus();
});

function currentMapData() {
  const selected = $('mapSelect').value;
  if (selected === '__draft__' && draftMap) return clone(draftMap);
  if (selected === '__none__') return { barriers: [] };
  const map = cachedMaps.find((candidate) => candidate.id === selected);
  return map ? clone(map.data) : { barriers: [] };
}

function segmentDistanceSquared(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lengthSquared = abx * abx + aby * aby;
  let t = 0;
  if (lengthSquared > 0) {
    t = Math.min(1, Math.max(0, ((px - ax) * abx + (py - ay) * aby) / lengthSquared));
  }
  return (px - ax - t * abx) ** 2 + (py - ay - t * aby) ** 2;
}

function barrierHit(barrier, point) {
  const limitSquared = (editorThickness / 2 + 0.008) ** 2;
  const px = point.x * editorCanvas.width;
  const py = point.y * editorCanvas.height;
  const hits = (ax, ay, bx, by) => segmentDistanceSquared(
    px, py,
    ax * editorCanvas.width, ay * editorCanvas.height,
    bx * editorCanvas.width, by * editorCanvas.height,
  ) <= limitSquared;
  if (barrier.type === 'freehand' && Array.isArray(barrier.points)) {
    for (let i = 1; i < barrier.points.length; i += 1) {
      if (hits(barrier.points[i - 1].x, barrier.points[i - 1].y, barrier.points[i].x, barrier.points[i].y)) return true;
    }
  } else if (barrier.type === 'rect') {
    const x1 = barrier.x;
    const y1 = barrier.y;
    const x2 = barrier.x + barrier.w;
    const y2 = barrier.y + barrier.h;
    return hits(x1, y1, x2, y1) || hits(x2, y1, x2, y2)
      || hits(x2, y2, x1, y2) || hits(x1, y2, x1, y1);
  }
  return false;
}

function editorPoint(event) {
  const rect = editorCanvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}

function drawEditor() {
  drawBackgroundImage(editorCtx, editorBackgroundImageElement, editorCanvas.width, editorCanvas.height);
  const barriers = drawingBarrier
    ? [...editorMap.barriers, drawingBarrier]
    : editorMap.barriers;
  drawBarriers(editorCtx, barriers, editorCanvas.width, editorCanvas.height, editorSelection);
}

function pushEditorUndo() {
  editorUndo.push(clone(editorMap.barriers));
  if (editorUndo.length > 100) editorUndo.shift();
  editorRedo = [];
}

function setEditorTool(tool) {
  editorTool = tool;
  document.querySelectorAll('#mapEditor .tool').forEach((button) => {
    button.classList.toggle('active', button.dataset.tool === tool);
  });
}

async function refreshSavedMapList(selected) {
  cachedMaps = await window.gameApi.listMaps();
  const select = $('savedMaps');
  const previous = selected || select.value;
  select.textContent = '';
  for (const map of cachedMaps) {
    const option = document.createElement('option');
    option.value = map.id;
    option.textContent = map.name;
    select.appendChild(option);
  }
  if (previous && cachedMaps.some((map) => map.id === previous)) select.value = previous;
}

editorCanvas.addEventListener('pointerdown', (event) => {
  const point = editorPoint(event);
  if (editorTool === 'select') {
    editorSelection = -1;
    for (let i = editorMap.barriers.length - 1; i >= 0; i -= 1) {
      if (barrierHit(editorMap.barriers[i], point)) {
        editorSelection = i;
        break;
      }
    }
    drawEditor();
    return;
  }
  pushEditorUndo();
  if (editorTool === 'freehand') {
    drawingBarrier = { type: 'freehand', points: [point], thickness: editorThickness };
  } else {
    drawingBarrier = {
      type: 'rect', x: point.x, y: point.y, w: 0, h: 0,
      startX: point.x, startY: point.y, thickness: editorThickness,
    };
  }
  editorCanvas.setPointerCapture(event.pointerId);
});

editorCanvas.addEventListener('pointermove', (event) => {
  if (!drawingBarrier) return;
  const point = editorPoint(event);
  if (drawingBarrier.type === 'freehand') {
    const points = drawingBarrier.points;
    const last = points[points.length - 1];
    if (Math.hypot(point.x - last.x, point.y - last.y) >= 0.002) points.push(point);
  } else {
    drawingBarrier.x = Math.min(drawingBarrier.startX, point.x);
    drawingBarrier.y = Math.min(drawingBarrier.startY, point.y);
    drawingBarrier.w = Math.abs(point.x - drawingBarrier.startX);
    drawingBarrier.h = Math.abs(point.y - drawingBarrier.startY);
  }
  drawEditor();
});

editorCanvas.addEventListener('pointerup', () => {
  if (!drawingBarrier) return;
  const valid = drawingBarrier.type === 'freehand'
    ? drawingBarrier.points.length >= 2
    : drawingBarrier.w >= 0.002 && drawingBarrier.h >= 0.002;
  if (valid) {
    if (drawingBarrier.type === 'rect') {
      delete drawingBarrier.startX;
      delete drawingBarrier.startY;
    }
    editorMap.barriers.push(drawingBarrier);
    editorSelection = editorMap.barriers.length - 1;
    $('editorStatus').textContent = `Barrier ${editorSelection + 1} added.`;
  } else {
    editorUndo.pop();
  }
  drawingBarrier = null;
  drawEditor();
});

document.querySelectorAll('#mapEditor .tool').forEach((button) => {
  button.addEventListener('click', () => setEditorTool(button.dataset.tool));
});

$('thickness').addEventListener('input', () => {
  editorThickness = Number($('thickness').value) / 1000;
  $('thicknessValue').textContent = $('thickness').value;
});

$('undoBtn').addEventListener('click', () => {
  if (!editorUndo.length) return;
  editorRedo.push(clone(editorMap.barriers));
  editorMap.barriers = editorUndo.pop();
  editorSelection = -1;
  drawEditor();
});

$('redoBtn').addEventListener('click', () => {
  if (!editorRedo.length) return;
  editorUndo.push(clone(editorMap.barriers));
  editorMap.barriers = editorRedo.pop();
  editorSelection = -1;
  drawEditor();
});

$('deleteBarrierBtn').addEventListener('click', () => {
  if (editorSelection < 0 || !editorMap.barriers[editorSelection]) {
    $('editorStatus').textContent = 'Use SELECT and click a barrier first.';
    return;
  }
  pushEditorUndo();
  editorMap.barriers.splice(editorSelection, 1);
  editorSelection = -1;
  drawEditor();
});

$('clearMapBtn').addEventListener('click', () => {
  if (!editorMap.barriers.length) return;
  pushEditorUndo();
  editorMap.barriers = [];
  editorSelection = -1;
  drawEditor();
});

$('openEditorBtn').addEventListener('click', async () => {
  const data = roomMapData();
  editorMap = clone({ barriers: data.barriers || [], backgroundImage: data.backgroundImage || null });
  editorUndo = [];
  editorRedo = [];
  editorSelection = -1;
  const selected = $('mapSelect').value;
  const saved = cachedMaps.find((map) => map.id === selected);
  $('mapName').value = saved ? saved.name : '';
  await refreshSavedMapList();
  setEditorTool('freehand');
  updateEditorBackgroundPreview();
  $('mapEditor').classList.remove('hidden');
  drawEditor();
  $('editorStatus').textContent = editorMap.barriers.length
    ? `Loaded ${editorMap.barriers.length} barrier(s).`
    : 'Drag on the canvas to draw a danger barrier.';
});

$('saveMapBtn').addEventListener('click', async () => {
  const name = $('mapName').value.trim();
  if (!name) {
    $('editorStatus').textContent = 'Enter a map name before saving.';
    return;
  }
  const id = await window.gameApi.saveMap({ name, data: clone(editorMap) });
  await refreshMapSelect(id);
  await refreshSavedMapList(id);
  $('mapSelect').value = id;
  selectBackgroundFromMap();
  $('editorStatus').textContent = `Saved "${name}".`;
});

$('loadMapBtn').addEventListener('click', () => {
  const id = $('savedMaps').value;
  const map = cachedMaps.find((candidate) => candidate.id === id);
  if (!map) {
    $('editorStatus').textContent = 'No saved map selected.';
    return;
  }
  pushEditorUndo();
  editorMap = clone({
    barriers: (map.data && map.data.barriers) || [],
    backgroundImage: (map.data && map.data.backgroundImage) || null,
  });
  editorSelection = -1;
  $('mapName').value = map.name;
  updateEditorBackgroundPreview();
  drawEditor();
  $('editorStatus').textContent = `Loaded "${map.name}".`;
});

$('renameMapBtn').addEventListener('click', async () => {
  const id = $('savedMaps').value;
  const name = $('mapName').value.trim();
  if (!id || !name) {
    $('editorStatus').textContent = 'Choose a saved map and enter its new name.';
    return;
  }
  const renamed = await window.gameApi.renameMap(id, name);
  await refreshMapSelect();
  await refreshSavedMapList(id);
  selectBackgroundFromMap();
  $('editorStatus').textContent = renamed ? 'Map renamed.' : 'Could not rename map.';
});

$('deleteMapBtn').addEventListener('click', async () => {
  const id = $('savedMaps').value;
  if (!id) {
    $('editorStatus').textContent = 'No saved map selected.';
    return;
  }
  await window.gameApi.deleteMap(id);
  if ($('mapSelect').value === id) {
    await refreshMapSelect();
    selectBackgroundFromMap();
  }
  await refreshSavedMapList();
  $('editorStatus').textContent = 'Saved map deleted.';
});

$('closeEditorBtn').addEventListener('click', async () => {
  const selected = $('mapSelect').value;
  const saved = cachedMaps.find((map) => map.id === selected);
  const unchanged = saved
    && JSON.stringify(saved.data && saved.data.barriers) === JSON.stringify(editorMap.barriers)
    && (saved.data && saved.data.backgroundImage || null) === (editorMap.backgroundImage || null);
  if (!unchanged) {
    draftMap = clone(editorMap);
    selectedBackground = editorMap.backgroundImage || null;
    await refreshMapSelect('__draft__');
    loadBackgroundImage(selectedBackground);
    updateBackgroundPreview();
  }
  $('mapEditor').classList.add('hidden');
});

$('backupBtn').addEventListener('click', async () => {
  if (await window.gameApi.backupStats()) showError('Statistics backed up.');
});
$('restoreBtn').addEventListener('click', async () => {
  if (await window.gameApi.restoreStats()) {
    await refreshStats();
    showError('Statistics restored.');
  }
});

function drawBarriers(target, barriers, width, height, highlight = -1) {
  if (!Array.isArray(barriers)) return;
  for (let index = 0; index < barriers.length; index += 1) {
    const barrier = barriers[index];
    if (!barrier) continue;
    const thickness = Number(barrier.thickness) || 0.006;
    target.lineWidth = Math.max(1, thickness * Math.min(width, height));
    target.lineJoin = 'round';
    target.lineCap = 'round';
    target.strokeStyle = highlight === index ? '#ffffff' : '#ffb000';
    target.beginPath();
    if (barrier.type === 'freehand' && Array.isArray(barrier.points)) {
      barrier.points.forEach((point, pointIndex) => {
        const px = point.x * width;
        const py = point.y * height;
        if (pointIndex === 0) target.moveTo(px, py);
        else target.lineTo(px, py);
      });
    } else if (barrier.type === 'rect') {
      const x = barrier.x * width;
      const y = barrier.y * height;
      const w = barrier.w * width;
      const h = barrier.h * height;
      target.rect(x, y, w, h);
    }
    target.stroke();
  }
}

function drawBall(target, px, py, radiusPx, color, letter) {
  target.beginPath();
  target.arc(px, py, radiusPx, 0, Math.PI * 2);
  target.fillStyle = color;
  target.fill();
  if (letter) {
    // The letter scales with the ball; there is no separate letter setting.
    target.font = `bold ${Math.max(9, radiusPx * 0.95)}px Consolas, monospace`;
    target.fillStyle = '#fff';
    target.textAlign = 'center';
    target.textBaseline = 'middle';
    target.fillText(letter, px, py + 1);
  }
}

function draw() {
  const width = canvas.width;
  const height = canvas.height;
  drawBackgroundImage(ctx, backgroundImageElement, width, height);

  drawBarriers(ctx, roomConfig.map && roomConfig.map.barriers, width, height);
  const radius = Math.min(width, height) * roomConfig.ballRadius;
  for (const [id, position] of authoritative) {
    // Our own ball is drawn from the latest local pointer event, so it never
    // trails behind the mouse. Other players are drawn at their exact
    // authoritative positions with no step-by-step interpolation.
    const current = id === playerId && localPosition ? localPosition : position;
    const px = current.x * width;
    const py = current.y * height;
    drawBall(
      ctx, px, py, radius,
      roles[id] === 'police' ? '#1565ff' : '#ff2222',
      letters[id],
    );
  }

  $('timer').textContent = String(Math.ceil(timeLeft));
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

(async () => {
  try {
    rtcConfig = await window.gameApi.getRtcConfig();
  } catch { /* keep the built-in STUN servers */ }
  applyVolumes();
  setMusicMode('menu');
  playerId = await window.gameApi.getPlayerId();
  await refreshStats();
  updateSizeControls();
  await refreshMapSelect();
  selectBackgroundFromMap();
  myFriendCode = await window.gameApi.getFriendCode();
  $('myFriendCode').textContent = myFriendCode;
  await refreshFriends();
})();
