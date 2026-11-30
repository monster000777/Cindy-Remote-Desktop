const { app, BrowserWindow, dialog } = require('electron');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');
const { readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { get } = require('node:https');
const { once } = require('node:events');
const WebSocket = require('ws');
const { setTimeout: pause } = require('node:timers/promises');

const eventually = async (fn, message) => {
  const until = Date.now() + 14000;
  while (Date.now() < until) {
    const result = await fn();
    if (result) return result;
    await pause(100);
  }
  throw new Error(message);
};

async function verifyLan(hostJS, address, certPath, keyPath) {
  const blocker = createServer();
  const originalDialog = dialog.showOpenDialog;
  dialog.showOpenDialog = async (_window, options) => ({ canceled: false, filePaths: [options.title.includes('证书') ? certPath : keyPath] });
  try {
    blocker.listen(0, address);
    await once(blocker, 'listening');
    const port = blocker.address().port;
    const state = () => hostJS("window.remoteConsole.action('state')");
    const initial = await state();
    const changePort = (value) => hostJS("document.getElementById('lan-port').value = " + JSON.stringify(value) + "; document.getElementById('lan-port').dispatchEvent(new Event('input'))");
    const click = (name) => hostJS("document.getElementById(" + JSON.stringify(name) + ").click()");
    await hostJS("document.getElementById('lan-address').value = " + JSON.stringify(address));
    await changePort(port);
    await click('lan-cert');
    await eventually(() => hostJS("document.getElementById('lan-cert-name').textContent !== '未选择'"), 'certificate selection not shown');
    await click('lan-key');
    await eventually(() => hostJS("!document.getElementById('lan-enable').disabled"), 'LAN enable button did not become available');
    await click('lan-enable');
    await eventually(() => hostJS("document.getElementById('lan-result').textContent.includes('端口已被占用')"), 'bind failure not reported');
    assert.equal((await state()).origin, initial.origin);
    await new Promise((resolveClose) => blocker.close(resolveClose));
    await click('lan-enable');
    await eventually(() => hostJS("!document.getElementById('lan-active').hidden"), 'LAN active state not shown');
    const origin = 'https://' + address + ':' + port;
    assert.equal((await state()).origin, origin);
    const ca = readFileSync(certPath);
    const fetchStatus = () => new Promise((resolveStatus, reject) => {
      const request = get(origin, { ca, agent: false }, (response) => { response.resume(); resolveStatus(response.statusCode); });
      request.on('error', reject);
      request.setTimeout(2000, () => request.destroy(new Error('TLS probe timed out')));
    });
    assert.equal(await fetchStatus(), 200);
    const { url } = await hostJS("window.remoteConsole.action('invite')");
    assert.equal(new URL(url).origin, origin);
    assert.match((await hostJS("window.remoteConsole.action('lan-disable')")).error, /撤销邀请/);
    const peer = new WebSocket(origin.replace(/^https/, 'wss') + '/signal', { ca, origin, handshakeTimeout: 2000 });
    await once(peer, 'open');
    const message = once(peer, 'message');
    peer.send(JSON.stringify({ type: 'pair', token: new URL(url).hash.slice(1) }));
    assert.equal(JSON.parse((await message)[0]).type, 'pending');
    const disconnected = once(peer, 'close');
    await click('stop');
    await disconnected;
    await click('lan-disable');
    await eventually(async () => !(await state()).network, 'failed to return to loopback');
    assert.match((await state()).origin, /^http:\/\/127\.0\.0\.1:/);
    await assert.rejects(fetchStatus, { code: 'ECONNREFUSED' });
    console.log('LAN: IP/certificate UI, port conflict rollback, HTTPS/WSS pairing, and listener teardown passed');
  } finally {
    if (blocker.listening) blocker.close();
    dialog.showOpenDialog = originalDialog;
  }
}

async function run() {
  if (process.env.REMOTE_LISTEN || process.env.REMOTE_CERT || process.env.REMOTE_KEY) throw Error('Smoke test requires private loopback defaults');
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (details) => {
      if (details.message?.startsWith('Capture ')) console.error(details.message);
    });
  });
  await import(pathToFileURL(resolve(__dirname, '../main.mjs')).href);
  const host = await eventually(() => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/host.html')), 'host window not ready');
  const hostJS = (source) => host.webContents.executeJavaScript(source);
  await eventually(() => hostJS("document.getElementById('status').textContent.includes('还未共享桌面')"), 'host not ready');
  await hostJS("document.getElementById('lan-panel').open = true");
  await eventually(() => hostJS("document.getElementById('lan-address').options[0].text !== '正在读取地址…'"), 'LAN IP options not loaded');
  assert.equal(await hostJS("document.getElementById('lan-enable').disabled"), true);
  if (process.env.LAN_SMOKE_ADDRESS) await verifyLan(hostJS, process.env.LAN_SMOKE_ADDRESS, process.env.LAN_SMOKE_CERT, process.env.LAN_SMOKE_KEY);
  await hostJS("document.getElementById('lan-panel').open = false");
  if (process.env.PREVIEW_PNG) writeFileSync(process.env.PREVIEW_PNG, (await host.webContents.capturePage()).toPNG());
  for (const mode of ['view', 'control']) {
    const { url } = await hostJS("window.remoteConsole.action('invite')");
    assert.match(url, /^http:\/\/127\.0\.0\.1:/);
    const viewer = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, sandbox: true } });
    await viewer.loadURL(url);
    const browserJS = (source) => viewer.webContents.executeJavaScript(source);
    await eventually(() => browserJS("document.getElementById('status').textContent.includes('等待被控电脑批准')"), 'viewer did not reach pending');
    assert.equal(await browserJS("document.querySelector('video').srcObject === null"), true);
    await hostJS("window.remoteConsole.action(" + JSON.stringify(mode) + ")");
    const status = () => browserJS("document.getElementById('status').textContent");
    try {
      const dimensions = await eventually(async () => {
        const label = await status();
        if (!label.includes('正在连接') && !label.includes('等待') && !label.includes('已连接')) throw Error(label);
        return browserJS("document.querySelector('video').videoWidth > 0 && document.querySelector('video').videoWidth + 'x' + document.querySelector('video').videoHeight");
      }, 'no decoded video');
      await eventually(() => browserJS("document.getElementById('text-form').hidden === " + (mode === 'view')), 'input channel not in expected state');
      console.log(mode + ': received video ' + dimensions + ', correct control state');
    } finally { await hostJS("window.remoteConsole.action('stop')"); }
    await eventually(() => browserJS("document.querySelector('video').srcObject === null"), 'video persisted after revocation');
    viewer.destroy();
  }
}

run().then(() => app.quit(), (error) => { console.error(error); app.exit(1); });
