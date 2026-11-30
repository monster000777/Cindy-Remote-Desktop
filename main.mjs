import { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, powerMonitor, safeStorage, screen, shell } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createSession } from './lib/session.mjs';
import { lanAddresses, lanSettings, send, settings, startBroker } from './lib/broker.mjs';
import { inputLine } from './lib/input.mjs';
import { issueLanCertificate } from './lib/lan-certificates.mjs';
import { lanOffer } from './lib/lan-ice.mjs';
import { startLocalRelay } from './lib/relay-client.mjs';

const ui = (file) => fileURLToPath(new URL('./ui/' + file, import.meta.url));
const native = app.isPackaged ? join(process.resourcesPath, 'InputBridge.exe') : fileURLToPath(new URL('./native/bin/InputBridge.exe', import.meta.url));
let host, capture, bridge, broker, inviteUrl, screensLocked, answered;
let directLanCapture = false;
let switchingListener = false;
let managedLan;
let relay;
const issueCertificate = (address) => issueLanCertificate(join(app.getPath('userData'), 'lan-identity'), address, safeStorage);
let rateStart = 0, inputCount = 0;
const labels = { expired: '已过期，请生成新的配对链接', disconnected: '对方已断开', stopped: '已停止共享', locked: '屏幕锁定或系统休眠，已停止共享', display: '显示器发生变化，已停止共享', failed: '画面或输入连接失败，请重试' };

function clearBridge() {
  const child = bridge;
  bridge = null;
  if (child && !child.stdin.destroyed) child.stdin.end('R\n');
}

const session = createSession({
  onChange(state) {
    if (state.phase !== 'invite') inviteUrl = null;
    if (host && !host.isDestroyed()) host.webContents.send('console:state', snapshot(state));
  },
  onEnd(previous, reason) {
    if (previous.peer?.relayId) relay?.send({ type: 'end', id: previous.peer.relayId });
    else if (relay && previous.token) relay.send({ type: 'cancel', token: previous.token });
    else {
      send(previous.peer, { type: 'ended', message: labels[reason] });
      previous.peer?.close(1000);
    }
    answered = false;
    clearBridge();
    const prior = capture;
    capture = null;
    if (prior && !prior.isDestroyed()) prior.destroy();
  },
});

function snapshot(state) {
  return { phase: state.phase, until: state.until, address: state.address, mode: state.mode, message: labels[state.reason], network: broker && broker.address !== '127.0.0.1', origin: relay?.origin ?? broker?.origin, rootFingerprint: managedLan?.root.fingerprint256, inputAvailable: !relay && existsSync(native), relay: Boolean(relay) };
}

function listen(config) {
  return startBroker(config, session, { canPair: () => !relay, answer(sdp) {
    answered = true;
    capture?.webContents.send('capture:answer', sdp);
  } });
}

async function switchNetwork(enable, choices) {
  if (!broker) return null;
  if (relay) return { error: '请先退出中转模式。' };
  if (switchingListener || session.read().phase !== 'idle') return { error: '请先停止当前共享或撤销邀请，再切换模式。' };
  if ((broker.address !== '127.0.0.1') === enable) return { state: snapshot(session.read()) };
  switchingListener = true;
  try {
    const config = enable ? lanSettings(choices ?? {}) : settings({});
    const identity = enable ? await issueCertificate(config.address) : null;
    const next = await listen(identity ? { ...config, tls: identity.tls } : config);
    if (!broker || !host || host.isDestroyed()) { next.close(); return null; }
    const previous = broker;
    broker = next;
    managedLan = identity && { root: identity.root, renewAt: identity.renewAt };
    previous.close();
    return { state: snapshot(session.read()) };
  } catch (error) {
    if (error.code === 'EADDRINUSE') return { error: '该端口已被占用，请换一个端口。' };
    if (error.code === 'EADDRNOTAVAIL') return { error: '此 IP 已不可用，请重新打开设置并选择可用地址。' };
    if (error.code === 'EACCES') return { error: '系统不允许监听该端口。' };
    if (error.code?.startsWith('ERR_')) return { error: '无法载入自动签发的局域网证书。' };
    return { error: error.message };
  } finally { switchingListener = false; }
}

async function switchRelay(enable) {
  if (!broker || switchingListener || session.read().phase !== 'idle') return { error: '请先停止当前共享或撤销邀请，再切换模式。' };
  if (broker.address !== '127.0.0.1') return { error: '请先关闭局域网模式。' };
  if (!enable) { relay?.close(); relay = null; return { state: snapshot(session.read()) }; }
  if (relay) return { state: snapshot(session.read()) };
  switchingListener = true;
  let next;
  try {
    next = await startLocalRelay({
      request({ token, id }) {
        if (relay !== next) return;
        if (screensLocked || !session.request(token, { relayId: id }, '本机测试浏览器')) next.send({ type: 'end', id });
      },
      ended(id) { if (relay === next && session.read().peer?.relayId === id) session.end('disconnected'); },
      lost() {
        if (relay !== next || !next) return;
        session.end('failed');
        relay = null;
        if (host && !host.isDestroyed()) host.webContents.send('console:state', { ...snapshot(session.read()), message: '本机中转已断开，共享已停止。' });
      },
    });
    if (!broker || !host || host.isDestroyed()) { next.close(); return null; }
    relay = next;
    return { state: snapshot(session.read()) };
  } catch { return { error: '无法启动本机中转。' }; }
  finally { switchingListener = false; }
}

async function refreshLanCertificate() {
  const current = broker;
  switchingListener = true;
  try {
    const identity = await issueCertificate(current.address);
    if (broker !== current) return;
    if (identity.root.fingerprint256 !== managedLan.root.fingerprint256) throw Error('局域网根证书已变化，请重新启用局域网模式并核对信任。');
    current.replaceTls(identity.tls);
    managedLan.renewAt = identity.renewAt;
  } finally { switchingListener = false; }
}

function guardedWindow(options, page) {
  const win = new BrowserWindow({ ...options, webPreferences: { preload: ui('preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, ...options.webPreferences } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  return { win, loaded: win.loadFile(ui(page)) };
}

function belongs(event, win) {
  return win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
}

function startBridge() {
  const child = spawn(native, [], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  bridge = child;
  const failed = () => { if (bridge === child) session.end('failed'); };
  child.once('error', failed);
  child.once('exit', failed);
  child.stdin.on('error', failed);
}

async function startCapture(active, directLan = broker.address !== '127.0.0.1') {
  const { win, loaded } = guardedWindow({ show: false, webPreferences: { partition: 'capture-' + crypto.randomUUID(), backgroundThrottling: false } }, 'capture.html');
  capture = win;
  directLanCapture = directLan;
  const contents = win.webContents;
  if (directLan) contents.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces');
  const authorized = (owner) => owner === contents && capture === win && session.permits(active.peer);
  contents.on('render-process-gone', () => { if (capture === win) session.end('failed'); });
  contents.session.setPermissionCheckHandler((owner, permission, _origin, details) =>
    authorized(owner) && permission === 'media' && details.mediaType !== 'audio' && details.mediaType !== 'video');
  contents.session.setPermissionRequestHandler((owner, permission, callback, details) => {
    callback(authorized(owner) && details.isMainFrame === true && permission === 'media' && details.mediaTypes?.length === 0);
  });
  contents.session.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!request.videoRequested || request.frame !== contents.mainFrame || capture !== win || !session.permits(active.peer)) return callback({});
    try {
      const primary = String(screen.getPrimaryDisplay().id);
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const source = sources.find((candidate) => candidate.display_id === primary) ?? (sources.length === 1 && screen.getAllDisplays().length === 1 ? sources[0] : null);
      callback(capture === win && session.permits(active.peer) && source ? { video: source } : {});
    } catch { callback({}); }
  });
  try {
    await loaded;
    if (capture === win && session.permits(active.peer)) contents.send('capture:start', active.peer.relayId ? 'relay-view' : active.mode);
  } catch { if (capture === win) session.end('failed'); }
}

ipcMain.handle('console:action', async (event, action, choices) => {
  if (!belongs(event, host)) return null;
  const state = session.read();
  switch (action) {
    case 'state': return snapshot(state);
    case 'lan-addresses': return lanAddresses();
    case 'lan-export': {
      if (!managedLan || switchingListener) return false;
      const { root } = managedLan;
      const result = await dialog.showSaveDialog(host, {
        title: '导出局域网根证书（不含私钥）',
        defaultPath: 'Cindy-Remote-LAN.cer',
        filters: [{ name: '根证书', extensions: ['cer'] }],
      });
      if (result.canceled || !result.filePath) return false;
      await writeFile(result.filePath, root.raw);
      return true;
    }
    case 'lan-enable': return switchNetwork(true, choices);
    case 'lan-disable': return switchNetwork(false);
    case 'relay-enable': return switchRelay(true);
    case 'relay-disable': return switchRelay(false);
    case 'relay-copy-code': if (relay && state.phase === 'invite') clipboard.writeText(relay.accessCode); return null;
    case 'invite': {
      if (switchingListener || screensLocked || state.phase === 'pending' || state.phase === 'active') return null;
      if (managedLan && Date.now() >= managedLan.renewAt) {
        try { await refreshLanCertificate(); } catch (error) { return { error: error.message }; }
        if (!broker || screensLocked || session.read() !== state) return null;
      }
      const token = session.invite();
      const currentRelay = relay;
      if (currentRelay && !await currentRelay.publish(token)) {
        if (session.read().token === token) session.end('failed');
        return { error: '无法登记中转邀请，请重试。' };
      }
      const url = (currentRelay?.origin ?? broker.origin) + '/#' + token;
      if (currentRelay) {
        if (session.read().token !== token) return null;
        inviteUrl = url;
        return { url };
      }
      const qr = await QRCode.toDataURL(url, { width: 232, margin: 2 });
      if (session.read().token !== token) return null;
      inviteUrl = url;
      return { qr, url };
    }
    case 'copy': if (inviteUrl) clipboard.writeText(inviteUrl); return null;
    case 'preview': if (inviteUrl) await shell.openExternal(inviteUrl); return null;
    case 'stop': session.end(); return null;
    case 'view':
    case 'control': {
      if (screensLocked || (action === 'control' && (relay || !existsSync(native)))) return null;
      const active = session.approve(action);
      if (!active) return null;
      if (active.peer.relayId && !relay?.send({ type: 'approve', id: active.peer.relayId })) { session.end('failed'); return null; }
      rateStart = 0;
      inputCount = 0;
      if (action === 'control') startBridge();
      void startCapture(active).catch(() => session.end('failed'));
      return null;
    }
    default: return null;
  }
});

ipcMain.on('capture:event', (event, msg) => {
  if (!belongs(event, capture) || !msg) return;
  const current = session.read();
  if (!session.permits(current.peer)) return;
  if (msg.type === 'failed') return session.end('failed');
  if (current.peer.relayId) {
    if (msg.type === 'jpeg') relay?.frame(current.peer.relayId, msg.data);
    return;
  }
  if (msg.type === 'offer' && typeof msg.sdp === 'string' && msg.sdp.length < 90_000) {
    const sdp = directLanCapture ? lanOffer(msg.sdp, broker.address) : msg.sdp;
    if (!sdp) {
      const previous = capture;
      void startCapture(current, false).catch(() => session.end('failed'));
      previous.destroy();
      return;
    }
    return send(current.peer, { type: 'offer', mode: current.mode, sdp });
  }
  if (msg.type !== 'input' || !bridge || !answered || !session.permits(current.peer, true)) return;
  const now = Date.now();
  if (now - rateStart >= 1000) { rateStart = now; inputCount = 0; }
  const line = inputLine(msg.input);
  if (!line) return;
  if (++inputCount > 240 || bridge.stdin.writableLength > 4096) return session.end('failed');
  bridge.stdin.write(line + '\n');
});

app.on('before-quit', () => { session.end(); relay?.close(); relay = null; broker?.close(); broker = null; });
app.on('window-all-closed', () => app.quit());

void app.whenReady().then(async () => {
  if (process.platform !== 'win32') throw Error('此初版只支持 Windows 被控端');
  broker = await listen(settings(process.env));
  const consoleWindow = guardedWindow({ width: 610, height: 675, minWidth: 420, minHeight: 530, title: 'Cindy 远程桌面 · 试用版', autoHideMenuBar: true }, 'host.html');
  host = consoleWindow.win;
  host.on('closed', () => { host = null; session.end(); app.quit(); });
  host.webContents.on('render-process-gone', () => { session.end('failed'); app.quit(); });
  powerMonitor.on('lock-screen', () => { screensLocked = true; session.end('locked'); });
  powerMonitor.on('unlock-screen', () => { screensLocked = false; });
  powerMonitor.on('suspend', () => session.end('locked'));
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, () => session.end('display'));
  await consoleWindow.loaded;
}).catch((error) => {
  dialog.showErrorBox('Cindy 远程桌面无法启动', error.message);
  app.quit();
});
