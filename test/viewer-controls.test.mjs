import assert from 'node:assert/strict';
import test from 'node:test';
import { constrainView, cursorPoint, fitFrame, keepCursorVisible, moveCursor, screenPoint, zoomView } from '../ui/viewer-controls.js';

const fitted = { zoom: 1, x: 0, y: 0 };
const phone = fitFrame({ left: 8, top: 60, width: 320, height: 580 }, 1920, 1080);
const desktop = fitFrame({ left: 20, top: 40, width: 800, height: 400 }, 640, 480);

test('fit maps the image instead of letterboxing on phone and desktop', () => {
  assert.deepEqual(screenPoint(phone, fitted, { x: 8, y: 260 }), { x: 0, y: 0 });
  assert.deepEqual(screenPoint(phone, fitted, { x: 328, y: 440 }), { x: 1, y: 1 });
  assert.equal(screenPoint(phone, fitted, { x: 168, y: 200 }), null);
  assert.deepEqual(screenPoint(phone, fitted, { x: 168, y: 200 }, true), { x: .5, y: 0 });
  assert.equal(screenPoint(desktop, fitted, { x: 40, y: 240 }), null);
  assert.deepEqual(screenPoint(desktop, fitted, { x: 420, y: 240 }), { x: .5, y: .5 });
  assert.equal(fitFrame({ width: 320, height: 0 }, 1920, 1080), null);
  assert.equal(fitFrame({ width: 320, height: 580 }, 0, 0), null);
  assert.equal(screenPoint(null, fitted, { x: 168, y: 200 }), null);
});

test('zoom keeps the selected remote point under a stationary or moving anchor', () => {
  const start = { x: 500, y: 280 }, moved = { x: 460, y: 300 };
  const original = screenPoint(desktop, fitted, start);
  assert.deepEqual(screenPoint(desktop, zoomView(desktop, fitted, 2, start), start), original);
  assert.deepEqual(screenPoint(desktop, zoomView(desktop, fitted, 2, start, moved), moved), original);
});

test('zoom limits, panning bounds and the reset hold after the viewport changes', () => {
  assert.deepEqual(constrainView(phone, { zoom: .5, x: 500, y: -500 }), fitted);
  assert.deepEqual(constrainView(phone, { zoom: 3, x: 500, y: -500 }), { zoom: 3, x: 320, y: 0 });
  const max = constrainView(phone, { zoom: 9, x: 900, y: -500 });
  assert.deepEqual(max, { zoom: 5, x: 640, y: -160 });
  const landscape = fitFrame({ left: 0, top: 0, width: 800, height: 300 }, 1920, 1080);
  assert.deepEqual(constrainView(landscape, max), { zoom: 5, x: 640, y: -160 });
  assert.deepEqual(zoomView(landscape, max, 1), fitted);
});

test('touchpad applies deltas to the cursor and not the position of the finger', () => {
  const position = { x: .25, y: .5 }, from = { x: 300, y: 700 };
  const moved = moveCursor(phone, fitted, position, from, { x: 332, y: 718 });
  assert.deepEqual(moved, { x: .35, y: .6 });
  assert.deepEqual(moveCursor(phone, fitted, moved, from, { x: 900, y: -500 }), { x: 1, y: 0 });
  const zoomed = { zoom: 2, x: -40, y: 0 };
  const before = cursorPoint(phone, zoomed, position);
  const after = cursorPoint(phone, zoomed, moveCursor(phone, zoomed, position, from, { x: 364, y: 736 }));
  assert.ok(Math.abs(after.x - before.x - 64) < 1e-8);
  assert.ok(Math.abs(after.y - before.y - 36) < 1e-8);
});

test('touchpad keeps a cropped cursor visible without moving points that are already in view', () => {
  const position = { x: .5, y: .5 };
  const zoomed = constrainView(phone, { zoom: 5, x: 500, y: -500 });
  assert.equal(keepCursorVisible(phone, fitted, position), position);
  assert.deepEqual(cursorPoint(phone, zoomed, keepCursorVisible(phone, zoomed, position)), { x: 310, y: 130 });

  const landscape = fitFrame({ left: 0, top: 0, width: 800, height: 300 }, 1920, 1080);
  const rotated = constrainView(landscape, zoomed);
  const visible = cursorPoint(landscape, rotated, keepCursorVisible(landscape, rotated, position));
  assert.ok(Math.abs(visible.x - 790) < 1e-8);
  assert.ok(Math.abs(visible.y - 10) < 1e-8);
  const farEdge = keepCursorVisible(landscape, rotated, { x: 0, y: 1 });
  const opposite = cursorPoint(landscape, rotated, farEdge);
  assert.ok(Math.abs(opposite.x - 10) < 1e-8);
  assert.ok(Math.abs(opposite.y - 290) < 1e-8);
});
