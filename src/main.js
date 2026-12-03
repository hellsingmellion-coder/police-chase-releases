const path = require('node:path');
const crypto = require('node:crypto');
const { app, BrowserWindow, ipcMain, dialog } = require('electron');

const { createGameServer } = require('./server');
const { startTunnel } = require('./tunnel');
const { makeLink, parseLink, websocketUrl, SCHEME } = require('./link');
const { createStorage } = require('./storage');
const { normalizeRoomConfig } = require('./settings');
const { checkInstallAndRestart } = require('./updater');

let mainWindow = null;
let storage = null;
let activeRoom = null;
let pendingDeepLink = null;

function getBinaryDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'bin')
    : path.join(app.getAppPath(), 'bin');
}

function getIconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(app.getAppPath(), 'assets', 'icon.ico');
}

function send(channel, payload) {
  if (mainWindow && mainWindow.webContents) mainWindow.webContents.send(channel, payload);
}

function handleDeepLink(link) {
  if (!link) return;
  if (mainWindow && mainWindow.webContents) send('deep-link', link);
  else pendingDeepLink = link;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 900,
    minHeight: 620,
    fullscreen: true,
    backgroundColor: '#050a14',
    title: 'Police Chase',
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Alt+Enter switches between fullscreen and a normal window. It is handled
  // here so the shortcut keeps working while the chat box or a slider has
  // focus, and the page never receives the key itself.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key !== 'Enter' || !input.alt) return;
    event.preventDefault();
    if (!mainWindow) return;
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
  });
  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingDeepLink) {
      send('deep-link', pendingDeepLink);
      pendingDeepLink = null;
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    const link = commandLine.find((argument) => argument.startsWith(`${SCHEME}://`));
    if (link) handleDeepLink(link);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.setAsDefaultProtocolClient(SCHEME);
// Keeps the Windows taskbar button associated with the installer's shortcut icon.
if (app.setAppUserModelId) app.setAppUserModelId('com.policechase.desktop');

app.whenReady().then(() => {
  const startupLink = process.argv.find((argument) => argument.startsWith(`${SCHEME}://`));
  if (startupLink) pendingDeepLink = startupLink;
  storage = createStorage(path.join(app.getPath('userData'), 'stats.db'));
  createWindow();

  // Automatic update: check the shared GitHub release once on startup. If a
  // newer build exists it is downloaded, installed silently and the game is
  // relaunched. PC_SKIP_UPDATE prevents a loop after the relaunch.
  setTimeout(() => {
    checkInstallAndRestart({
      currentVersion: app.getVersion(),
      onLog: (text) => send('log', text),
    }).catch((error) => console.error('Update check failed:', error));
  }, 1500);

  // Quit from the game itself: the window closes, the room server and the
  // Cloudflare tunnel are stopped by the window-all-closed handler below.
  ipcMain.on('quit-game', () => app.quit());

  ipcMain.handle('get-stats', () => storage.getStats());
  ipcMain.handle('get-player-id', () => storage.getPlayerId());

  ipcMain.handle('record-result', (_event, result) => {
    const playerId = storage.getPlayerId();
    // When this computer hosts the room, the round result comes from the room
    // server's own record instead of whatever the renderer claims. Practice
    // rounds never enter the statistics.
    if (activeRoom && result && result.matchId) {
      const verified = activeRoom.server.getResult(result.matchId);
      if (!verified || verified.practice) return false;
      const role = verified.roles[playerId];
      if (!role) return false;
      const won = verified.winnerId === playerId;
      return storage.recordMatch({
        matchId: verified.matchId,
        playerId,
        roomId: verified.roomId,
        role,
        result: won ? 'win' : 'loss',
        captures: won && role === 'police',
        escapes: won && role === 'criminal',
        playedAt: verified.playedAt,
      });
    }
    // Guest: the authoritative server belongs to the other player, so the
    // result arrives through the room connection as before.
    const won = result && result.winnerId === playerId;
    return storage.recordMatch({
      matchId: result.matchId,
      playerId,
      roomId: result.roomId,
      role: result.role,
      result: won ? 'win' : 'loss',
      captures: won && result.role === 'police',
      escapes: won && result.role === 'criminal',
      playedAt: result.playedAt,
    });
  });

  ipcMain.handle('create-room', async (_event, requestedSettings) => {
    // Validate on the host process too; the server repeats the same checks.
    const config = normalizeRoomConfig(requestedSettings);
    if (activeRoom) closeRoom();
    const roomId = crypto.randomBytes(6).toString('hex');
    const key = crypto.randomBytes(12).toString('hex');
    try {
      const server = await createGameServer({
        roomId,
        key,
        config,
        onLog: (text) => send('log', text),
      });
      const tunnel = await startTunnel({
        port: server.port,
        binaryDir: getBinaryDir(),
        onLog: (text) => send('log', text),
      });
      activeRoom = { server, tunnel, roomId, key };
      const link = makeLink({ tunnelUrl: tunnel.url, roomId, key });
      const query = new URLSearchParams({ room: roomId, key });
      return {
        link,
        tunnelUrl: tunnel.url,
        roomId,
        config,
        // The host uses the local server directly, avoiding a Cloudflare
        // round-trip for its own cursor; guests use the public tunnel URL.
        localWebsocketUrl: `ws://127.0.0.1:${server.port}/ws?${query.toString()}`,
        websocketUrl: websocketUrl({ tunnelUrl: tunnel.url, roomId, key }),
      };
    } catch (error) {
      closeRoom();
      throw error;
    }
  });

  // Single-player room against the built-in bot: no tunnel is needed because
  // nobody connects from outside.
  ipcMain.handle('create-practice-room', async (_event, requestedSettings) => {
    const config = normalizeRoomConfig({ ...(requestedSettings || {}), mode: 'practice' });
    if (activeRoom) closeRoom();
    const roomId = crypto.randomBytes(6).toString('hex');
    const key = crypto.randomBytes(12).toString('hex');
    try {
      const server = await createGameServer({
        roomId,
        key,
        config,
        onLog: (text) => send('log', text),
      });
      activeRoom = { server, tunnel: null, roomId, key };
      const query = new URLSearchParams({ room: roomId, key });
      return {
        practice: true,
        roomId,
        config,
        localWebsocketUrl: `ws://127.0.0.1:${server.port}/ws?${query.toString()}`,
      };
    } catch (error) {
      closeRoom();
      throw error;
    }
  });

  // A voice call needs STUN always, and TURN when the two players are behind
  // strict NAT. TURN credentials are never shipped in the app: they are read
  // from the environment so a server can be added without a rebuild.
  ipcMain.handle('get-rtc-config', () => {
    const iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
    if (process.env.PC_TURN_URL) {
      iceServers.push({
        urls: process.env.PC_TURN_URL,
        username: process.env.PC_TURN_USERNAME || '',
        credential: process.env.PC_TURN_CREDENTIAL || '',
      });
    }
    return { iceServers };
  });

  ipcMain.handle('parse-invite', (_event, text) => {
    const details = parseLink(text);
    return { websocketUrl: websocketUrl(details), roomId: details.roomId };
  });

  ipcMain.handle('close-room', () => {
    closeRoom();
    return true;
  });

  ipcMain.handle('list-maps', () => storage.listMaps());
  ipcMain.handle('save-map', (_event, map) => storage.saveMap(map));
  ipcMain.handle('rename-map', (_event, id, name) => storage.renameMap(id, name));
  ipcMain.handle('delete-map', (_event, id) => storage.deleteMap(id));

  ipcMain.handle('get-friend-code', () => storage.getFriendCode());
  ipcMain.handle('list-friends', () => storage.listFriends());
  ipcMain.handle('add-friend', (_event, friend) => storage.addFriend(friend));
  ipcMain.handle('rename-friend', (_event, id, name) => storage.renameFriend(id, name));
  ipcMain.handle('delete-friend', (_event, id) => storage.deleteFriend(id));
  ipcMain.handle('friend-for-player', (_event, playerId) => storage.friendForPlayerId(playerId));

  ipcMain.handle('backup-stats', async () => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Backup statistics',
      defaultPath: 'police-chase-stats.db',
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
    });
    if (result.canceled) return false;
    storage.backup(result.filePath);
    return true;
  });

  ipcMain.handle('restore-stats', async () => {
    // Statistics/friends live in the same database file, so a restored backup
    // also restores the friends list.
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Restore statistics',
      properties: ['openFile'],
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
    });
    if (result.canceled || !result.filePaths[0]) return false;
    storage.restore(result.filePaths[0]);
    return true;
  });
});

function closeRoom() {
  if (!activeRoom) return;
  try { activeRoom.tunnel.stop(); } catch { /* ignore */ }
  try { activeRoom.server.close(); } catch { /* ignore */ }
  activeRoom = null;
}

app.on('window-all-closed', () => {
  closeRoom();
  if (storage) storage.close();
  app.quit();
});
