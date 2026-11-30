import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession } from '../lib/session.mjs';
import { inputLine } from '../lib/input.mjs';

test('one-time pairing, host approval, view-only and disconnect', () => {
  const session = createSession();
  const peer = {}, other = {};
  const token = session.invite();
  assert.equal(session.request('x'.repeat(43), peer), false);
  assert.equal(session.request(token, peer), true);
  assert.equal(session.permits(peer), false);
  assert.equal(session.request(token, other), false);
  assert.equal(session.approve('other'), null);
  assert.equal(session.approve('view').mode, 'view');
  assert.equal(session.permits(other), false);
  assert.equal(session.permits(peer), true);
  assert.equal(session.permits(peer, true), false);
  session.closePeer(other);
  assert.equal(session.permits(peer), true);
  session.closePeer(peer);
  assert.equal(session.permits(peer), false);
  assert.equal(session.request(token, peer), false);
});

test('expires invitations, pending requests and active operations', () => {
  let clock = 0;
  const session = createSession({ now: () => clock });
  const peer = {};
  const token = session.invite();
  clock = 120_000;
  assert.equal(session.request(token, peer), false);
  assert.equal(session.request(session.invite(), peer), true);
  clock += 60_000;
  assert.equal(session.approve('control'), null);
  const fresh = session.invite();
  assert.equal(session.request(fresh, peer), true);
  assert.ok(session.approve('control'));
  assert.equal(session.permits(peer, true), true);
  clock += 30 * 60_000;
  assert.equal(session.permits(peer, true), false);
});

test('input validates numeric types, normalized boundaries and Unicode', () => {
  assert.equal(inputLine({ kind: 'down', x: 0, y: 1, button: 2 }), 'D 0 65535 2');
  assert.equal(inputLine({ kind: 'move', x: '0', y: 0 }), null);
  assert.equal(inputLine({ kind: 'move', x: null, y: 1 }), null);
  assert.equal(inputLine({ kind: 'move', x: 0, y: Infinity }), null);
  assert.equal(inputLine({ kind: 'move', x: 0, y: -0.001 }), null);
  assert.equal(inputLine({ kind: 'down', x: 0, y: 0, button: 1 }), null);
  assert.equal(inputLine({ kind: 'key', code: 'constructor' }), null);
  assert.equal(inputLine({ kind: 'wheel', delta: 1201 }), null);
  assert.equal(inputLine({ kind: 'text', text: '汉😀' }), 'T ' + Buffer.from('汉😀', 'utf16le').toString('base64'));
  assert.equal(inputLine({ kind: 'text', text: 'hello\nworld' }), null);
  assert.equal(inputLine({ kind: 'text', text: '点'.repeat(121) }), null);
  assert.equal(inputLine({ kind: 'release' }), 'R');
});
