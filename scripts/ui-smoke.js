'use strict';

// UI smoke test for the packaged build. It starts dist/win-unpacked, attaches
// to the renderer through the DevTools protocol, and checks the flow that has
// no unit coverage: the lobby, a practice round, the live scoreboard and the
// chat panel. Run `npm run dist && npm run test:ui`.

const { spawn, execSync } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const WebSocket = require('ws');

const exe = path.join(__dirname, '..', 'dist', 'win-unpacked', 'Police Chase.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function target() {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const request = http.get('http://127.0.0.1:9222/json/list', (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          try {
            const pages = JSON.parse(body);
            const page = pages.find((candidate) => candidate.type === 'page');
            if (page) resolve(page);
            else reject(new Error('No page target found.'));
          } catch (error) {
            reject(error);
          }
        });
      });
      request.on('error', () => {
        if (left > 0) setTimeout(() => attempt(left - 1), 500);
        else reject(new Error('DevTools endpoint did not open.'));
      });
    };
    attempt(40);
  });
}

async function main() {
  if (!fs.existsSync(exe)) {
    throw new Error(`Build the app first (npm run dist): ${exe} is missing.`);
  }
  const child = spawn(exe, ['--remote-debugging-port=9222'], { detached: true, stdio: 'ignore' });
  child.unref();
  try {
    await sleep(9000);
    const page = await target();
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    const pending = new Map();
    const pageErrors = [];
    let id = 0;
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
      if (message.method === 'Runtime.exceptionThrown') {
        pageErrors.push(message.params.exceptionDetails.text);
      }
      if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
        pageErrors.push(message.params.entry.text);
      }
    });
    const send = (method, params = {}) => new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const response = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      const details = response.result && response.result.exceptionDetails;
      if (details) {
        throw new Error((details.exception && details.exception.description) || details.text);
      }
      return response.result && response.result.result ? response.result.result.value : undefined;
    };

    await new Promise((resolve) => socket.once('open', resolve));
    await send('Runtime.enable');
    await send('Log.enable');

    // Give the renderer a moment: the window is created before the page loads.
    let lobbyState = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const raw = await evaluate(`JSON.stringify({
        lobby: !document.getElementById('lobby').classList.contains('hidden'),
        practice: !!document.getElementById('practiceBtn'),
        chatPanel: !!document.getElementById('chatPanel'),
        friends: !!document.getElementById('friendsPanel'),
        friendCode: document.getElementById('myFriendCode').textContent
      })`);
      lobbyState = JSON.parse(raw);
      if (lobbyState.lobby && lobbyState.practice) break;
      await sleep(500);
    }
    assert(
      lobbyState && lobbyState.lobby,
      'the lobby is visible on start (close any Police Chase window that is already open and retry)',
    );
    assert(lobbyState.practice, 'the practice button exists');
    assert(lobbyState.chatPanel && lobbyState.friends, 'chat and friends panels exist');
    assert(/^[A-F0-9]{8}$/.test(lobbyState.friendCode), 'a friend code is shown');

    const practice = JSON.parse(await evaluate(`(async () => {
      desiredLetter = 'A';
      await startPractice();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return JSON.stringify({
        game: !document.getElementById('game').classList.contains('hidden'),
        running,
        score: document.getElementById('matchScore').textContent,
        players: Array.from(authoritative.keys()).length,
        bot: authoritative.has('bot')
      });
    })()`));
    assert(practice.game, 'a practice round opens the game screen');
    assert(practice.running, 'the practice round is running');
    assert(practice.players === 2 && practice.bot, 'the bot occupies the second seat');
    assert(/YOU 0 : 0/.test(practice.score), 'the live scoreboard starts at 0 : 0');

    const moved = JSON.parse(await evaluate(`(async () => {
      const before = authoritative.get('bot');
      await new Promise((resolve) => setTimeout(resolve, 800));
      const after = authoritative.get('bot');
      return JSON.stringify({ moved: !!before && !!after && (before.x !== after.x || before.y !== after.y) });
    })()`));
    assert(moved.moved, 'the bot moves on its own');

    const scored = JSON.parse(await evaluate(`(async () => {
      const bot = authoritative.get('bot');
      socket.send(JSON.stringify({ type: 'position', x: bot.x, y: bot.y }));
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return JSON.stringify({
        winner: !document.getElementById('winner').classList.contains('hidden'),
        score: document.getElementById('matchScore').textContent
      });
    })()`));
    assert(scored.winner, 'a caught bot ends the round with a visible result');
    assert(/YOU 1 : 0/.test(scored.score), 'the round win appears in the live scoreboard');

    const menu = JSON.parse(await evaluate(`(async () => {
      leaveRoom();
      await new Promise((resolve) => setTimeout(resolve, 600));
      return JSON.stringify({
        lobby: !document.getElementById('lobby').classList.contains('hidden'),
        score: document.getElementById('matchScore').textContent
      });
    })()`));
    assert(menu.lobby, 'returning to the menu works');
    assert(menu.score === '', 'the scoreboard is cleared when leaving the room');
    assert(pageErrors.length === 0, `no renderer errors (got ${JSON.stringify(pageErrors)})`);

    socket.close();
    console.log('UI smoke test passed.');
  } finally {
    try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch { /* already gone */ }
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
