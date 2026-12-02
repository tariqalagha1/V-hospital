/**
 * VH Electron shell.
 *
 * The server is the existing VH backend, spawned as a child process on loopback only; this process
 * owns its lifetime. The renderer is a plain BrowserWindow loading that loopback URL with
 * nodeIntegration disabled, contextIsolation on and sandbox on — the page has no access to Node, and the
 * preload exposes nothing but a version string, so the desktop shell cannot widen the web app's attack
 * surface.
 */

const { app, BrowserWindow, shell, Menu, dialog } = require('electron');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'data', 'logs');
let server = null;
let win = null;
let port = 4173;

const log = (line) => {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, 'vh-electron.log'),
      `${new Date().toISOString()}  ${line}\n`);
  } catch { /* logging must never break startup */ }
};

const portFree = (p) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.once('listening', () => s.close(() => resolve(true)));
  s.listen(p, '127.0.0.1');
});

async function pickPort(start = 4173) {
  for (let p = start; p < start + 20; p++) if (await portFree(p)) return p;
  throw new Error(`no free port in ${start}..${start + 20}`);
}

const waitForServer = (p, timeoutMs = 45000) => new Promise((resolve, reject) => {
  const started = Date.now();
  const tick = () => {
    const socket = net.connect(p, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(); });
    socket.once('error', () => {
      socket.destroy();
      if (Date.now() - started > timeoutMs) return reject(new Error('server did not become ready'));
      setTimeout(tick, 300);
    });
  };
  tick();
});

function startServer() {
  // packaged builds carry the app inside resources/app; in development this is the source tree
  const entry = path.join(ROOT, 'dev.mjs');
  const node = process.env.VH_NODE || 'node';
  server = spawn(node, [entry], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), VH_COOKIE_SECURE: '0', VH_LOG_DIR: LOG_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  server.stdout.on('data', (d) => log('server: ' + String(d).trim().slice(0, 400)));
  server.stderr.on('data', (d) => log('server! ' + String(d).trim().slice(0, 400)));
  server.on('exit', (code) => log('server exited: ' + code));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'VH — Hospital Manager',
    backgroundColor: '#0f172a',
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL(`http://127.0.0.1:${port}/`);
  // links to other origins open in the user's browser, never inside the shell
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`)) { event.preventDefault(); shell.openExternal(url); }
  });
  win.on('closed', () => { win = null; });
}

function shutdown() {
  if (server && !server.killed) {
    log('shutting down the server');
    try { server.kill(); } catch { }
    server = null;
  }
}

app.requestSingleInstanceLock();
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { win.focus(); } });

  app.whenReady().then(async () => {
    try {
      port = Number(process.env.VH_PORT) || await pickPort();
      startServer();
      await waitForServer(port);
      log('ready on port ' + port);
      createWindow();
      app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
    } catch (err) {
      log('startup failed: ' + err.message);
      dialog.showErrorBox('VH could not start', String(err.message));
      app.quit();
    }
  });

  app.on('window-all-closed', () => { shutdown(); app.quit(); });
  app.on('before-quit', shutdown);
  process.on('exit', shutdown);
}
