import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startRelayGateway } from '../lib/relay-gateway.mjs';

const secret = () => randomBytes(32).toString('base64url');
const send = (peer, value) => peer.send(JSON.stringify(value));
const receive = async (peer) => JSON.parse((await once(peer, 'message'))[0]);

async function setup(context, now) {
  const deviceKey = secret(), accessCode = secret();
  const gateway = await startRelayGateway({ deviceKey, accessCode, now });
  context.after(() => gateway.close());
  async function connect(path, options) {
    const peer = new WebSocket(gateway.origin.replace('http:', 'ws:') + path, options);
    context.after(() => peer.terminate());
    const ready = once(peer, 'open');
    await ready;
    return peer;
  }
  const hostOptions = { headers: { Authorization: 'Bearer ' + deviceKey } };
  const browserOptions = { origin: gateway.origin };
  return { gateway, accessCode, connect, hostOptions, browserOptions };
}

test('loopback relay authenticates, waits for approval, routes only the active frame channel and revokes it', async (context) => {
  const { gateway, accessCode, connect, hostOptions, browserOptions } = await setup(context);
  assert.equal(new URL(gateway.origin).hostname, '127.0.0.1');
  assert.equal((await fetch(gateway.origin)).status, 200);
  await assert.rejects(connect('/device', {}));
  await assert.rejects(connect('/signal', { origin: 'http://localhost' }));
  const host = await connect('/device', hostOptions);
  const outgoing = await connect('/device-frames', hostOptions);
  const token = secret();
  send(host, { type: 'invite', token });
  assert.deepEqual(await receive(host), { type: 'registered', token });
  const wrongCode = await connect('/signal', browserOptions);
  send(wrongCode, { type: 'pair', token, code: secret() });
  assert.deepEqual(await receive(wrongCode), { type: 'denied' });
  const viewer = await connect('/signal', browserOptions);
  send(viewer, { type: 'pair', token, code: accessCode });
  assert.deepEqual(await receive(viewer), { type: 'pending' });
  const request = await receive(host);
  assert.equal(request.type, 'request');
  assert.equal(request.token, token);
  const earlyFrames = await connect('/frames', browserOptions);
  const earlyClosed = once(earlyFrames, 'close');
  send(earlyFrames, { type: 'frames', id: request.id });
  await earlyClosed;
  const replay = await connect('/signal', browserOptions);
  send(replay, { type: 'pair', token, code: accessCode });
  assert.deepEqual(await receive(replay), { type: 'denied' });
  send(host, { type: 'approve', id: request.id });
  assert.deepEqual(await receive(viewer), { type: 'approved', id: request.id });
  const frames = await connect('/frames', browserOptions);
  send(frames, { type: 'frames', id: request.id });
  assert.deepEqual(await receive(frames), { type: 'ready' });
  const jpeg = Buffer.from([255, 216, 1, 255, 217]);
  const received = once(frames, 'message');
  outgoing.send(Buffer.concat([Buffer.from(secret()), jpeg]));
  outgoing.send(Buffer.concat([Buffer.from(request.id), Buffer.from([0, 1, 2, 3, 4])]));
  outgoing.send(Buffer.concat([Buffer.from(request.id), jpeg]));
  assert.deepEqual(await received, [jpeg, true]);
  const noInput = once(host, 'message');
  const framesClosed = once(frames, 'close');
  send(viewer, { type: 'input', id: request.id, kind: 'down' });
  assert.deepEqual(JSON.parse((await noInput)[0]), { type: 'end', id: request.id });
  await framesClosed;
  const stale = await connect('/frames', browserOptions);
  const staleClosed = once(stale, 'close');
  send(stale, { type: 'frames', id: request.id });
  await staleClosed;
});

test('relay rejects expired invitations and approval, and ends an approved session when either viewer channel closes', async (context) => {
  let clock = Date.now();
  const { accessCode, connect, hostOptions, browserOptions } = await setup(context, () => clock);
  const host = await connect('/device', hostOptions);
  await connect('/device-frames', hostOptions);
  async function invite() {
    const token = secret();
    send(host, { type: 'invite', token });
    assert.deepEqual(await receive(host), { type: 'registered', token });
    return token;
  }
  async function pair() {
    const token = await invite();
    const viewer = await connect('/signal', browserOptions);
    const requested = receive(host);
    send(viewer, { type: 'pair', token, code: accessCode });
    assert.deepEqual(await receive(viewer), { type: 'pending' });
    return { viewer, id: (await requested).id };
  }
  const expired = await invite();
  clock += 120_000;
  const rejected = await connect('/signal', browserOptions);
  send(rejected, { type: 'pair', token: expired, code: accessCode });
  assert.deepEqual(await receive(rejected), { type: 'denied' });
  const pending = await pair();
  clock += 60_000;
  send(host, { type: 'approve', id: pending.id });
  assert.deepEqual(await receive(pending.viewer), { type: 'ended' });
  for (const channel of ['signal', 'frames']) {
    const { viewer, id } = await pair();
    send(host, { type: 'approve', id });
    assert.deepEqual(await receive(viewer), { type: 'approved', id });
    const frames = await connect('/frames', browserOptions);
    send(frames, { type: 'frames', id });
    assert.deepEqual(await receive(frames), { type: 'ready' });
    const hostEnd = receive(host);
    const counterpartClosed = once(channel === 'signal' ? frames : viewer, 'close');
    (channel === 'signal' ? viewer : frames).close();
    assert.deepEqual(await hostEnd, { type: 'end', id });
    await counterpartClosed;
  }
});
