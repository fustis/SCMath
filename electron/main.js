'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

app.setName('SCMath');
const isDev = !app.isPackaged;
const userData = app.getPath('userData');
const dataDir = path.join(userData, 'data');
const tokenPath = path.join(userData, 'token');
let win = null, tray = null, botProc = null, quitting = false, restartTimer = null;
let status = { online: false, username: '', ocr: false, restartedAt: 0, error: '' };
let logs = [];
let pendingUpdate = null;

function seedData() {
  const seed = path.join(app.getAppPath(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const copyRec = (rel, always) => {
    const src = path.join(seed, rel);
    const dst = path.join(dataDir, rel);
    if (!fs.existsSync(src)) return;
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      for (const name of fs.readdirSync(src)) copyRec(path.join(rel, name), always);
      return;
    }
    if (!always && fs.existsSync(dst)) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  };
  // Always refresh static reference data on app updates
  for (const rel of ['catalog.json', 'icon_zm32.json']) copyRec(rel, true);
  copyRec('stalzone-database', true);
  copyRec('tess-cache', false);
  // User-editable files: seed only if absent
  for (const rel of ['default_prices.json', 'auction_prices.json', 'custom_items.json', 'custom_icons']) copyRec(rel, false);
}

function readToken() {
  try { return fs.readFileSync(tokenPath, 'utf8').trim(); } catch (e) { return ''; }
}
function writeToken(t) {
  fs.writeFileSync(tokenPath, t.trim(), { mode: 0o600 });
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function logLine(line) {
  const clean = String(line).replace(/\r/g, '').replace(/\x1b\[[0-9;]*m/g, '');
  if (!clean.trim()) return;
  logs.push(clean);
  if (logs.length > 800) logs = logs.slice(-800);
  if (/SCMath готов:/.test(clean)) {
    status.online = true; status.ocr = false; status.error = '';
    const m = clean.match(/SCMath готов: ([^\s,]+)/); if (m) status.username = m[1];
    pushStatus();
  } else if (/OCR готов/.test(clean)) {
    status.ocr = true; pushStatus();
  } else if (/Ошибка входа|Invalid token|An invalid token/.test(clean)) {
    status.online = false; status.error = 'Токен не подошёл'; pushStatus();
  }
  send('log', clean);
}
function pushStatus() { send('status', { ...status, version: app.getVersion(), tokenSet: !!readToken() }); }

function startBot() {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (botProc) {
    try { botProc.kill(); } catch (e) {}
    botProc = null;
  }
  status.online = false; status.ocr = false; status.error = '';
  if (!readToken()) {
    status.error = 'Токен не указан';
    pushStatus();
    return;
  }
  pushStatus();
  const botJs = path.join(app.getAppPath(), 'bot.js');
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const bundledNode = path.join(process.resourcesPath || '', 'node', nodeName);
  let nodeBin = fs.existsSync(bundledNode) ? bundledNode : (process.env.SCMATH_NODE || (process.platform === 'linux' ? '/usr/bin/node' : 'node'));
  if (!fs.existsSync(nodeBin) && !process.env.SCMATH_NODE && process.platform !== 'win32') nodeBin = 'node';
  const env = { ...process.env, SCMATH_DATA_DIR: dataDir, SCMATH_TOKEN_PATH: tokenPath, OCR_WORKERS: '3' };
  delete env.ELECTRON_RUN_AS_NODE;
  console.log('bot runtime:', nodeBin);
  botProc = spawn(nodeBin, [botJs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const pipe = (stream) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { logLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    stream.on('end', () => { if (buf.trim()) logLine(buf); });
  };
  pipe(botProc.stdout); pipe(botProc.stderr);
  botProc.on('exit', (code, signal) => {
    botProc = null;
    status.online = false; status.ocr = false;
    if (!quitting) {
      status.error = `Бот остановился (код ${code === null ? signal : code}), перезапуск…`;
      pushStatus();
      restartTimer = setTimeout(() => startBot(), 4000);
    }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 900, height: 680, minWidth: 720, minHeight: 520,
    backgroundColor: '#15161a', show: false,
    icon: path.join(__dirname, 'build', 'icon.png'),
    title: 'SCMath',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    if (process.env.SCMATH_SHOT) {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.SCMATH_SHOT, img.toPNG());
        } catch (e) { console.error('shot error', e); }
        quitting = true;
        app.quit();
      }, Number(process.env.SCMATH_SHOT_MS || 3500));
    }
  });
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
}

function createTray() {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
    tray = new Tray(img.resize({ width: 22, height: 22 }));
    tray.setToolTip('SCMath — Discord-бот расчёта подарков');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть SCMath', click: () => { if (win) { win.show(); win.focus(); } } },
      { label: 'Перезапустить бота', click: () => startBot() },
      { type: 'separator' },
      { label: 'Выход', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', () => { if (win) { win.show(); win.focus(); } });
  } catch (e) { console.error('tray error', e); }
}

function setupUpdater() {
  let autoUpdater;
  try { autoUpdater = require('electron-updater').autoUpdater; } catch (e) { return; }
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  const sendUpdate = (st) => { pendingUpdate = st; send('update', st); };
  autoUpdater.on('checking-for-update', () => sendUpdate({ status: 'checking' }));
  autoUpdater.on('update-available', (info) => sendUpdate({ status: 'available', version: info.version }));
  autoUpdater.on('update-not-available', () => sendUpdate({ status: 'none' }));
  autoUpdater.on('error', (err) => sendUpdate({ status: 'error', message: err && err.message ? err.message : String(err) }));
  autoUpdater.on('download-progress', (p) => sendUpdate({ status: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => sendUpdate({ status: 'downloaded', version: info.version }));

  ipcMain.handle('check-update', async () => {
    if (!app.isPackaged) {
      const st = { status: 'dev', version: app.getVersion() };
      send('update', st); return st;
    }
    try {
      const r = await autoUpdater.checkForUpdates();
      return { status: 'checking', version: r && r.updateInfo ? r.updateInfo.version : app.getVersion() };
    } catch (e) {
      const st = { status: 'error', message: e && e.message ? e.message : String(e) };
      send('update', st); return st;
    }
  });
  ipcMain.handle('download-update', async () => {
    try { await autoUpdater.downloadUpdate(); return true; }
    catch (e) { send('update', { status: 'error', message: e && e.message ? e.message : String(e) }); return false; }
  });
  ipcMain.handle('install-update', () => {
    setImmediate(() => { quitting = true; autoUpdater.quitAndInstall(); });
    return true;
  });
  ipcMain.handle('dismiss-update', () => { pendingUpdate = null; return true; });

  if (app.isPackaged) {
    setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 6000);
    setInterval(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 6 * 60 * 60 * 1000);
  }
}

ipcMain.handle('get-state', () => ({ ...status, version: app.getVersion(), tokenSet: !!readToken(), logs, packaged: app.isPackaged, dataDir }));
ipcMain.handle('save-token', (_e, token) => {
  const t = String(token || '').trim();
  if (!t) return { ok: false, error: 'Пустой токен' };
  writeToken(t);
  startBot();
  return { ok: true };
});
ipcMain.handle('restart-bot', () => { startBot(); return true; });
ipcMain.handle('open-data', () => { shell.openPath(dataDir); return true; });
ipcMain.handle('open-repo', () => { shell.openExternal('https://github.com/fustis/SCMath'); return true; });

app.whenReady().then(() => {
  seedData();
  createWindow();
  createTray();
  setupUpdater();
  startBot();
});
app.on('before-quit', () => { quitting = true; if (botProc) { try { botProc.kill(); } catch (e) {} } });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') { /* stay in tray */ } });
process.on('uncaughtException', (e) => { console.error('main error', e); });
