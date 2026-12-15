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

// Persistent state lives in the Windows application-data folder, never inside the installation
// directory: an upgrade replaces the install folder, and Program Files is not writable.
app.setName('VH Hospital Manager');
// %LOCALAPPDATA%, not Roaming: a clinical SQLite database must not travel with a roaming profile,
// and Electron's userData defaults to %APPDATA% (Roaming).
const DATA_ROOT = process.env.VH_DATA_DIR
  || path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'VH Hospital Manager', 'data');
const LOG_DIR = path.join(DATA_ROOT, 'logs');
const DB_PATH = path.join(DATA_ROOT, 'vh.db');
const DOCS_DIR = path.join(DATA_ROOT, 'documents');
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

function prepareDataDir() {
  // create the folders up front, and bring an older in-install database across exactly once
  for (const dir of [DATA_ROOT, LOG_DIR, DOCS_DIR]) fs.mkdirSync(dir, { recursive: true });
  // bring forward a database from an earlier location: an older in-install file, or the Roaming folder
  // this build used before the move to Local. Copy once; never delete the source.
  const candidates = [
    path.join(ROOT, 'data', 'vh.db'),
    path.join(process.env.APPDATA || '', 'VH Hospital Manager', 'data', 'vh.db'),
  ];
  if (!fs.existsSync(DB_PATH)) {
    for (const legacy of candidates) {
      if (legacy && fs.existsSync(legacy) && legacy !== DB_PATH) {
        fs.copyFileSync(legacy, DB_PATH);
        log('imported an existing database from ' + legacy);
        break;
      }
    }
  }
}

// Desktop secret source: a random passphrase in a protected file under the data directory (mode 0600),
// never a shared constant baked into the binary. The database stores only ciphertext.
function ensureDesktopKeyFile() {
  const dir = path.join(DATA_ROOT, 'secrets');
  const file = path.join(dir, 'vh.key');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) {
    const { randomBytes } = require('node:crypto');
    fs.writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600 });
    log('created desktop secret key file');
  }
  return file;
}

function startServer() {
  // packaged builds carry the app inside resources/app; in development this is the source tree
  const entry = path.join(ROOT, 'start.mjs');
  // Electron 31 ships Node 20, which has no node:sqlite, so the backend must run on its own runtime:
  // the bundled Node 22 in the packaged app, or whatever VH_NODE/PATH points at in development.
  const bundled = app.isPackaged ? path.join(process.resourcesPath, 'node', 'node.exe') : null;
  const node = process.env.VH_NODE || (bundled && fs.existsSync(bundled) ? bundled : 'node');
  log('using runtime ' + node);
  server = spawn(node, [entry], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      VH_MODE: 'desktop',
      VH_HOST: '127.0.0.1',
      PORT: String(port),
      VH_KEY_PASSPHRASE_FILE: ensureDesktopKeyFile(),
      VH_LOG_DIR: LOG_DIR,
      VH_DB: DB_PATH,
      VH_DOCUMENTS_DIR: DOCS_DIR,
      VH_DATA_DIR: DATA_ROOT,
    },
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
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL(`http://127.0.0.1:${port}/`);
  // development-only verification hook: capture the window and, when a scenario is named, drive the
  // real renderer through it. Never referenced by a release start path.
  win.webContents.on('did-finish-load', async () => {
    const target = process.env.VH_CAPTURE;
    const scenario = process.env.VH_VERIFY;
    if (!target && !scenario) return;
    try {
      await new Promise((r) => setTimeout(r, 2500));
      if (target) {
        const image = await win.webContents.capturePage();
        fs.writeFileSync(target, image.toPNG());
        log('captured window to ' + target);
      }
      if (scenario && scenario !== '0') {
        const { run } = require('./verify.cjs');
        await run({
          win, fs, log,
          outDir: path.dirname(scenario),
          scenario: process.env.VH_VERIFY_SCENARIO || 'sign-in',
          outFile: scenario,
        });
      }
    } catch (err) { log('verification failed: ' + err.message); }
  });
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
      prepareDataDir();
      startServer();
      await waitForServer(port);
      log('ready on port ' + port + ' | data ' + DATA_ROOT);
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
