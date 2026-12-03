const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const { normalizeRoomConfig, pickSoundIndex, ROUND_SECONDS } = require('./settings');
const { ballHitsBarrier } = require('./geometry');

const TICK_MS = 16;
// A dropped player gets this long to come back before the round is decided.
const RECONNECT_GRACE_MS = 30000;
// Practice bot speed in board units per second (the human moves instantly).
const PRACTICE_BOT_SPEED = 0.3;

function createGameServer({ roomId, key, onLog = () => {}, config = {}, reconnectGraceMs = RECONNECT_GRACE_MS }) {
  // Room settings are supplied once by the trusted host process and never
  // change during the room, even if a client sends its own "settings" message.
  const settings = normalizeRoomConfig(config);
  const { roundSeconds, ballRadius, map } = settings;
  const practice = settings.mode === 'practice';
  const graceMs = Number.isFinite(reconnectGraceMs) ? reconnectGraceMs : RECONNECT_GRACE_MS;
  const catchDistance = ballRadius * 2;
  // Convert normalized x/y into board units where one unit is the smaller
  // canvas side, matching the radius and barrier thickness on both screens.
  const scaleX = settings.aspect >= 1 ? settings.aspect : 1;
  const scaleY = settings.aspect >= 1 ? 1 : 1 / settings.aspect;

  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('Police Chase room server\n');
  });
  const wss = new WebSocketServer({ noServer: true });

  const players = new Map();
  let hostId = null;
  let roles = [];
  let timeLeft = roundSeconds;
  let round = 0;
  let running = false;
  let matchId = null;
  let nextRoundTimer = null;
  let tickTimer = null;
  let ended = false;
  // Each sound library remembers its own previous variation so it never
  // repeats itself immediately. The chosen index is sent with the result so
  // both players hear the same sound for the same event.
  const lastSoundIndex = { collision: -1, capture: -1 };
  // Rounds won by each side in this room, shown in the in-game scoreboard.
  const roundWins = new Map();
  // Authoritative results of finished rounds, used by the host process to
  // validate what a renderer reports before it is written to the statistics.
  const results = new Map();

  const log = (text) => onLog(text);

  function activePlayers() {
    return Array.from(players.values()).filter((player) => !player.left);
  }

  function isConnected(player) {
    // The practice bot has no socket but always counts as connected.
    return Boolean(player && (player.bot || (player.socket && player.socket.readyState === 1)));
  }

  function connectedActivePlayers() {
    return activePlayers().filter(isConnected);
  }

  function soundFor(reason) {
    const kind = reason === 'barrier' ? 'collision' : reason === 'catch' ? 'capture' : null;
    if (!kind) return null;
    const index = pickSoundIndex(kind, lastSoundIndex[kind]);
    lastSoundIndex[kind] = index;
    return { kind, index };
  }

  function broadcast(payload) {
    const message = JSON.stringify(payload);
    for (const player of players.values()) {
      if (player.socket && player.socket.readyState === 1) {
        player.socket.send(message);
      }
    }
  }

  function send(socket, payload) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(payload));
  }

  function letterMap() {
    const mapping = {};
    for (const player of activePlayers()) mapping[player.id] = player.letter || null;
    return mapping;
  }

  function snapshot() {
    return {
      type: 'state',
      roomId,
      round,
      roundSeconds,
      ballRadius,
      timeLeft: Math.max(0, Math.round(timeLeft * 10) / 10),
      running,
      ended,
      matchId,
      mode: practice ? 'practice' : 'online',
      letters: letterMap(),
      scores: scoreMap(),
      players: activePlayers().map((player) => ({
        id: player.id,
        role: player.role,
        bot: Boolean(player.bot),
        x: Math.round(player.x * 10000) / 10000,
        y: Math.round(player.y * 10000) / 10000,
        connected: isConnected(player),
      })),
    };
  }

  function scoreMap() {
    const mapping = {};
    for (const player of activePlayers()) mapping[player.id] = roundWins.get(player.id) || 0;
    return mapping;
  }

  // Safe spawn points. A fixed start next to a danger barrier lost the round on
  // the first frame, which is exactly what custom maps could produce.
  const START_SPOTS = [
    { x: 0.12, y: 0.5 }, { x: 0.88, y: 0.5 },
    { x: 0.5, y: 0.12 }, { x: 0.5, y: 0.88 },
    { x: 0.18, y: 0.2 }, { x: 0.82, y: 0.2 },
    { x: 0.18, y: 0.8 }, { x: 0.82, y: 0.8 },
    { x: 0.32, y: 0.5 }, { x: 0.68, y: 0.5 },
    { x: 0.5, y: 0.3 }, { x: 0.5, y: 0.7 },
  ];

  function spotIsSafe(spot) {
    if (spot.x < ballRadius || spot.x > 1 - ballRadius) return false;
    if (spot.y < ballRadius || spot.y > 1 - ballRadius) return false;
    return !ballHitsBarrier(map.barriers, spot.x, spot.y, ballRadius, scaleX, scaleY);
  }

  function resetPositions() {
    const list = activePlayers();
    if (!list.length) return;
    const safe = START_SPOTS.filter(spotIsSafe);
    const pool = safe.length ? safe : START_SPOTS;
    const start = pool[Math.floor(Math.random() * pool.length)];
    list[0].x = start.x;
    list[0].y = start.y;
    if (list.length < 2) return;
    let best = null;
    let bestDistance = -1;
    for (const spot of pool) {
      const distance = Math.hypot((spot.x - start.x) * scaleX, (spot.y - start.y) * scaleY);
      if (distance > bestDistance) {
        best = spot;
        bestDistance = distance;
      }
    }
    // A pair closer than the catch distance would hand the round to the police
    // at the first tick, so the opponent spawns at the farthest safe spot.
    if (best && bestDistance > catchDistance * 2) {
      list[1].x = best.x;
      list[1].y = best.y;
    } else {
      list[1].x = 1 - list[0].x;
      list[1].y = 1 - list[0].y;
    }
  }

  // Nothing is left to play for: stop the round without broadcasting a result,
  // so a fresh pair can start a clean round in the same room.
  function abandonRound() {
    if (!running) return;
    running = false;
    ended = true;
    clearTimeout(nextRoundTimer);
    nextRoundTimer = null;
  }

  function startRound() {
    // Cleared before the early return: a finished round must never leave a
    // pending timer that blocks the next pair joining this room.
    nextRoundTimer = null;
    if (activePlayers().length < 2) return;
    round += 1;
    timeLeft = roundSeconds;
    ended = false;
    matchId = crypto.randomUUID();
    running = true;
    resetPositions();
    log(`Round ${round} started.`);
    broadcast({ type: 'round_start', round, matchId, roles: roleMap() });
    broadcast(snapshot());
  }

  function roleMap() {
    const mapping = {};
    for (const player of activePlayers()) mapping[player.id] = player.role;
    return mapping;
  }

  function endRound(winnerRole, reason = 'catch', loserId = null) {
    if (ended) return;
    ended = true;
    running = false;
    const playedAt = new Date().toISOString();
    const sound = soundFor(reason);
    const winner = activePlayers().find((player) => player.role === winnerRole);
    const winnerId = winner ? winner.id : null;
    const finalRoles = roleMap();
    if (winnerId) roundWins.set(winnerId, (roundWins.get(winnerId) || 0) + 1);
    log(`Round ${round} won by ${winnerRole}${reason === 'barrier' ? ' (danger barrier)' : ''}.`);
    broadcast({
      type: 'result',
      winner: winnerRole,
      reason,
      loserId,
      winnerId,
      matchId,
      roomId,
      round,
      playedAt,
      roles: finalRoles,
      scores: scoreMap(),
      practice,
      sound,
    });
    // Kept for the host process: a result reported by the renderer is only
    // written to the statistics when it matches this record.
    if (matchId) {
      results.set(matchId, {
        matchId,
        roomId,
        winnerId,
        winnerRole,
        roles: finalRoles,
        playedAt,
        practice,
      });
    }
    broadcast(snapshot());

    // Roles alternate deterministically for the next round. A player who used
    // RETURN TO MENU is released once the round is over, so a replacement can
    // join without the remaining player being disconnected or penalised.
    for (const player of activePlayers()) {
      player.role = player.role === 'police' ? 'criminal' : 'police';
    }
    for (const player of Array.from(players.values())) {
      if (player.left) players.delete(player.id);
    }
    nextRoundTimer = setTimeout(startRound, 3000);
  }

  function bothConnected() {
    // A player who deliberately left is not counted. The remaining player can
    // keep controlling their ball instead of the round being cancelled.
    const active = activePlayers();
    return active.length >= 1 && active.every(isConnected);
  }

  // Distance between the balls in board units: one unit is the smaller canvas
  // side, exactly like the radius and the barrier thickness. Horizontal gaps
  // are scaled by the board aspect so the server agrees with what both screens
  // draw, on any window shape.
  function boardDistance(a, b) {
    return Math.hypot((a.x - b.x) * scaleX, (a.y - b.y) * scaleY);
  }

  function checkOutcome() {
    if (!running || ended || !bothConnected()) return;
    const list = activePlayers();
    if (!list.length) return;
    // Danger barriers are checked first: touching one loses the round
    // immediately, regardless of roles, movement speed or the catch distance.
    for (const player of list) {
      if (ballHitsBarrier(map.barriers, player.x, player.y, ballRadius, scaleX, scaleY)) {
        const opponent = list.find((candidate) => candidate !== player);
        const winnerRole = opponent ? opponent.role : (player.role === 'police' ? 'criminal' : 'police');
        endRound(winnerRole, 'barrier', player.id);
        return;
      }
    }
    const police = list.find((player) => player.role === 'police');
    const criminal = list.find((player) => player.role === 'criminal');
    if (police && criminal && boardDistance(police, criminal) <= catchDistance) {
      endRound('police');
      return;
    }
    // The timer is checked for any remaining player count: a player who went
    // back to the menu must not leave the round hanging forever.
    if (timeLeft > 0) return;
    timeLeft = 0;
    if (police && criminal) {
      endRound('criminal', 'timeout');
      return;
    }
    // Only one player is left in the room: they win the finished round.
    endRound((police || criminal).role, 'timeout');
  }

  // Practice bot: the police chases the criminal and the criminal runs away,
  // steering around danger barriers. It is only a sparring partner, so it never
  // appears in the saved statistics.
  function moveBot(deltaSeconds) {
    const bot = activePlayers().find((player) => player.bot);
    if (!bot) return;
    const opponent = activePlayers().find((player) => player !== bot);
    if (!opponent) return;
    const police = bot.role === 'police' ? bot : opponent;
    const criminal = bot.role === 'criminal' ? bot : opponent;
    const sign = bot.role === 'police' ? 1 : -1;
    const baseX = (criminal.x - police.x) * scaleX * sign;
    const baseY = (criminal.y - police.y) * scaleY * sign;
    const length = Math.hypot(baseX, baseY) || 1;
    const turnOrder = [0, 1, -1, 2, -2, 3, -3, 4, -4];
    for (const turn of turnOrder) {
      const angle = (turn * Math.PI) / 8;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const dirX = (baseX / length) * cos - (baseY / length) * sin;
      const dirY = (baseX / length) * sin + (baseY / length) * cos;
      const nextX = bot.x + (dirX * PRACTICE_BOT_SPEED * deltaSeconds) / scaleX;
      const nextY = bot.y + (dirY * PRACTICE_BOT_SPEED * deltaSeconds) / scaleY;
      const clampedX = Math.min(1 - ballRadius, Math.max(ballRadius, nextX));
      const clampedY = Math.min(1 - ballRadius, Math.max(ballRadius, nextY));
      if (!ballHitsBarrier(map.barriers, clampedX, clampedY, ballRadius, scaleX, scaleY)) {
        bot.x = clampedX;
        bot.y = clampedY;
        return;
      }
    }
  }

  function tick() {
    if (running && bothConnected()) {
      timeLeft -= TICK_MS / 1000;
      if (practice) moveBot(TICK_MS / 1000);
      checkOutcome();
    }
    broadcast(snapshot());
  }

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    if (url.searchParams.get('room') !== roomId || url.searchParams.get('key') !== key) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const playerId = url.searchParams.get('player') || crypto.randomUUID();
    if (isPracticeSeat(playerId)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!players.has(playerId) && activePlayers().length >= 2) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      log('Rejected a third player.');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, { playerId });
    });
  });

  function isPracticeSeat(playerId) {
    return practice && playerId === 'bot';
  }

  wss.on('connection', (socket, context) => {
    const playerId = context.playerId;
    let player = players.get(playerId);
    const otherActive = activePlayers();
    if (!player) {
      player = { id: playerId, socket: null, x: 0.5, y: 0.5, role: 'police', letter: null, left: false };
      players.set(playerId, player);
      if (!hostId) hostId = playerId;
      if (otherActive.length === 0) {
        roles = Math.random() < 0.5 ? ['police', 'criminal'] : ['criminal', 'police'];
        player.role = roles[0];
      } else if (otherActive.length === 1) {
        // A replacement takes the role opposite the remaining player.
        player.role = otherActive[0].role === 'police' ? 'criminal' : 'police';
      } else {
        player.role = 'police';
      }
    } else if (player.left) {
      // The same person returning from the menu resumes their place.
      player.left = false;
      player.socket = null;
    }
    if (player.socket && player.socket !== socket) player.socket.close();
    player.socket = socket;
    // Reconnecting inside the grace period keeps the round alive.
    clearTimeout(player.reconnectTimer);
    player.reconnectTimer = null;

    send(socket, {
      type: 'welcome',
      playerId,
      role: player.role,
      roomId,
      config: settings,
      letters: letterMap(),
      letter: player.letter,
      isHost: player.id === hostId,
    });
    broadcast({ type: 'status', connected: connectedActivePlayers().length, total: activePlayers().length });
    log(`Player connected: ${playerId} (${player.role}).`);

    if (activePlayers().length === 2 && !running && !nextRoundTimer) startRound();
    else broadcast(snapshot());

    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      // RETURN TO MENU: mark this player as deliberately gone so their socket
      // closing does not cancel the round for the player who stays.
      if (message.type === 'leave') {
        if (player.left) return;
        player.left = true;
        player.letter = null;
        if (practice) {
          // The bot is not a real opponent: ending the practice ends the room.
          abandonRound();
          players.delete(playerId);
          broadcast(snapshot());
          return;
        }
        if (!running) players.delete(playerId);
        if (activePlayers().length === 0) abandonRound();
        broadcast({ type: 'status', connected: connectedActivePlayers().length, total: activePlayers().length });
        broadcast(snapshot());
        log(`Player left the room: ${playerId}.`);
        return;
      }

      // Text chat between the two players of this room. The server stamps the
      // sender, so a client can never impersonate the other player, and it
      // throttles bursts instead of letting one side flood the room.
      if (message.type === 'chat') {
        const text = typeof message.text === 'string' ? message.text.trim().slice(0, 500) : '';
        if (!text) return;
        const now = Date.now();
        player.chatTimes = (player.chatTimes || []).filter((time) => now - time < 5000);
        if (player.chatTimes.length >= 10) {
          send(socket, { type: 'notice', message: 'Slow down: too many chat messages.' });
          return;
        }
        player.chatTimes.push(now);
        broadcast({
          type: 'chat',
          id: crypto.randomUUID(),
          from: playerId,
          letter: player.letter,
          text,
          at: new Date(now).toISOString(),
        });
        return;
      }

      // WebRTC signalling for the voice call (offer, answer, ICE candidate,
      // hang up) is relayed to the other player and never echoed back. The
      // server does not need to understand the payload, only its size, and a
      // client cannot choose the recipient.
      if (message.type === 'rtc-signal') {
        if (!message.data || typeof message.data !== 'object') return;
        let serialized = '';
        try { serialized = JSON.stringify(message.data); } catch { return; }
        if (!serialized || serialized.length > 20000 || serialized === '{}') return;
        const relay = JSON.stringify({ type: 'rtc-signal', from: playerId, data: message.data });
        for (const other of players.values()) {
          if (other === player) continue;
          if (other.socket && other.socket.readyState === 1) other.socket.send(relay);
        }
        return;
      }

      // Player identity: exactly one uppercase letter, unique in this room.
      // Clients may ask again after a rejection, but never bypass validation.
      if (message.type === 'letter') {
        const value = typeof message.letter === 'string'
          ? message.letter.trim().toUpperCase()
          : '';
        if (!/^[A-Z]$/.test(value)) {
          send(socket, { type: 'letter_error', message: 'Choose exactly one letter from A to Z.' });
          return;
        }
        const taken = activePlayers().find(
          (candidate) => candidate !== player && candidate.letter === value,
        );
        if (taken) {
          send(socket, { type: 'letter_error', message: `Letter ${value} is already taken. Choose another.` });
          return;
        }
        player.letter = value;
        log(`Player ${playerId} chose letter ${value}.`);
        broadcast({ type: 'letters', letters: letterMap() });
        return;
      }

      // Any attempt to change room settings after creation is ignored.
      if (message.type === 'config' || message.type === 'settings') {
        send(socket, { type: 'notice', message: 'Room settings are fixed for this room.' });
        return;
      }

      // The ball follows the cursor exactly; the server stays authoritative for
      // clamping, collisions, timer and results. Barriers never alter movement.
      if ((message.type === 'position' || message.type === 'target') && !ended) {
        const x = Number(message.x);
        const y = Number(message.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          player.x = Math.min(1 - ballRadius, Math.max(ballRadius, x));
          player.y = Math.min(1 - ballRadius, Math.max(ballRadius, y));
          checkOutcome();
        }
      }
    });

    socket.on('close', () => {
      if (player.socket === socket) player.socket = null;
      broadcast({ type: 'status', connected: connectedActivePlayers().length, total: activePlayers().length });
      if (player.left) return;
      log(`Player disconnected: ${playerId}.`);
      if (practice) {
        // Nothing is left to play for without the human player.
        abandonRound();
        return;
      }
      if (!running) return;
      // A dropped connection is not a forfeit straight away: the round is only
      // decided if the player is still away after the grace period.
      clearTimeout(player.reconnectTimer);
      player.reconnectTimer = setTimeout(() => {
        player.reconnectTimer = null;
        if (running && !isConnected(player) && !player.left && activePlayers().length >= 2) {
          // The player who stayed wins; the one whose connection vanished
          // must never be credited with the round.
          const remaining = activePlayers().find((candidate) => candidate !== player);
          endRound(remaining ? remaining.role : 'criminal', 'timeout');
        }
      }, graceMs);
    });
  });

  if (practice) {
    // One human plays against this seat; it owns the seat the human does not.
    players.set('bot', {
      id: 'bot', socket: null, bot: true, x: 0.5, y: 0.5, role: 'criminal',
      letter: null, left: false, chatTimes: [], reconnectTimer: null,
    });
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      tickTimer = setInterval(tick, TICK_MS);
      resolve({
        port: server.address().port,
        mode: practice ? 'practice' : 'online',
        // Read by the host process to validate reported match results.
        getResult: (matchId) => results.get(matchId) || null,
        close: () => {
          clearInterval(tickTimer);
          clearTimeout(nextRoundTimer);
          for (const player of players.values()) {
            if (player.socket) player.socket.close();
          }
          wss.close();
          server.close();
        },
      });
    });
  });
}

module.exports = { createGameServer, ROUND_SECONDS };
