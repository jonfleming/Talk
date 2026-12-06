const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, Menu, Tray, globalShortcut, ipcMain, nativeImage, Notification, clipboard } = require('electron');
const WebSocket = require('ws');
const config = require('./config');
const foreground = require('./foreground');
const ahkPathDefault = String.raw`C:\Program Files\AutoHotkey\v2\AutoHotkey64.exe`;

const DAEMON_HOST = '127.0.0.1';
const DEFAULT_DAEMON_PORT = 8765;
const DAEMON_CONNECT_TIMEOUT_MS = 30000;

let cfg = config.load();

let tray = null;
let historyWindow = null;
let settingsWindow = null;
let waveformWindow = null;
let daemonProcess = null;
let hotkeyProcess = null;
let socket = null;
let socketOpen = false;
let requestSequence = 0;
const pendingRequests = new Map();
let currentState = { recording: false, model: 'small.en', language: 'en', connected: false, startupError: null };
let daemonFailure = null;
let daemonReadyPromise = null;
let resolveDaemonReady = null;
let daemonPort = DEFAULT_DAEMON_PORT;

function daemonUrl() {
  return `ws://${DAEMON_HOST}:${daemonPort}`;
}

function resetDaemonReadyPromise() {
  daemonReadyPromise = new Promise((resolve) => {
    resolveDaemonReady = resolve;
  });
}

resetDaemonReadyPromise();

// ---------------------------------------------------------------------------
// Tray icon: pure-JS PNG encoder (no native deps, works on all Electron targets)
// ---------------------------------------------------------------------------
const _crcTable = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();

function _crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (const b of buf) crc = _crcTable[(crc ^ b) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function _pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(_crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function _encodePNG(rgba, w, h) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rows = [];
  for (let y = 0; y < h; y++) {
    rows.push(0);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rows.push(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]);
    }
  }
  const compressed = zlib.deflateSync(Buffer.from(rows), { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    _pngChunk('IHDR', ihdr),
    _pngChunk('IDAT', compressed),
    _pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeTrayIcon(recording) {
  const size = 16;
  const rgba = new Uint8Array(size * size * 4); // fully transparent by default
  const [r, g, b] = recording ? [239, 68, 68] : [243, 244, 246];

  function px(x, y) {
    if (x < 0 || x >= size || y < 0 || y >= size) return;
    const i = (y * size + x) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
  }

  // Mic body
  for (let x = 6; x <= 9; x++) px(x, 2);           // top cap
  for (let y = 3; y <= 6; y++) for (let x = 5; x <= 10; x++) px(x, y); // body
  for (let x = 6; x <= 9; x++) px(x, 7);           // bottom cap
  // Arc
  px(4, 8); px(11, 8);                              // arc sides
  for (let x = 4; x <= 11; x++) px(x, 9);          // arc bottom
  // Stem
  px(7, 10); px(8, 10); px(7, 11); px(8, 11);
  // Base
  for (let x = 5; x <= 10; x++) px(x, 12);

  return nativeImage.createFromBuffer(_encodePNG(rgba, size, size));
}

function createTray() {
  tray = new Tray(makeTrayIcon(false));
  tray.setToolTip('Talk');
  refreshTrayMenu();
}

function positionWaveformWindow() {
  if (!waveformWindow) return;

  const { screen } = require('electron');
  const primaryDisplay = screen.getPrimaryDisplay();
  const { x: workAreaX, y: workAreaY, width: workAreaWidth } = primaryDisplay.workArea;

  const [windowWidth] = waveformWindow.getSize();
  const x = Math.floor(workAreaX + ((workAreaWidth - windowWidth) / 2));
  const y = workAreaY;
  waveformWindow.setPosition(x, y);
}

function createWaveformWindow() {
  if (waveformWindow) return;

  const windowWidth = 200;
  const windowHeight = 50;

  waveformWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x: 0,
    y: 0,
    frame: false,
    alwaysOnTop: true,
    transparent: true,
    resizable: false,
    show: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {},
  });

  positionWaveformWindow();

  waveformWindow.loadFile(path.join(__dirname, 'renderer', 'waveform.html'));

  waveformWindow.on('closed', () => {
    waveformWindow = null;
  });
}

function refreshTrayMenu() {
  if (!tray) {
    return;
  }

  const menu = Menu.buildFromTemplate([
    { label: currentState.recording ? 'Stop Dictation' : 'Start Dictation', click: toggleDictation },
    { label: 'History', click: openHistoryWindow },
    { label: 'Settings', click: openSettingsWindow },
    { type: 'separator' },
    { label: currentState.connected ? 'Daemon: connected' : 'Daemon: starting', enabled: false },
    { label: `Hotkey: ${cfg.hotkey}`, enabled: false },
    { label: `Model: ${currentState.model}`, enabled: false },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
}

function broadcastState() {
  if (tray) {
    tray.setImage(makeTrayIcon(currentState.recording));
  }
  refreshTrayMenu();
  BrowserWindow.getAllWindows().forEach((window) => {
    window.webContents.send('state:changed', currentState);
  });

  if (currentState.recording) {
    if (!waveformWindow) createWaveformWindow();
    positionWaveformWindow();
    waveformWindow.show();
  } else {
    if (waveformWindow) waveformWindow.hide();
  }
}

function openHistoryWindow() {
  if (historyWindow) {
    historyWindow.show();
    historyWindow.focus();
    return;
  }

  historyWindow = new BrowserWindow({
    width: 920,
    height: 680,
    title: 'Talk History',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  historyWindow.on('closed', () => {
    historyWindow = null;
  });

  historyWindow.on('focus', () => {
    historyWindow.webContents.send('history:refresh');
  });

  historyWindow.loadFile(path.join(__dirname, 'renderer', 'history.html'));
}

function openSettingsWindow() {
  if (settingsWindow) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 600,
    height: 400,
    title: 'Talk Settings',
    autoHideMenuBar: true,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });

  settingsWindow.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
}

function startDaemon() {
  daemonFailure = null;
  const appPath = app.getAppPath();
  const unpackedAppPath = appPath.replace(/app\.asar$/, 'app.asar.unpacked');
  console.log('App path:', appPath);
  console.log('Daemon project path:', unpackedAppPath);
  
  // Try multiple Python executable options
  const pythonOptions = [];
  
  // Check for environment variable first
  if (process.env.TALK_PYTHON_PATH) {
    pythonOptions.push(process.env.TALK_PYTHON_PATH);
  }
  
  // Check bundled virtual environment inside unpacked app resources
  const localPython = path.join(unpackedAppPath, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(localPython)) {
    const resolvedPath = path.resolve(localPython);
    console.log('Resolved Python path:', resolvedPath);
    pythonOptions.push(resolvedPath);
  }
  
  // Check common Python executables in PATH
  pythonOptions.push('python.exe', 'python3.exe', 'py.exe', 'python');
  
  let pythonCommand = null;
  for (const option of pythonOptions) {
    if (fs.existsSync(option) || !path.isAbsolute(option)) {
      pythonCommand = option;
      break;
    }
  }
  
  if (!pythonCommand) {
    const error = new Error(`No Python executable found. Tried: ${pythonOptions.join(', ')}`);
    console.error(error.message);
    daemonFailure = error;
    currentState = { ...currentState, connected: false, startupError: error.message };
    broadcastState();
    return;
  }
  
  console.log('Using Python:', pythonCommand);

  let daemonCommand = 'uv';
  let daemonArgs = ['run', '--project', unpackedAppPath, 'python', '-m', 'talk_daemon.server'];

  // Prefer the bundled venv python when available, avoid relying on global uv runtime state.
  if (path.isAbsolute(pythonCommand) && fs.existsSync(pythonCommand)) {
    daemonCommand = pythonCommand;
    daemonArgs = ['-m', 'talk_daemon.server'];
  }

  const child = spawn(daemonCommand, daemonArgs, {
    cwd: unpackedAppPath,
    stdio: 'pipe',  // Changed back to 'pipe' for proper event handling
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONPATH: unpackedAppPath,
      TALK_DAEMON_PORT: String(daemonPort),
      TALK_DATABASE_PATH: path.join(app.getPath('userData'), 'talk.db'),
      TALK_MODEL: cfg.model,
      TALK_LANGUAGE: cfg.language,
      PYTHONUNBUFFERED: '1',
    },
  });

  daemonProcess = child;
  console.log('Daemon process spawned, PID:', child.pid);

  child.stdout.on('data', (chunk) => {
    console.log('DAEMON:', chunk.toString().trim());
  });

  child.stderr.on('data', (chunk) => {
    console.error('DAEMON ERROR:', chunk.toString().trim());
  });

  child.on('error', (error) => {
    if (daemonProcess !== child) {
      return;
    }
    console.error(`Failed to start daemon: ${error.message}`);
    daemonFailure = new Error(`Failed to start Talk daemon: ${error.message}`);
    currentState = { ...currentState, connected: false, startupError: daemonFailure.message };
    broadcastState();
    wakeDaemonWaiters();
  });

  child.on('exit', (code) => {
    if (daemonProcess !== child) {
      return;
    }
    console.error(`Daemon exited with code ${code ?? 'unknown'}`);
    daemonProcess = null;
    socketOpen = false;
    daemonFailure = new Error(`Talk daemon exited with code ${code ?? 'unknown'}. Check the terminal for the startup error.`);
    currentState = { ...currentState, connected: false, startupError: daemonFailure.message };
    broadcastState();
    wakeDaemonWaiters();
  });
}

function startHotkey() {
  let ahkPath = process.env.TALK_AHK_PATH;
  if (!ahkPath) {
    // Try common paths
    const possiblePaths = [
      'AutoHotkey.exe', // On PATH
      String.raw`C:\Program Files\AutoHotkey\v2\AutoHotkey64.exe`,
      String.raw`C:\Program Files\AutoHotkey\AutoHotkey.exe`, // v1 fallback
    ];
    for (const path of possiblePaths) {
      if (fs.existsSync(path)) {
        ahkPath = path;
        break;
      }
    }
  }
  if (!ahkPath) {
    console.error('AutoHotkey not found. Hotkey functionality will not work.');
    return;
  }

  const scriptPath = path.join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'scripts', 'hotkey.ahk');

  if (!fs.existsSync(scriptPath)) {
    console.error('Hotkey script not found:', scriptPath);
    return;
  }

  hotkeyProcess = spawn(ahkPath, [scriptPath], {
    cwd: path.dirname(config.configPath()),
    stdio: 'pipe',
    windowsHide: true,
  });

  hotkeyProcess.on('error', (error) => {
    console.error(`Failed to start hotkey AHK: ${error.message}`);
  });

  hotkeyProcess.on('exit', (code) => {
    console.error(`Hotkey AHK exited with code ${code ?? 'unknown'}`);
    hotkeyProcess = null;
  });
}

function failPendingRequests(error) {
  for (const pending of pendingRequests.values()) {
    pending.reject(error);
  }
  pendingRequests.clear();
}

function wakeDaemonWaiters() {
  if (resolveDaemonReady) {
    resolveDaemonReady();
    resolveDaemonReady = null;
  }
}

function connectSocket() {
  const activeSocket = new WebSocket(daemonUrl());
  socket = activeSocket;

  activeSocket.on('open', () => {
    if (socket !== activeSocket) {
      return;
    }
    socketOpen = true;
    currentState = { ...currentState, connected: true, startupError: null };
    broadcastState();
    wakeDaemonWaiters();
    sendCommand('state.get').catch(() => null);
  });

  activeSocket.on('message', (buffer) => {
    if (socket !== activeSocket) {
      return;
    }
    const message = JSON.parse(buffer.toString());
    if (message.id) {
      const pending = pendingRequests.get(message.id);
      if (!pending) {
        return;
      }
      pendingRequests.delete(message.id);
      if (message.ok) {
        pending.resolve(message.data);
      } else {
        pending.reject(new Error(message.error || 'Unknown daemon error'));
      }
      return;
    }

    if (message.event === 'state.changed') {
      currentState = { ...message.data, connected: true, startupError: null };
      broadcastState();
      return;
    }

    if (message.event === 'transcript.final') {
      handleTranscript(message.data).catch((error) => {
        console.error(error);
      });
    }

    if (message.event === 'transcript.partial') {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send('transcript:partial', message.data);
      });
    }
  });

  activeSocket.on('close', () => {
    if (socket !== activeSocket) {
      return;
    }
    socketOpen = false;
    failPendingRequests(new Error('Talk daemon connection closed'));
    currentState = { ...currentState, connected: false };
    broadcastState();
    // A failed attempt before the first open must keep the same promise.
    // Replacing it leaves the History window waiting on a promise that never resolves.
    if (!resolveDaemonReady) {
      resetDaemonReadyPromise();
    }
    if (!app.isQuitting && !daemonFailure) {
      setTimeout(() => {
        if (!socketOpen && !app.isQuitting && !daemonFailure) {
          connectSocket();
        }
      }, 300);
    }
  });

  activeSocket.on('error', (error) => {
    if (socket !== activeSocket) {
      return;
    }
    console.error(`Daemon socket error: ${error.message}`);
    socketOpen = false;
  });
}

async function waitForDaemonConnection(timeoutMs = DAEMON_CONNECT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;

  while (!socketOpen) {
    if (daemonFailure) {
      throw daemonFailure;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const seconds = Math.round(timeoutMs / 1000);
      throw new Error(`Talk daemon did not connect within ${seconds} seconds. Check the terminal for startup errors.`);
    }

    const ready = daemonReadyPromise;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), remaining);
    });

    try {
      await Promise.race([ready, timeout]);
    } catch (error) {
      if (Date.now() >= deadline) {
        const seconds = Math.round(timeoutMs / 1000);
        throw new Error(`Talk daemon did not connect within ${seconds} seconds. Check the terminal for startup errors.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!socketOpen && daemonReadyPromise === ready) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function checkPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.once('error', () => {
      resolve(false);
    });

    server.once('listening', () => {
      server.close(() => resolve(true));
    });

    server.listen(port, DAEMON_HOST);
  });
}

async function findAvailablePort(startPort = DEFAULT_DAEMON_PORT, attempts = 30) {
  for (let index = 0; index < attempts; index += 1) {
    const candidate = startPort + index;
    // Reserve a nearby open port to reduce clashes with stale listeners.
    if (await checkPortAvailable(candidate)) {
      return candidate;
    }
  }

  throw new Error(`No available daemon port found in range ${startPort}-${startPort + attempts - 1}.`);
}

async function sendCommand(command, payload = {}) {
  if (!socket || !socketOpen) {
    await waitForDaemonConnection();
  }

  const id = `req-${++requestSequence}`;
  socket.send(JSON.stringify({ id, command, payload }));
  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
  });
}

async function toggleDictation() {
  const focusPromise = currentState.recording ? null : foreground.queryFocusedApp();
  try {
    const result = await sendCommand('dictation.toggle');
    if (focusPromise && result?.recording && result.sessionId) {
      focusPromise.then((focus) => attachFocusedApp(result.sessionId, focus)).catch(() => null);
    }
    return result;
  } catch (error) {
    if (cfg.notificationsEnabled !== false) {
      new Notification({
        title: 'Talk',
        body: error.message,
      }).show();
    }
  }
}

function attachFocusedApp(sessionId, focus) {
  if (!focus || (!focus.title && !focus.exe)) {
    return null;
  }

  return sendCommand('dictation.set_focus', {
    sessionId,
    focusedTitle: focus.title,
    focusedExe: focus.exe,
  }).then((response) => {
    if (!response?.updated) {
      return response;
    }
    BrowserWindow.getAllWindows().forEach((window) => {
      window.webContents.send('history:refresh');
    });
    return response;
  }).catch(() => null);
}

async function handleTranscript(transcript) {
  const injected = await injectText(transcript.text);
  if (transcript.utteranceId) {
    await sendCommand('history.mark_injected', {
      utteranceId: transcript.utteranceId,
      injected,
    }).catch(() => null);
  }

  BrowserWindow.getAllWindows().forEach((window) => {
    window.webContents.send('transcript:final', { ...transcript, injected });
  });

  if (cfg.notificationsEnabled !== false) {
    const body = injected ? transcript.text : 'Transcript copied to clipboard. AutoHotkey injection not available.';
    new Notification({ title: 'Talk', body, silent: true }).show();
  }
}

async function injectText(text) {
  if (cfg.injectionMode === 'clipboard') {
    clipboard.writeText(text);
    return false;
  }

  let ahkPath = process.env.TALK_AHK_PATH;
  if (!ahkPath) {
    // Try common paths
    const possiblePaths = [
      'AutoHotkey.exe', // On PATH
      String.raw`C:\Program Files\AutoHotkey\v2\AutoHotkey64.exe`,
      String.raw`C:\Program Files\AutoHotkey\AutoHotkey.exe`, // v1 fallback
    ];
    for (const path of possiblePaths) {
      if (fs.existsSync(path)) {
        ahkPath = path;
        break;
      }
    }
  }
  if (!ahkPath) {
    clipboard.writeText(text);
    return false;
  }

  const scriptPath = path.join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'scripts', 'inject.ahk');

  if (!fs.existsSync(scriptPath)) {
    clipboard.writeText(text);
    return false;
  }

  return new Promise((resolve) => {
    const child = spawn(ahkPath, [scriptPath, text], {
      cwd: app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'),
      windowsHide: true,
    });

    child.on('error', () => {
      clipboard.writeText(text);
      resolve(false);
    });

    child.on('exit', (code) => {
      if (code === 0) {
        resolve(true);
        return;
      }
      clipboard.writeText(text);
      resolve(false);
    });
  });
}

function registerHotkeys() {
  globalShortcut.unregisterAll();
  let hotkey = cfg.hotkey;
  
  // Validate hotkey - must have at least one modifier
  const parts = hotkey.split('+');
  const hasModifier = parts.some(part => ['Ctrl', 'Alt', 'Shift', 'Meta', 'Command'].includes(part));
  
  if (!hasModifier || parts.length < 2) {
    console.warn(`Invalid hotkey "${hotkey}", falling back to default`);
    hotkey = 'Ctrl+Alt+D';
    // Update config with valid hotkey
    cfg = config.save({ ...cfg, hotkey });
  }
  
  const ok = globalShortcut.register(hotkey, () => {
    toggleDictation().catch(() => null);
  });
  if (!ok) {
    console.error(`Failed to register hotkey: ${hotkey}`);
  }
}

function setupIpc() {
  ipcMain.handle('history:list', async (_event, { limit }) => {
    const response = await sendCommand('history.list', { limit });
    return response.items;
  });

  ipcMain.handle('state:get', async () => {
    try {
      const daemonState = await sendCommand('state.get');
      currentState = { ...daemonState, connected: true, startupError: null };
    } catch (error) {
      currentState = { ...currentState, connected: false, startupError: error.message };
    }
    refreshTrayMenu();
    return currentState;
  });

  ipcMain.handle('dictation:toggle', async () => toggleDictation());

  ipcMain.handle('config:get', () => cfg);

  ipcMain.handle('config:set', (_event, patch) => {
    cfg = config.save(patch);
    if (patch.hotkey) {
      registerHotkeys();
      refreshTrayMenu();
    }
    if (patch.model || patch.language) {
      // Restart daemon to pick up new model/language
      if (daemonProcess) {
        daemonProcess.kill();
        daemonProcess = null;
      }
      startDaemon();
      connectSocket();
    }
    return cfg;
  });

  ipcMain.handle('settings:open', () => openSettingsWindow());
  ipcMain.handle('settings:close', () => {
    if (settingsWindow) {
      settingsWindow.close();
    }
  });
  ipcMain.handle('app:getVersion', () => app.getVersion());
  ipcMain.handle('app:quit', () => app.quit());
}

app.on('before-quit', () => {
  app.isQuitting = true;
  globalShortcut.unregisterAll();
  if (socket) {
    socket.close();
  }
  if (daemonProcess) {
    daemonProcess.kill();
  }
  if (hotkeyProcess) {
    hotkeyProcess.kill();
  }
  foreground.stop();
  if (waveformWindow) {
    waveformWindow.close();
  }
  if (settingsWindow) {
    settingsWindow.close();
  }
});

app.on('window-all-closed', () => {
  // Prevent app quit when windows are closed, since we have a tray icon
});

app.whenReady().then(async () => {
  foreground.start(path.join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'scripts', 'foreground.ps1'));
  daemonPort = await findAvailablePort();
  startDaemon();
  startHotkey();
  createTray();
  setupIpc();
  registerHotkeys();
  openHistoryWindow();
  connectSocket();
});
