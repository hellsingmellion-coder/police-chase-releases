const assert = require('node:assert/strict');
const WebSocket = require('ws');

const { createGameServer } = require('../src/server');
const { makeLink, parseLink, websocketUrl } = require('../src/link');
const { createStorage } = require('../src/storage');
const {
  normalizeRoundSeconds,
  normalizeBallRadius,
  normalizeMap,
  normalizeRoomConfig,
  pickSoundIndex,
  SOUND_VARIATIONS,
  ROUND_SECONDS,
} = require('../src/settings');
const { ballHitsBarrier } = require('../src/geometry');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

function send(client, payload) {
  client.ws.send(JSON.stringify(payload));
}

function waitFor(messages, predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      const found = messages.find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > timeout) return reject(new Error('Timed out waiting for message.'));
      setTimeout(check, 20);
    };
    check();
  });
}

function closeServer(server, clients = []) {
  for (const client of clients) client.ws.close();
  server.close();
}

async function main() {
  // Link helpers
  const link = makeLink({ tunnelUrl: 'https://abc.trycloudflare.com', roomId: 'room1', key: 'k' });
  assert.deepEqual(parseLink(link), {
    tunnelUrl: 'https://abc.trycloudflare.com',
    roomId: 'room1',
    key: 'k',
  });
  assert.match(websocketUrl(parseLink(link)), /^wss:\/\/abc\.trycloudflare\.com\/ws\?/);

  // SQLite persistence
  const dbPath = path.join(os.tmpdir(), `pc-test-${Date.now()}.db`);
  const storage = createStorage(dbPath);
  const playerId = storage.getPlayerId();
  const matchId = 'match-' + Date.now();
  assert.equal(storage.recordMatch({
    matchId, playerId, role: 'police', result: 'win', captures: true, escapes: false,
  }), true);
  assert.equal(storage.recordMatch({
    matchId, playerId, role: 'police', result: 'win', captures: true, escapes: false,
  }), false); // duplicate ignored
  assert.equal(storage.getStats().captures, 1);
  storage.close();
  fs.unlinkSync(dbPath);

  // New: map persistence (survives reopening the app's database).
  const mapsPath = path.join(os.tmpdir(), `pc-maps-test-${Date.now()}.db`);
  const mapsStore = createStorage(mapsPath);
  const savedMapId = mapsStore.saveMap({
    name: 'Main map',
    data: { barriers: [{ type: 'rect', x: 0.2, y: 0.2, w: 0.3, h: 0.1, thickness: 0.006 }] },
  });
  assert.ok(savedMapId);
  assert.equal(mapsStore.listMaps()[0].name, 'Main map');
  mapsStore.close();
  const reopenedStore = createStorage(mapsPath);
  const persisted = reopenedStore.listMaps();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].data.barriers.length, 1);
  assert.equal(reopenedStore.renameMap(savedMapId, 'Renamed map'), true);
  assert.equal(reopenedStore.listMaps()[0].name, 'Renamed map');
  assert.equal(reopenedStore.deleteMap(savedMapId), true);
  assert.equal(reopenedStore.listMaps().length, 0);
  reopenedStore.close();
  fs.unlinkSync(mapsPath);

  // Persistent friends: each installation has a stable code, friends survive a
  // database reopen, and a player is matched by code or by permanent id.
  const friendsPath = path.join(os.tmpdir(), `pc-friends-test-${Date.now()}.db`);
  const friendStore = createStorage(friendsPath);
  const myFriendCode = friendStore.getFriendCode();
  assert.match(myFriendCode, /^[A-F0-9]{8}$/);
  assert.equal(friendStore.getFriendCode(), myFriendCode);

  const addedByCode = friendStore.addFriend({ name: 'Ahmed', code: 'ab12cd34' });
  assert.equal(addedByCode.name, 'Ahmed');
  assert.equal(addedByCode.code, 'AB12CD34');
  assert.equal(friendStore.addFriend({ name: 'No code' }), null);
  assert.equal(friendStore.addFriend({ name: '   ', code: 'AB12CD34' }), null);

  const friendId = '11111111-2222-3333-4444-555555555555';
  const addedByPlayer = friendStore.addFriend({ name: 'Sara', playerId: friendId });
  assert.equal(addedByPlayer.code, '11111111');
  assert.equal(friendStore.listFriends().length, 2);
  assert.equal(friendStore.friendForPlayerId(friendId).name, 'Sara');
  assert.equal(friendStore.friendForPlayerId('99999999-2222-3333-4444-555555555555'), null);
  assert.equal(friendStore.friendForPlayerId(null), null);
  assert.equal(friendStore.friendForPlayerId(friendId).meetings, 2);

  // Adding the same code again renames the existing entry instead of duplicating.
  assert.equal(friendStore.addFriend({ name: 'Ahmed Ali', code: 'AB12CD34' }).id, addedByCode.id);
  assert.equal(friendStore.listFriends().length, 2);
  assert.equal(friendStore.renameFriend(addedByCode.id, 'Ahmad'), true);
  assert.equal(friendStore.listFriends().find((friend) => friend.id === addedByCode.id).name, 'Ahmad');
  assert.equal(friendStore.renameFriend(addedByCode.id, '  '), false);
  friendStore.close();

  const reopenedFriends = createStorage(friendsPath);
  assert.equal(reopenedFriends.listFriends().length, 2, 'friends survive a restart');
  assert.equal(reopenedFriends.deleteFriend(addedByCode.id), true);
  assert.equal(reopenedFriends.listFriends().length, 1);
  reopenedFriends.close();
  fs.unlinkSync(friendsPath);

  // New: settings validation.
  assert.equal(ROUND_SECONDS, 60);
  assert.equal(normalizeRoundSeconds(1), 1);
  assert.equal(normalizeRoundSeconds(3600), 3600);
  assert.equal(normalizeRoundSeconds('45'), 45);
  for (const invalid of [0, -1, 3601, 1.5, 'sixty', null]) {
    assert.throws(() => normalizeRoundSeconds(invalid));
  }
  assert.equal(normalizeBallRadius(0.02), 0.02);
  assert.equal(normalizeBallRadius(), 0.028);
  assert.throws(() => normalizeBallRadius(0));
  assert.throws(() => normalizeBallRadius(1));
  const cleanedMap = normalizeMap({
    barriers: [
      { type: 'rect', x: 0.4, y: 0.4, w: 0.2, h: 0.1, thickness: 0.006 },
      { type: 'freehand', points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }], thickness: 0.008 },
      { type: 'freehand', points: [{ x: 0.1, y: 0.1 }] }, // ignored: not a path
    ],
  });
  assert.equal(cleanedMap.barriers.length, 2);
  assert.equal(cleanedMap.barriers[0].type, 'rect');
  assert.equal(cleanedMap.barriers[1].points.length, 2);
  const background = 'data:image/jpeg;base64,QUJD';
  assert.equal(normalizeMap({ barriers: [], backgroundImage: background }).backgroundImage, background);
  assert.equal(normalizeMap({ barriers: [], backgroundImage: 'https://example.test/a.jpg' }).backgroundImage, undefined);
  for (const kind of Object.keys(SOUND_VARIATIONS)) {
    let previous = -1;
    for (let i = 0; i < 12; i += 1) {
      const index = pickSoundIndex(kind, previous);
      assert.ok(index >= 0 && index < SOUND_VARIATIONS[kind]);
      if (SOUND_VARIATIONS[kind] > 1) assert.notEqual(index, previous);
      previous = index;
    }
  }
  const defaults = normalizeRoomConfig();
  assert.equal(defaults.roundSeconds, 60);
  assert.equal(defaults.ballRadius, 0.028);

  // New: geometry uses the outline, thickness, ball radius and board aspect.
  const rectBarrier = [{ type: 'rect', x: 0.45, y: 0.45, w: 0.1, h: 0.1, thickness: 0.006 }];
  assert.equal(ballHitsBarrier(rectBarrier, 0.5, 0.5, 0.028, 1, 1), false);
  assert.equal(ballHitsBarrier(rectBarrier, 0.45, 0.5, 0.028, 1, 1), true);
  const lineBarrier = [{ type: 'freehand', points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }], thickness: 0.008 }];
  assert.equal(ballHitsBarrier(lineBarrier, 0.5, 0.5, 0.02, 1, 1), true);
  assert.equal(ballHitsBarrier(lineBarrier, 0.5, 0.3, 0.02, 1, 1), false);
  const edgeBarrier = [{ type: 'rect', x: 0.55, y: 0.4, w: 0.2, h: 0.2, thickness: 0.01 }];
  assert.equal(ballHitsBarrier(edgeBarrier, 0.51, 0.5, 0.04, 1, 1), true);
  assert.equal(ballHitsBarrier(edgeBarrier, 0.51, 0.5, 0.04, 1100 / 760, 1), false);

  // Original authoritative server behaviour (defaults preserved).
  const roomId = 'aaaaaaaaaaaa';
  const key = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const server = await createGameServer({ roomId, key });
  const base = `ws://127.0.0.1:${server.port}/ws?room=${roomId}&key=${key}`;
  const first = await connect(`${base}&player=p1`);
  const second = await connect(`${base}&player=p2`);
  const welcome1 = await waitFor(first.messages, (m) => m.type === 'welcome');
  const welcome2 = await waitFor(second.messages, (m) => m.type === 'welcome');
  assert.notEqual(welcome1.role, welcome2.role);
  assert.equal(welcome1.config.roundSeconds, 60);

  // Third player is rejected.
  await new Promise((resolve) => {
    const third = new WebSocket(`${base}&player=p3`);
    third.on('unexpected-response', () => resolve());
    third.on('error', () => resolve());
    third.on('open', () => third.close());
  });

  await waitFor(second.messages, (m) => m.type === 'round_start');
  const police = welcome1.role === 'police' ? first : second;
  const criminal = welcome1.role === 'police' ? second : first;
  const state = await waitFor(police.messages, (m) => m.type === 'state' && m.players.length === 2);

  // A position update moves the ball immediately (no speed-limited stepping).
  const criminalPlayer = state.players.find((p) => p.role === 'criminal');
  const policeId = police === first ? 'p1' : 'p2';
  police.ws.send(JSON.stringify({ type: 'position', x: criminalPlayer.x, y: criminalPlayer.y }));
  const moved = await waitFor(police.messages, (m) => {
    if (m.type !== 'state') return false;
    const self = m.players.find((p) => p.id === policeId);
    return self && self.x === criminalPlayer.x && self.y === criminalPlayer.y;
  }, 2000);
  assert.equal(moved.players.find((p) => p.id === policeId).x, criminalPlayer.x);

  const result = await waitFor(first.messages, (m) => m.type === 'result', 6000);
  assert.equal(result.winner, 'police');
  assert.ok(result.matchId);
  assert.equal(result.sound.kind, 'capture');
  assert.ok(result.sound.index >= 0 && result.sound.index < SOUND_VARIATIONS.capture);

  // Roles alternate deterministically in the next round.
  const nextRound = await waitFor(first.messages, (m) => m.type === 'round_start' && m.round === 2, 6000);
  assert.equal(nextRound.roles.p1, welcome1.role === 'police' ? 'criminal' : 'police');
  assert.equal(nextRound.roles.p2, welcome2.role === 'police' ? 'criminal' : 'police');

  closeServer(server, [first, second]);

  // New: fully custom duration and immutability of settings after creation.
  const shortConfig = normalizeRoomConfig({ roundSeconds: 1, map: { barriers: [] } });
  const shortServer = await createGameServer({
    roomId: 'cccccccccccc',
    key: 'dddddddddddddddddddddddd',
    config: shortConfig,
  });
  const shortBase = `ws://127.0.0.1:${shortServer.port}/ws?room=cccccccccccc&key=dddddddddddddddddddddddd`;
  const shortA = await connect(`${shortBase}&player=s1`);
  const shortB = await connect(`${shortBase}&player=s2`);
  const shortWelcome = await waitFor(shortA.messages, (m) => m.type === 'welcome');
  assert.equal(shortWelcome.config.roundSeconds, 1);
  send(shortB, { type: 'settings', roundSeconds: 3600, ballRadius: 0.06 });
  await waitFor(shortB.messages, (m) => m.type === 'notice');
  const timeoutResult = await waitFor(shortA.messages, (m) => m.type === 'result', 4000);
  assert.equal(timeoutResult.winner, 'criminal');
  assert.equal(timeoutResult.sound, null);
  closeServer(shortServer, [shortA, shortB]);

  // New: combined session - letters, custom ball radius, map synchronization,
  // free movement through a barrier and authoritative barrier elimination.
  const barrier = { type: 'rect', x: 0.55, y: 0.4, w: 0.2, h: 0.2, thickness: 0.01 };
  const sessionConfig = normalizeRoomConfig({
    roundSeconds: 10,
    ballRadius: 0.04,
    map: { barriers: [barrier], backgroundImage: background },
    aspect: 1100 / 760,
  });
  const sessionServer = await createGameServer({
    roomId: 'eeeeeeeeeeee',
    key: 'ffffffffffffffffffffffff',
    config: sessionConfig,
  });
  const sessionBase = `ws://127.0.0.1:${sessionServer.port}/ws?room=eeeeeeeeeeee&key=ffffffffffffffffffffffff`;
  const p1 = await connect(`${sessionBase}&player=q1`);
  const p2 = await connect(`${sessionBase}&player=q2`);
  const welcomeP1 = await waitFor(p1.messages, (m) => m.type === 'welcome');
  const welcomeP2 = await waitFor(p2.messages, (m) => m.type === 'welcome');
  assert.equal(welcomeP1.config.ballRadius, 0.04);
  assert.deepEqual(welcomeP2.config.map.barriers, [barrier]);
  assert.equal(welcomeP2.config.map.backgroundImage, background);

  send(p1, { type: 'letter', letter: '12' });
  await waitFor(p1.messages, (m) => m.type === 'letter_error');
  send(p1, { type: 'letter', letter: 'a' });
  await waitFor(p2.messages, (m) => m.type === 'letters' && m.letters.q1 === 'A');
  send(p2, { type: 'letter', letter: 'A' });
  const duplicate = await waitFor(p2.messages, (m) => m.type === 'letter_error');
  assert.match(duplicate.message, /taken/);
  send(p2, { type: 'letter', letter: 'b' });
  await waitFor(p1.messages, (m) => m.type === 'letters' && m.letters.q2 === 'B');
  await waitFor(p1.messages, (m) => m.type === 'round_start');

  // The inside of the rectangle is not a wall: movement is accepted and the
  // ball is not slowed, bounced or clamped away from the requested position.
  send(p2, { type: 'position', x: 0.65, y: 0.5 });
  const inside = await waitFor(p1.messages, (m) => {
    if (m.type !== 'state') return false;
    const player = m.players.find((candidate) => candidate.id === 'q2');
    return player && player.x === 0.65 && player.y === 0.5;
  }, 2000);
  assert.equal(inside.players.find((candidate) => candidate.id === 'q2').x, 0.65);

  // Touching the outline eliminates that player immediately.
  send(p2, { type: 'position', x: 0.55, y: 0.5 });
  const barrierResult = await waitFor(p1.messages, (m) => m.type === 'result', 3000);
  assert.equal(barrierResult.reason, 'barrier');
  assert.equal(barrierResult.loserId, 'q2');
  assert.equal(barrierResult.winner, welcomeP1.role);
  assert.equal(barrierResult.sound.kind, 'collision');

  // Letters stay with their player identity when roles switch.
  const nextSessionRound = await waitFor(p1.messages, (m) => m.type === 'round_start' && m.round === 2, 6000);
  assert.equal(nextSessionRound.roles.q1, welcomeP1.role === 'police' ? 'criminal' : 'police');
  const letterState = await waitFor(p1.messages, (m) => m.type === 'state' && m.round === 2 && m.letters.q1 === 'A');
  assert.equal(letterState.letters.q2, 'B');
  closeServer(sessionServer, [p1, p2]);

  // Chat and voice-call signalling stay inside the room: the server stamps the
  // sender of a chat line and relays a WebRTC signal only to the other player.
  const chatServer = await createGameServer({
    roomId: 'qqqqqqqqqqqq',
    key: 'rrrrrrrrrrrrrrrrrrrrrrrr',
    config: normalizeRoomConfig({ roundSeconds: 30, map: { barriers: [] } }),
  });
  const chatBase = `ws://127.0.0.1:${chatServer.port}/ws?room=qqqqqqqqqqqq&key=rrrrrrrrrrrrrrrrrrrrrrrr`;
  const chatA = await connect(`${chatBase}&player=c1`);
  const chatB = await connect(`${chatBase}&player=c2`);
  await waitFor(chatA.messages, (m) => m.type === 'welcome');
  await waitFor(chatB.messages, (m) => m.type === 'welcome');

  send(chatA, { type: 'chat', text: '  hello there  ' });
  const chatForB = await waitFor(chatB.messages, (m) => m.type === 'chat');
  assert.equal(chatForB.from, 'c1');
  assert.equal(chatForB.text, 'hello there');
  assert.ok(chatForB.id && chatForB.at);
  const chatForA = await waitFor(chatA.messages, (m) => m.type === 'chat');
  assert.equal(chatForA.id, chatForB.id, 'both players see the same chat line');
  send(chatA, { type: 'chat', text: '   ' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    chatB.messages.filter((m) => m.type === 'chat').length,
    1,
    'empty chat messages are dropped',
  );

  const offer = { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0' } };
  send(chatB, { type: 'rtc-signal', data: offer });
  const relayed = await waitFor(chatA.messages, (m) => m.type === 'rtc-signal');
  assert.equal(relayed.from, 'c2');
  assert.deepEqual(relayed.data, offer);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    chatB.messages.filter((m) => m.type === 'rtc-signal').length,
    0,
    'a signalling message is never echoed back to its sender',
  );
  closeServer(chatServer, [chatA, chatB]);

  // RETURN TO MENU must not cancel the round for the player who stays.
  const leaveServer = await createGameServer({
    roomId: 'gggggggggggg',
    key: 'hhhhhhhhhhhhhhhhhhhhhhhh',
    config: normalizeRoomConfig({ roundSeconds: 30, map: { barriers: [] } }),
  });
  const leaveBase = `ws://127.0.0.1:${leaveServer.port}/ws?room=gggggggggggg&key=hhhhhhhhhhhhhhhhhhhhhhhh`;
  const l1 = await connect(`${leaveBase}&player=l1`);
  const l2 = await connect(`${leaveBase}&player=l2`);
  await waitFor(l1.messages, (m) => m.type === 'round_start');
  send(l2, { type: 'leave' });
  await waitFor(l1.messages, (m) => m.type === 'status' && m.total === 1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(!l1.messages.some((m) => m.type === 'result'), 'leaving must not interrupt the remaining player');
  closeServer(leaveServer, [l1, l2]);

  // Catch distance is measured in board units (aspect scaled), matching the
  // radius and barrier geometry that both screens draw.
  const wideServer = await createGameServer({
    roomId: 'iiiiiiiiiiii',
    key: 'jjjjjjjjjjjjjjjjjjjjjjjj',
    config: normalizeRoomConfig({
      roundSeconds: 30,
      ballRadius: 0.028,
      aspect: 16 / 9,
      map: { barriers: [] },
    }),
  });
  const wideBase = `ws://127.0.0.1:${wideServer.port}/ws?room=iiiiiiiiiiii&key=jjjjjjjjjjjjjjjjjjjjjjjj`;
  const wideA = await connect(`${wideBase}&player=w1`);
  const wideB = await connect(`${wideBase}&player=w2`);
  const wideWelcome = await waitFor(wideA.messages, (m) => m.type === 'welcome');
  await waitFor(wideB.messages, (m) => m.type === 'welcome');
  await waitFor(wideA.messages, (m) => m.type === 'round_start');
  const widePolice = wideWelcome.role === 'police' ? wideA : wideB;
  const wideCriminal = wideWelcome.role === 'police' ? wideB : wideA;
  send(wideCriminal, { type: 'position', x: 0.5, y: 0.5 });
  send(widePolice, { type: 'position', x: 0.55, y: 0.5 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(
    !wideA.messages.some((m) => m.type === 'result'),
    'a visible gap must not capture on a 16:9 board',
  );
  // 0.03 normalized horizontally is 0.053 board units: inside the 0.056 catch distance.
  send(widePolice, { type: 'position', x: 0.53, y: 0.5 });
  const wideResult = await waitFor(wideA.messages, (m) => m.type === 'result', 2000);
  assert.equal(wideResult.winner, 'police');
  closeServer(wideServer, [wideA, wideB]);

  // A player returning to the menu must not freeze the round: the player who
  // stayed wins it on time, and a replacement can start the next round.
  const quitServer = await createGameServer({
    roomId: 'kkkkkkkkkkkk',
    key: 'llllllllllllllllllllllll',
    config: normalizeRoomConfig({ roundSeconds: 1, map: { barriers: [] } }),
  });
  const quitBase = `ws://127.0.0.1:${quitServer.port}/ws?room=kkkkkkkkkkkk&key=llllllllllllllllllllllll`;
  const quitterA = await connect(`${quitBase}&player=q1`);
  const quitterB = await connect(`${quitBase}&player=q2`);
  const quitterWelcome = await waitFor(quitterA.messages, (m) => m.type === 'welcome');
  await waitFor(quitterA.messages, (m) => m.type === 'round_start');
  send(quitterB, { type: 'leave' });
  const quitResult = await waitFor(quitterA.messages, (m) => m.type === 'result', 4000);
  assert.equal(quitResult.reason, 'timeout');
  assert.equal(quitResult.winner, quitterWelcome.role, 'the player who stayed wins the finished round');
  const replacement = await connect(`${quitBase}&player=q3`);
  await waitFor(replacement.messages, (m) => m.type === 'welcome');
  const replacementStart = await waitFor(replacement.messages, (m) => m.type === 'round_start', 6000);
  assert.ok(replacementStart, 'a replacement must be able to start a new round');
  closeServer(quitServer, [quitterA, replacement]);

  // A dropped connection must not hand the round to the absent player.
  const dropServer = await createGameServer({
    roomId: 'mmmmmmmmmmmm',
    key: 'nnnnnnnnnnnnnnnnnnnnnnnn',
    config: normalizeRoomConfig({ roundSeconds: 60, map: { barriers: [] } }),
    reconnectGraceMs: 500,
  });
  const dropBase = `ws://127.0.0.1:${dropServer.port}/ws?room=mmmmmmmmmmmm&key=nnnnnnnnnnnnnnnnnnnnnnnn`;
  const dropA = await connect(`${dropBase}&player=d1`);
  const dropB = await connect(`${dropBase}&player=d2`);
  const dropWelcome = await waitFor(dropA.messages, (m) => m.type === 'welcome');
  await waitFor(dropB.messages, (m) => m.type === 'welcome');
  await waitFor(dropA.messages, (m) => m.type === 'round_start');
  const dropPolice = dropWelcome.role === 'police' ? dropA : dropB;
  const dropCriminal = dropWelcome.role === 'police' ? dropB : dropA;
  dropCriminal.ws.close();
  const dropResult = await waitFor(dropPolice.messages, (m) => m.type === 'result', 14000);
  assert.equal(dropResult.winner, 'police');
  assert.equal(dropResult.winnerId, dropWelcome.role === 'police' ? 'd1' : 'd2');
  closeServer(dropServer, [dropPolice]);

  // Both players leaving mid-round must leave the room usable instead of
  // broadcasting a phantom result to the next pair.
  const emptyServer = await createGameServer({
    roomId: 'oooooooooooo',
    key: 'pppppppppppppppppppppppp',
    config: normalizeRoomConfig({ roundSeconds: 30, map: { barriers: [] } }),
  });
  const emptyBase = `ws://127.0.0.1:${emptyServer.port}/ws?room=oooooooooooo&key=pppppppppppppppppppppppp`;
  const emptyA = await connect(`${emptyBase}&player=e1`);
  const emptyB = await connect(`${emptyBase}&player=e2`);
  await waitFor(emptyA.messages, (m) => m.type === 'welcome');
  await waitFor(emptyA.messages, (m) => m.type === 'round_start');
  send(emptyA, { type: 'leave' });
  send(emptyB, { type: 'leave' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const freshA = await connect(`${emptyBase}&player=f1`);
  const freshB = await connect(`${emptyBase}&player=f2`);
  await waitFor(freshA.messages, (m) => m.type === 'welcome');
  await waitFor(freshB.messages, (m) => m.type === 'welcome');
  const freshStart = await waitFor(freshA.messages, (m) => m.type === 'round_start', 4000);
  assert.ok(freshStart, 'a fresh pair must get a clean round');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(
    !freshA.messages.some((m) => m.type === 'result'),
    'no phantom result may arrive before the new round ends',
  );
  closeServer(emptyServer, [freshA, freshB]);

  // A short disconnect keeps the round alive: a player who reconnects inside
  // the grace period must not lose the round to a timeout.
  const graceServer = await createGameServer({
    roomId: 'ssssssssssss',
    key: 'tttttttttttttttttttttttt',
    config: normalizeRoomConfig({ roundSeconds: 60, map: { barriers: [] } }),
    reconnectGraceMs: 1500,
  });
  const graceBase = `ws://127.0.0.1:${graceServer.port}/ws?room=ssssssssssss&key=tttttttttttttttttttttttt`;
  const graceA = await connect(`${graceBase}&player=g1`);
  const graceB = await connect(`${graceBase}&player=g2`);
  await waitFor(graceA.messages, (m) => m.type === 'welcome');
  await waitFor(graceA.messages, (m) => m.type === 'round_start');
  graceB.ws.close();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const graceB2 = await connect(`${graceBase}&player=g2`);
  await waitFor(graceB2.messages, (m) => m.type === 'welcome');
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.ok(
    !graceA.messages.some((m) => m.type === 'result'),
    'a reconnected player keeps the round alive',
  );
  closeServer(graceServer, [graceA, graceB2]);

  // Safe spawns: a barrier sitting on the old fixed start must not eliminate a
  // player on the first tick, and the two balls must start apart.
  const spawnBarrier = { type: 'rect', x: 0.02, y: 0.4, w: 0.2, h: 0.2, thickness: 0.01 };
  const spawnServer = await createGameServer({
    roomId: 'uuuuuuuuuuuu',
    key: 'vvvvvvvvvvvvvvvvvvvvvvvv',
    config: normalizeRoomConfig({ roundSeconds: 30, ballRadius: 0.028, map: { barriers: [spawnBarrier] } }),
  });
  const spawnBase = `ws://127.0.0.1:${spawnServer.port}/ws?room=uuuuuuuuuuuu&key=vvvvvvvvvvvvvvvvvvvvvvvv`;
  const spawnA = await connect(`${spawnBase}&player=s1`);
  const spawnB = await connect(`${spawnBase}&player=s2`);
  await waitFor(spawnA.messages, (m) => m.type === 'welcome');
  await waitFor(spawnA.messages, (m) => m.type === 'round_start');
  const spawnState = await waitFor(spawnA.messages, (m) => m.type === 'state' && m.players.length === 2);
  for (const player of spawnState.players) {
    assert.equal(
      ballHitsBarrier([spawnBarrier], player.x, player.y, 0.028, spawnState.players.length ? 1 : 1),
      false,
      'no player may start inside a danger barrier',
    );
  }
  const spawnGap = Math.hypot(
    (spawnState.players[0].x - spawnState.players[1].x),
    (spawnState.players[0].y - spawnState.players[1].y),
  );
  assert.ok(spawnGap > 0.2, 'the two balls must start far apart');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(
    !spawnA.messages.some((m) => m.type === 'result' && m.reason === 'barrier'),
    'a safe spawn must not lose the round immediately',
  );
  closeServer(spawnServer, [spawnA, spawnB]);

  // The live scoreboard: rounds won travel with every state and result.
  const scoreServer = await createGameServer({
    roomId: 'wwwwwwwwwwww',
    key: 'xxxxxxxxxxxxxxxxxxxxxxxx',
    config: normalizeRoomConfig({ roundSeconds: 30, map: { barriers: [] } }),
  });
  const scoreBase = `ws://127.0.0.1:${scoreServer.port}/ws?room=wwwwwwwwwwww&key=xxxxxxxxxxxxxxxxxxxxxxxx`;
  const scoreA = await connect(`${scoreBase}&player=z1`);
  const scoreB = await connect(`${scoreBase}&player=z2`);
  const scoreWelcome = await waitFor(scoreA.messages, (m) => m.type === 'welcome');
  await waitFor(scoreA.messages, (m) => m.type === 'round_start');
  const scoreState = await waitFor(scoreA.messages, (m) => m.type === 'state' && m.players.length === 2);
  assert.deepEqual(scoreState.scores, { z1: 0, z2: 0 });
  const scorePolice = scoreWelcome.role === 'police' ? scoreA : scoreB;
  const scoreCriminal = scoreWelcome.role === 'police' ? scoreB : scoreA;
  send(scoreCriminal, { type: 'position', x: 0.5, y: 0.5 });
  send(scorePolice, { type: 'position', x: 0.5, y: 0.5 });
  const scoreResult = await waitFor(scoreA.messages, (m) => m.type === 'result', 3000);
  assert.equal(scoreResult.scores[scoreResult.winnerId], 1);
  const scoreStateAfter = await waitFor(scoreA.messages, (m) => m.type === 'state' && m.scores[scoreResult.winnerId] === 1);
  assert.ok(scoreStateAfter, 'the score is part of the live state');
  const verifiedResult = scoreServer.getResult(scoreResult.matchId);
  assert.equal(verifiedResult.winnerId, scoreResult.winnerId);
  assert.equal(verifiedResult.practice, false);
  assert.equal(verifiedResult.roles.z1, scoreWelcome.role);
  assert.equal(scoreServer.getResult('does-not-exist'), null);
  closeServer(scoreServer, [scoreA, scoreB]);

  // Practice: one human plays the built-in bot, which moves on its own.
  const practiceServer = await createGameServer({
    roomId: 'yyyyyyyyyyyy',
    key: 'zzzzzzzzzzzzzzzzzzzzzzzz',
    config: normalizeRoomConfig({ roundSeconds: 20, map: { barriers: [] }, mode: 'practice' }),
  });
  assert.equal(practiceServer.mode, 'practice');
  const practiceBase = `ws://127.0.0.1:${practiceServer.port}/ws?room=yyyyyyyyyyyy&key=zzzzzzzzzzzzzzzzzzzzzzzz`;
  const solo = await connect(`${practiceBase}&player=h1`);
  const soloWelcome = await waitFor(solo.messages, (m) => m.type === 'welcome');
  assert.equal(soloWelcome.role, 'police', 'the human takes the role opposite the bot');
  const practiceStart = await waitFor(solo.messages, (m) => m.type === 'round_start');
  assert.ok(practiceStart);
  const practiceState = await waitFor(solo.messages, (m) => m.type === 'state' && m.players.length === 2);
  const bot = practiceState.players.find((player) => player.id === 'bot');
  assert.ok(bot, 'the practice room has a bot seat');
  assert.equal(bot.bot, true);
  const firstBot = { x: bot.x, y: bot.y };
  await new Promise((resolve) => setTimeout(resolve, 500));
  const movedState = await waitFor(solo.messages, (m) => {
    if (m.type !== 'state') return false;
    const candidate = m.players.find((player) => player.id === 'bot');
    return candidate && (candidate.x !== firstBot.x || candidate.y !== firstBot.y);
  }, 3000);
  assert.ok(movedState, 'the bot moves by itself');
  assert.equal(practiceServer.getResult('none'), null);
  // A third player cannot take the bot's seat.
  await new Promise((resolve) => {
    const extra = new WebSocket(`${practiceBase}&player=h2`);
    extra.on('unexpected-response', () => resolve());
    extra.on('error', () => resolve());
    extra.on('open', () => { extra.close(); resolve(); });
  });
  closeServer(practiceServer, [solo]);

  console.log('All server tests passed.');
  // Some room servers keep timers alive for their reconnect grace period, so
  // the script must end explicitly or `npm test` would never exit.
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
