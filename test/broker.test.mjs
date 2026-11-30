import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { lanAddresses, lanSettings, settings, startBroker, send } from '../lib/broker.mjs';
import { createSession } from '../lib/session.mjs';

test('loopback is the default; cleartext LAN and all interfaces are rejected', () => {
  assert.deepEqual(settings({}), { address: '127.0.0.1', port: 0 });
  assert.throws(() => settings({ REMOTE_LISTEN: '192.168.0.10' }), /HTTPS/);
  assert.throws(() => settings({ REMOTE_LISTEN: '0.0.0.0', REMOTE_CERT: 'dummy', REMOTE_KEY: 'dummy' }), /HTTPS/);
  assert.throws(() => settings({ REMOTE_PORT: 'not-a-port' }));
});

test('LAN choices expose only distinct non-internal private IPv4 addresses', () => {
  const entries = (addresses) => addresses.map((address) => ({ address, internal: false }));
  assert.deepEqual(lanAddresses({
    Ethernet: entries(['10.1.2.3', '172.16.0.1', '172.31.255.254', '172.32.0.1', '172.15.0.1', '192.0.2.1', '127.0.0.1', '::1', '10.1.2.999']),
    WiFi: [...entries(['10.1.2.3', '192.168.0.2']), { address: '192.168.1.1', internal: true }],
  }), [
    { address: '10.1.2.3', name: 'Ethernet' }, { address: '172.16.0.1', name: 'Ethernet' },
    { address: '172.31.255.254', name: 'Ethernet' }, { address: '192.168.0.2', name: 'WiFi' },
  ]);
  assert.deepEqual(lanAddresses({}), []);
});

test('LAN settings reject unknown IPs, invalid ports and absent PEM files', () => {
  const address = '10.1.2.3';
  const addresses = [{ address, name: 'Ethernet' }];
  const options = { address, port: 8443 };
  for (const other of ['', '127.0.0.1', '0.0.0.0', '10.1.2.4']) {
    assert.throws(() => lanSettings({ ...options, address: other }, {}, addresses), /IPv4/);
  }
  for (const port of [0, -1, 65536, NaN, 8443.5, '8443', undefined]) {
    assert.throws(() => lanSettings({ ...options, port }, {}, addresses), /端口/);
  }
  assert.throws(() => lanSettings(options, { cert: 'certificate.pem' }, addresses), /请选择/);
  assert.throws(() => lanSettings(options, { cert: import.meta.filename, key: import.meta.filename }, addresses), /PEM/);
});

test('real HTTP and WebSocket: wrong origin, approval, and unused invitation replay', { timeout: 6000 }, async (context) => {
  const session = createSession({ onEnd(previous) { send(previous.peer, { type: 'ended' }); previous.peer?.close(); } });
  let received;
  const broker = await startBroker(settings({}), session, { answer(sdp) { received = sdp; } });
  context.after(() => broker.close());
  const page = await fetch(broker.origin);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Cindy/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(broker.origin + '/main.mjs')).status, 404);
  const token = session.invite();
  const url = broker.origin.replace(/^http/, 'ws') + '/signal';
  const bad = new WebSocket(url, { origin: 'https://untrusted.invalid' });
  const [error] = await once(bad, 'error');
  assert.ok(error);
  const peer = new WebSocket(url, { origin: broker.origin });
  await once(peer, 'open');
  const pending = once(peer, 'message');
  peer.send(JSON.stringify({ type: 'pair', token }));
  assert.equal(JSON.parse((await pending)[0]).type, 'pending');
  assert.equal(received, undefined);
  const replay = new WebSocket(url, { origin: broker.origin });
  await once(replay, 'error');
  assert.ok(session.approve('view'));
  peer.send(JSON.stringify({ type: 'answer', sdp: 'test-answer' }));
  peer.send(JSON.stringify({ type: 'leave' }));
  await once(peer, 'close');
  assert.equal(received, 'test-answer');
  assert.equal(session.read().phase, 'idle');
});
