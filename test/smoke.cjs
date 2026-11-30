const { app, BrowserWindow, clipboard, dialog, safeStorage, session } = require('electron');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { join, resolve } = require('node:path');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { X509Certificate } = require('node:crypto');
const { createServer } = require('node:net');
const { get } = require('node:https');
const { once } = require('node:events');
const WebSocket = require('ws');
const { setTimeout: pause } = require('node:timers/promises');

const eventually = async (fn, message, timeout = 14000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await fn();
    if (result) return result;
    await pause(100);
  }
  throw new Error(message);
};

function observeLanCandidates(selectedAddress, blockMdns) {
  const rewrite = (sdp, retained) => sdp.replace(/^(a=candidate:\S+ +[0-9]+ +\S+ +[0-9]+ +)(\S+)/gm,
    (_line, prefix, address) => prefix + (address === retained ? address : crypto.randomUUID() + '.local'));
  const setRemote = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function (description) {
    window.remoteOffer = description.sdp;
    if (!blockMdns) return setRemote.call(this, description);
    return setRemote.call(this, { type: description.type, sdp: rewrite(description.sdp, selectedAddress) });
  };
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (!blockMdns) return send.call(this, data);
    const message = JSON.parse(data);
    if (message.type !== 'answer') return send.call(this, data);
    message.sdp = rewrite(message.sdp);
    window.maskedAnswer = /^a=candidate:.* \S+\.local /m.test(message.sdp);
    return send.call(this, JSON.stringify(message));
  };
}

function gateScreenPlayback(reject) {
  const screen = document.querySelector('video');
  const play = screen.play.bind(screen);
  screen.autoplay = false;
  screen.play = () => {
    if (navigator.userActivation.isActive && !window.holdManualPlayback) return play();
    if (navigator.userActivation.isActive) return new Promise(() => {});
    if (!reject) return new Promise(() => {});
    window.screenAutoplayRejected = true;
    return Promise.reject(new DOMException('Simulated browser autoplay policy', 'NotAllowedError'));
  };
}

async function verifyViewerControls(contents, mode) {
  const browserJS = (source) => contents.executeJavaScript(source);
  await browserJS(
    "window.sentInput = []; const original = RTCDataChannel.prototype.send; " +
    "RTCDataChannel.prototype.send = function (data) { " +
    "if (this.label === 'input') window.sentInput.push(JSON.parse(data)); else original.call(this, data); }; void 0;"
  );
  const events = () => browserJS('window.sentInput.splice(0)');
  const click = (id) => browserJS('document.getElementById(' + JSON.stringify(id) + ').click()');
  const center = () => browserJS(
    '(() => { const stage = document.querySelector("#stage").getBoundingClientRect(); ' +
    'return { x: Math.round(stage.x + stage.width / 2), y: Math.round(stage.y + stage.height / 2) }; })()'
  );
  const transform = () => browserJS('document.querySelector("video").style.transform');
  const kinds = (list) => list.map((event) => event.kind);
  const protocol = contents.debugger;
  protocol.attach('1.3');
  try {
    const mouse = (type, point, extra) => protocol.sendCommand('Input.dispatchMouseEvent', { type, ...point, ...extra });
    const desktop = await center();
    await mouse('mouseWheel', desktop, { deltaX: 0, deltaY: -40, modifiers: 2 });
    await eventually(async () => !(await transform()).endsWith('scale(1)'), 'Ctrl-wheel did not zoom');
    await mouse('mousePressed', desktop, { button: 'left', buttons: 1, clickCount: 1 });
    await mouse('mouseReleased', desktop, { button: 'left', buttons: 0, clickCount: 1 });
    const desktopInput = await events();
    assert.deepEqual(kinds(desktopInput), mode === 'control' ? ['down', 'up'] : []);
    for (const item of desktopInput) assert.ok(Math.abs(item.x - .5) < .01 && Math.abs(item.y - .5) < .01);
    await click('fit');
    assert.ok((await transform()).endsWith('scale(1)'));

    await protocol.sendCommand('Emulation.setDeviceMetricsOverride', { width: 360, height: 700, deviceScaleFactor: 2, mobile: true });
    await eventually(() => browserJS('innerWidth === 360'), 'mobile viewport not applied');
    const middle = await center();
    const finger = (id, x, y) => ({ id, x: middle.x + x, y: middle.y + y });
    const touch = (type, ...touchPoints) => protocol.sendCommand('Input.dispatchTouchEvent', { type, touchPoints });
    await touch('touchStart', finger(0, -30, 0), finger(1, 30, 0));
    await touch('touchMove', finger(0, -72, 0), finger(1, 72, 0));
    await touch('touchEnd');
    assert.ok((await transform()).endsWith('scale(2.4)'), 'two fingers did not pinch-zoom');
    assert.deepEqual(await events(), [], 'pinch must not send remote input');

    const tap = async () => { await touch('touchStart', finger(0, 0, 0)); await touch('touchEnd'); };
    if (mode === 'control') {
      assert.equal(await browserJS('document.getElementById("trackpad")?.hidden'), false, 'viewer has no touchpad mode');
    }
    if (mode === 'view') {
      await tap();
      await click('keyboard');
      await click('right-click');
      await click('trackpad');
      assert.equal(await browserJS('document.getElementById("pad-controls").hidden'), true);
      assert.deepEqual(await events(), [], 'view-only must not send remote input');
      assert.equal(await browserJS('document.getElementById("text-form").hidden'), true);
      return;
    }

    await click('pan');
    const zoomed = await transform();
    await touch('touchStart', finger(0, 0, 0));
    await touch('touchMove', finger(0, 60, 0));
    await touch('touchEnd');
    assert.notEqual(await transform(), zoomed, 'single-finger pan did not move the zoomed image');
    assert.deepEqual(await events(), []);
    await click('pan');
    await click('fit');

    await click('right-click');
    await tap();
    await tap();
    assert.deepEqual((await events()).map(({ kind, button }) => [kind, button]), [['down', 2], ['up', 2], ['down', 0], ['up', 0]]);

    await touch('touchStart', finger(0, -30, 0), finger(1, 30, 0));
    await touch('touchMove', finger(0, -30, 64), finger(1, 30, 64));
    await touch('touchEnd');
    const scroll = await events();
    assert.equal(scroll[0]?.kind, 'move');
    assert.ok(scroll.slice(1).every((event) => event.kind === 'wheel' && event.delta > 0));
    assert.equal(scroll.slice(1).reduce((sum, event) => sum + event.delta, 0), 240);

    await touch('touchStart', finger(0, 0, 0));
    await touch('touchMove', finger(0, 30, 0));
    await touch('touchStart', finger(0, 30, 0), finger(1, -30, 0));
    await touch('touchEnd');
    assert.deepEqual(kinds(await events()).filter((kind) => kind !== 'move'), ['down', 'release']);
    await touch('touchStart', finger(0, 0, 0));
    await touch('touchMove', finger(0, 25, 0));
    await touch('touchCancel');
    assert.deepEqual(kinds(await events()).filter((kind) => kind !== 'move'), ['down', 'release']);

    await click('keyboard');
    assert.equal(await browserJS('document.activeElement.id'), 'text');
    await browserJS('document.getElementById("text").value = "中文"; document.getElementById("text-form").requestSubmit();');
    await browserJS('document.querySelector(\'[data-key="Enter"]\').click()');
    assert.deepEqual(await events(), [{ kind: 'text', text: '中文' }, { kind: 'key', code: 'Enter' }]);
    await click('keyboard');
    assert.equal(await browserJS('document.getElementById("text-form").hidden'), true);

    const marker = () => browserJS('document.getElementById("pad-cursor").getBoundingClientRect().toJSON()');
    const centerOf = (selector) => browserJS('(() => { const box = document.querySelector(' + JSON.stringify(selector) +
      ').getBoundingClientRect(); return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }; })()');
    await click('trackpad');
    assert.equal(await browserJS('document.getElementById("pad-controls").hidden'), false);
    const origin = await marker();
    await tap();
    assert.deepEqual(await events(), [], 'touchpad tap must not click or teleport the cursor');
    const slide = async (leftButton) => {
      const fingers = leftButton ? [leftButton] : [];
      await touch('touchStart', ...fingers, finger(0, -80, -100));
      await touch('touchMove', ...fingers, finger(0, -40, -80));
      if (!leftButton) await touch('touchEnd');
    };
    await slide();
    const cursor = await marker();
    assert.ok(Math.abs(cursor.x - origin.x - 40) < 1 && Math.abs(cursor.y - origin.y - 20) < 1);
    const moved = await events();
    assert.ok(moved.length > 0 && moved.every((item) => item.kind === 'move'));
    const position = moved.at(-1);
    assert.ok(position.x > .5 && position.y > .5);

    const left = { id: 1, ...await centerOf('[data-mouse="0"]') };
    const right = { id: 1, ...await centerOf('[data-mouse="2"]') };
    await touch('touchStart', right);
    await touch('touchEnd');
    const rightClick = await events();
    assert.deepEqual(rightClick, [{ ...position, kind: 'down', button: 2 }, { ...position, kind: 'up', button: 2 }]);
    await touch('touchStart', left);
    await slide(left);
    await touch('touchEnd');
    const drag = await events();
    assert.equal(drag[0].kind, 'down');
    assert.equal(drag[0].button, 0);
    assert.ok(drag.some((event) => event.kind === 'move' && event.x > drag[0].x));
    assert.equal(drag.at(-1).kind, 'up');
    assert.ok(drag.at(-1).x > drag[0].x);
    await touch('touchStart', left);
    await touch('touchCancel');
    assert.deepEqual(kinds(await events()), ['down', 'release']);
    await touch('touchStart', { id: 0, ...await centerOf('[data-wheel="-120"]') });
    await touch('touchEnd');
    const wheel = await events();
    assert.deepEqual(kinds(wheel), ['move', 'wheel']);
    assert.equal(wheel[0].x, drag.at(-1).x);
    assert.equal(wheel[1].delta, -120);

    await click('fit');
    await touch('touchStart', finger(0, -122, 0), finger(1, -74, 0));
    await touch('touchMove', finger(0, -177, 0), finger(1, -27, 0));
    await touch('touchEnd');
    assert.ok((await transform()).endsWith('scale(3.125)'));
    assert.deepEqual(await events(), [], 'touchpad pinch must not send remote input');
    const stageBox = await browserJS('document.getElementById("stage").getBoundingClientRect().toJSON()');
    const zoomedCursor = await marker();
    const cursorCenterX = zoomedCursor.x + zoomedCursor.width / 2;
    assert.ok(cursorCenterX > stageBox.left && cursorCenterX < stageBox.right, 'zoom clipped the touchpad cursor');
    const picture = await browserJS('(() => { const video = document.getElementById("screen"), box = video.getBoundingClientRect();' +
      'return { centerX: box.x + box.width / 2, width: Math.min(box.width, box.height * video.videoWidth / video.videoHeight) }; })()');
    await touch('touchStart', left);
    await touch('touchEnd');
    const zoomedClick = await events();
    assert.deepEqual(kinds(zoomedClick), ['down', 'up']);
    assert.ok(zoomedClick.every((event) => Math.abs(picture.centerX + (event.x - .5) * picture.width - cursorCenterX) < 1));

    await protocol.sendCommand('Emulation.setDeviceMetricsOverride', { width: 700, height: 360, deviceScaleFactor: 2, mobile: true });
    await eventually(() => browserJS('innerWidth === 700'), 'landscape viewport not applied');
    for (const selector of ['[data-mouse="0"]', '[data-mouse="2"]', '[data-wheel="120"]']) {
      const bounds = await centerOf(selector);
      assert.ok(bounds.x > 0 && bounds.x < 700 && bounds.y > 0 && bounds.y < 360);
    }
    await click('trackpad');
    assert.equal(await browserJS('document.getElementById("pad-controls").hidden'), true);
  } finally {
    protocol.detach();
  }
}

async function verifyLanVideo(hostJS, origin, address, certificate, mode, expectFallback, playbackPolicy) {
  const browserSession = session.fromPartition('lan-viewer-' + mode);
  browserSession.setCertificateVerifyProc((request, callback) => {
    callback(request.hostname === address && new X509Certificate(request.certificate.data).fingerprint256 === certificate ? 0 : -3);
  });
  const viewer = new BrowserWindow({ show: false, webPreferences: { session: browserSession, backgroundThrottling: false, sandbox: true } });
  try {
    const { url } = await hostJS("window.remoteConsole.action('invite')");
    assert.equal(new URL(url).origin, origin);
    await viewer.loadURL(url);
    const browserJS = (source) => viewer.webContents.executeJavaScript(source);
    await browserJS('(' + observeLanCandidates.toString() + ')(' + JSON.stringify(address) + ', ' + !expectFallback + ')');
    if (playbackPolicy) await browserJS('(' + gateScreenPlayback.toString() + ')(' + (playbackPolicy === 'blocked') + ')');
    const status = () => browserJS("document.getElementById('status').textContent");
    const playVisible = () => browserJS("document.getElementById('play-screen')?.hidden === false");
    const tapPlay = () => viewer.webContents.executeJavaScript("document.getElementById('play-screen').click()", true);
    const playing = mode === 'control' ? '已连接 · 可以操作' : '已连接 · 仅观看';
    await eventually(async () => (await status()).includes('等待被控电脑批准'), 'LAN viewer did not reach pending');
    assert.equal(await browserJS("document.querySelector('video').srcObject === null"), true);
    await hostJS("window.remoteConsole.action(" + JSON.stringify(mode) + ")");
    if (playbackPolicy === 'revoked') {
      await eventually(async () => (await status()) === '已连接 · 等待画面…', 'not waiting for first frame');
      await hostJS("window.remoteConsole.action('stop')");
      await eventually(async () => (await status()) === '已停止共享', 'revocation before first frame not reported');
      await pause(6200);
      assert.equal(await status(), '已停止共享');
      assert.equal(await playVisible(), false);
      assert.equal(await browserJS("document.querySelector('video').srcObject === null"), true);
      console.log('LAN revocation before first frame: no stale playback UI after timeout');
      return;
    }
    if (playbackPolicy) {
      await eventually(playVisible, 'autoplay ' + playbackPolicy + ': no manual play button', 11000);
      assert.equal(await browserJS("document.querySelector('video').paused"), true);
      if (playbackPolicy === 'blocked') {
        assert.equal(await browserJS('window.screenAutoplayRejected'), true);
        assert.match(await status(), /浏览器未自动播放/);
        await browserJS('window.holdManualPlayback = true');
        await tapPlay();
        await eventually(async () => (await status()).includes('已连接，但画面未开始播放'), 'delayed manual retry left a stale autoplay message', 11000);
        await browserJS('window.holdManualPlayback = false');
      } else assert.match(await status(), /已连接，但画面未开始播放/);
      await tapPlay();
    }
    const dimensions = await eventually(async () => {
      const label = await status();
      if (!label.includes('等待') && !label.includes('正在连接') && !label.includes('已连接') && !label.includes('未自动播放')) throw Error('LAN ' + mode + ': ' + label);
      if (label !== playing) return false;
      return browserJS("!document.querySelector('video').paused && document.querySelector('video').videoWidth > 0 && document.querySelector('video').videoWidth + 'x' + document.querySelector('video').videoHeight");
    }, 'LAN did not decode video without mDNS', 18000);
    assert.equal(await playVisible(), false);
    if (!expectFallback) assert.equal(await browserJS('window.maskedAnswer'), true, 'LAN viewer did not send masked answer');
    await eventually(() => browserJS("document.getElementById('keyboard').hidden === " + (mode === 'view')), 'LAN input channel not in expected state');
    if (!expectFallback && !playbackPolicy) {
      await eventually(() => browserJS("document.getElementById('view-tools')?.hidden === false"), 'viewer is missing zoom and fit controls');
      assert.equal(await browserJS("document.getElementById('text-form').hidden"), true, 'keyboard panel should start collapsed');
      await verifyViewerControls(viewer.webContents, mode);
      console.log('LAN ' + mode + ': desktop and mobile viewer interactions passed');
    }
    const candidates = (await browserJS('window.remoteOffer')).match(/^a=candidate:.*$/gm);
    assert.ok(candidates?.length);
    const hosts = candidates.map((line) => line.split(/\s+/)[4]);
    if (expectFallback) assert.ok(hosts.some((host) => host.endsWith('.local')), 'LAN offer did not fall back to mDNS');
    else assert.ok(hosts.every((host) => host === address), 'LAN offer advertised another address');
    console.log('LAN ' + mode + ': video ' + dimensions + ' and correct input state ' + (expectFallback ? 'with mDNS fallback' : 'without mDNS'));
    if (playbackPolicy) console.log('LAN manual playback recovered from ' + playbackPolicy + ' autoplay');
    if (playbackPolicy === 'blocked') {
      await browserJS("document.querySelector('video').pause()");
      await eventually(playVisible, 'no resume button after playback paused');
      assert.match(await status(), /画面已暂停/);
      const pausedAt = await browserJS("document.querySelector('video').currentTime");
      await tapPlay();
      await eventually(async () => (await status()) === playing, 'manual playback did not resume after pause');
      assert.equal(await playVisible(), false);
      await eventually(() => browserJS('!document.querySelector("video").paused && document.querySelector("video").currentTime > ' + pausedAt), 'resumed video did not advance');
      await browserJS("document.querySelector('video').pause()");
      await eventually(playVisible, 'no resume button after second pause');
    }
    await hostJS("window.remoteConsole.action('stop')");
    await eventually(() => browserJS("document.querySelector('video').srcObject === null"), 'LAN video persisted after revocation');
    assert.equal(await playVisible(), false);
    assert.equal(await browserJS("document.getElementById('view-tools').hidden"), true);
    assert.equal(await browserJS("document.getElementById('pad-controls').hidden"), true);
  } catch (error) {
    console.error(await viewer.webContents.executeJavaScript('({status: document.querySelector("#status")?.textContent, candidateCount: window.remoteOffer?.match(/^a=candidate:/gm)?.length, maskedAnswer: window.maskedAnswer})'));
    throw error;
  } finally {
    viewer.destroy();
  }
}

async function verifyLan(hostJS, address) {
  const blocker = createServer();
  const originalDialog = dialog.showSaveDialog;
  const originalCopy = clipboard.writeText;
  const exported = join(app.getPath('userData'), 'exported.cer');
  let copied;
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: exported });
  clipboard.writeText = (url) => { copied = url; };
  try {
    blocker.listen(Number(process.env.LAN_SMOKE_PORT || 0), address);
    await once(blocker, 'listening');
    const port = blocker.address().port;
    const state = () => hostJS("window.remoteConsole.action('state')");
    const initial = await state();
    const changePort = (value) => hostJS("document.getElementById('lan-port').value = " + JSON.stringify(value) + "; document.getElementById('lan-port').dispatchEvent(new Event('input'))");
    const click = (name) => hostJS("document.getElementById(" + JSON.stringify(name) + ").click()");
    await hostJS("document.getElementById('lan-address').value = " + JSON.stringify(address));
    await changePort(port);
    assert.equal(await hostJS("document.getElementById('lan-enable').disabled"), false, 'LAN must not require manual certificate selection');
    await click('lan-enable');
    await eventually(() => hostJS("document.getElementById('lan-result').textContent.includes('端口已被占用')"), 'bind failure not reported');
    assert.equal((await state()).origin, initial.origin);
    await new Promise((resolveClose) => blocker.close(resolveClose));
    await click('lan-enable');
    await eventually(() => hostJS("!document.getElementById('lan-active').hidden"), 'LAN active state not shown');
    const origin = new URL('https://' + address + ':' + port).origin;
    assert.equal((await state()).origin, origin);
    await click('lan-export');
    await eventually(() => hostJS("document.getElementById('lan-result').textContent.includes('已导出')"), 'certificate export not completed');
    const root = new X509Certificate(readFileSync(exported));
    assert.ok(root.ca);
    assert.equal(await hostJS("document.getElementById('lan-fingerprint').textContent"), root.fingerprint256);
    const { cert, key } = JSON.parse(readFileSync(join(app.getPath('userData'), 'lan-identity', 'identity.json'), 'utf8'));
    assert.equal(new X509Certificate(cert).fingerprint256, root.fingerprint256);
    assert.match(safeStorage.decryptString(Buffer.from(key, 'base64')), /^-----BEGIN RSA PRIVATE KEY-----/);
    const ca = root.toString();
    let serverFingerprint;
    const fetchStatus = (trust = ca) => new Promise((resolveStatus, reject) => {
      const request = get(origin, { ca: trust, agent: false }, (response) => {
        serverFingerprint = response.socket.getPeerCertificate().fingerprint256;
        response.resume();
        resolveStatus(response.statusCode);
      });
      request.on('error', reject);
      request.setTimeout(2000, () => request.destroy(new Error('TLS probe timed out')));
    });
    await assert.rejects(() => fetchStatus(null), /certificate/i);
    assert.equal(await fetchStatus(), 200);
    await click('invite');
    await eventually(() => hostJS("!document.getElementById('invitation').hidden"), 'invite UI not shown');
    await click('copy');
    const url = await eventually(() => copied, 'copy button did not provide a pairing link');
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
    await click('lan-enable');
    await eventually(async () => (await state()).network, 'failed to re-enable LAN');
    assert.equal(await fetchStatus(), 200);
    const expectFallback = process.env.LAN_SMOKE_EXPECT_MDNS === '1';
    for (const mode of ['view', 'control']) await verifyLanVideo(hostJS, origin, address, serverFingerprint, mode, expectFallback);
    for (const playbackPolicy of ['blocked', 'delayed', 'revoked']) await verifyLanVideo(hostJS, origin, address, serverFingerprint, 'view', expectFallback, playbackPolicy);
    await click('lan-disable');
    await eventually(async () => !(await state()).network, 'failed to return to loopback again');
    console.log('LAN: automatic certificate/export/reuse, copied invite, port conflict rollback, HTTPS/WSS pairing, and listener teardown passed');
  } finally {
    if (blocker.listening) blocker.close();
    dialog.showSaveDialog = originalDialog;
    clipboard.writeText = originalCopy;
  }
}

async function verifyRelay(hostJS) {
  const original = await hostJS("window.remoteConsole.action('state')");
  await hostJS("document.getElementById('relay-enable').click()");
  await eventually(() => hostJS("document.getElementById('network').textContent.includes('本机中转')"), 'relay mode did not turn on');
  const { url } = await hostJS("window.remoteConsole.action('invite')");
  await hostJS("window.remoteConsole.action('relay-copy-code')");
  const accessCode = clipboard.readText();
  clipboard.clear();
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.notEqual(new URL(url).origin, original.origin);
  const direct = new WebSocket(original.origin.replace('http:', 'ws:') + '/signal', { origin: original.origin });
  await assert.rejects(once(direct, 'open'));
  const viewer = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, sandbox: true } });
  try {
    await viewer.loadURL(url);
    const browserJS = (source) => viewer.webContents.executeJavaScript(source);
    await browserJS("document.getElementById('code').value = " + JSON.stringify(accessCode) + "; document.getElementById('pair').requestSubmit();");
    await eventually(() => browserJS("document.getElementById('status').textContent.includes('等待被控电脑批准')"), 'relay request did not reach pending');
    assert.equal(BrowserWindow.getAllWindows().some((win) => win.webContents.getURL().endsWith('/capture.html')), false);
    await hostJS("window.remoteConsole.action('control')");
    assert.equal((await hostJS("window.remoteConsole.action('state')")).phase, 'pending');
    await hostJS("document.getElementById('view').click()");
    const width = await eventually(() => browserJS("document.getElementById('screen').naturalWidth"), 'relay did not decode JPEG', 12000);
    await hostJS("document.getElementById('stop').click()");
    await eventually(() => browserJS("!document.getElementById('screen').hasAttribute('src')"), 'relay picture persisted after revocation');
    assert.equal(BrowserWindow.getAllWindows().some((win) => win.webContents.getURL().endsWith('/capture.html')), false);
    console.log('Relay: real Windows capture, JPEG (' + width + 'px), approval, no input, and revocation passed');
  } finally { viewer.destroy(); }
  assert.equal((await hostJS("window.remoteConsole.action('relay-disable')")).state.relay, false);
  await eventually(async () => {
    try { await fetch(new URL(url).origin); return false; } catch { return true; }
  }, 'relay worker continued listening after explicitly disabling it');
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
  if (process.env.LAN_SMOKE_ADDRESS) await verifyLan(hostJS, process.env.LAN_SMOKE_ADDRESS);
  await hostJS("document.getElementById('lan-panel').open = false");
  if (process.env.PREVIEW_PNG) writeFileSync(process.env.PREVIEW_PNG, (await host.webContents.capturePage()).toPNG());
  await verifyRelay(hostJS);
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
      await eventually(() => browserJS("document.getElementById('keyboard').hidden === " + (mode === 'view')), 'input channel not in expected state');
      console.log(mode + ': received video ' + dimensions + ', correct control state');
    } finally { await hostJS("window.remoteConsole.action('stop')"); }
    await eventually(() => browserJS("document.querySelector('video').srcObject === null"), 'video persisted after revocation');
    viewer.destroy();
  }
}

const profile = mkdtempSync(join(tmpdir(), 'cindy-remote-smoke-'));
app.setPath('userData', profile);
app.once('quit', () => { try { rmSync(profile, { recursive: true, force: true }); } catch {} });
run().then(() => app.quit(), (error) => { console.error(error); app.exit(1); });
