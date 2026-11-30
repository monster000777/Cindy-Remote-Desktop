const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const distance = (first, second) => Math.hypot(first.x - second.x, first.y - second.y);
const midpoint = (first, second) => ({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 });
const point = (event) => ({ x: event.clientX, y: event.clientY });
const fitted = { zoom: 1, x: 0, y: 0 };
const maxZoom = 5;

export function fitFrame(rect, videoWidth, videoHeight) {
  if (!rect.width || !rect.height || !videoWidth || !videoHeight) return null;
  const scale = Math.min(rect.width / videoWidth, rect.height / videoHeight);
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
    width: videoWidth * scale, height: videoHeight * scale, stageWidth: rect.width, stageHeight: rect.height };
}

export function constrainView(frame, view) {
  const zoom = clamp(view.zoom, 1, maxZoom);
  const limitX = Math.max(0, (frame.width * zoom - frame.stageWidth) / 2);
  const limitY = Math.max(0, (frame.height * zoom - frame.stageHeight) / 2);
  return { zoom, x: limitX ? clamp(view.x, -limitX, limitX) : 0, y: limitY ? clamp(view.y, -limitY, limitY) : 0 };
}

export function zoomView(frame, view, zoom, from = frame, to = from) {
  const next = clamp(zoom, 1, maxZoom);
  const ratio = next / view.zoom;
  return constrainView(frame, { zoom: next, x: to.x - frame.x + (frame.x + view.x - from.x) * ratio,
    y: to.y - frame.y + (frame.y + view.y - from.y) * ratio });
}

export function screenPoint(frame, view, { x, y }, constrain = false) {
  if (!frame) return null;
  const screenX = .5 + (x - frame.x - view.x) / (frame.width * view.zoom);
  const screenY = .5 + (y - frame.y - view.y) / (frame.height * view.zoom);
  if (!constrain && (screenX < 0 || screenX > 1 || screenY < 0 || screenY > 1)) return null;
  return { x: clamp(screenX, 0, 1), y: clamp(screenY, 0, 1) };
}

export function mountControls(video, send) {
  const select = (id) => document.getElementById(id);
  const stage = select('stage'), tools = select('view-tools'), form = select('text-form');
  const keyboard = select('keyboard'), field = select('text'), right = select('right-click');
  const pan = select('pan'), fullscreen = select('fullscreen'), zoomOut = select('zoom-out'), zoomIn = select('zoom-in');
  const viewport = window.visualViewport;
  const frame = () => fitFrame(stage.getBoundingClientRect(), video.videoWidth, video.videoHeight);
  const touches = new Map();
  let view = fitted, controlling = false, panning = false, rightClick = false, stopped = false;
  let pressed, mousePan, gesture, pairFrame = 0, moveAt = 0;

  function updateView(next = view, bounds = frame()) {
    if (!bounds || stopped) return;
    view = constrainView(bounds, next);
    video.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.zoom + ')';
    zoomOut.disabled = view.zoom <= 1;
    zoomIn.disabled = view.zoom >= maxZoom;
    tools.hidden = false;
  }

  function zoomBy(factor, anchor) {
    const bounds = frame();
    if (bounds) updateView(zoomView(bounds, view, view.zoom * factor, anchor ?? bounds), bounds);
  }

  function panBy(from, to) {
    updateView({ ...view, x: view.x + to.x - from.x, y: view.y + to.y - from.y });
  }

  function setRight(active) {
    rightClick = active;
    right.setAttribute('aria-pressed', String(active));
  }

  function keyboardVisible(visible) {
    form.hidden = !visible;
    keyboard.setAttribute('aria-expanded', String(visible));
    if (visible) field.focus();
    fitKeyboard();
  }

  function fitKeyboard() {
    document.body.style.maxHeight = !form.hidden && viewport?.scale === 1 ? viewport.height + 'px' : '';
  }

  function release() {
    const held = pressed;
    pressed = null;
    if (held) send({ kind: 'release' });
  }

  function cancelPointers() {
    const captured = new Set(touches.keys());
    if (pressed) captured.add(pressed.id);
    if (mousePan) captured.add(mousePan.id);
    clearPairFrame();
    release();
    touches.clear();
    mousePan = null;
    gesture = null;
    for (const id of captured) if (video.hasPointerCapture(id)) video.releasePointerCapture(id);
  }

  function begin(id, button, location) {
    if (pressed || !controlling || panning || !location) return false;
    const useRight = button === 0 && rightClick;
    const target = useRight ? 2 : button;
    if (!send({ kind: 'down', button: target, ...location })) return false;
    pressed = { id, button: target };
    if (useRight) setRight(false);
    return true;
  }

  function end(id, location) {
    if (pressed?.id !== id) return;
    if (!location) return release();
    const { button } = pressed;
    pressed = null;
    send({ kind: 'up', button, ...location });
  }

  function move(location) {
    if (!location || moveAt + 25 > performance.now()) return;
    moveAt = performance.now();
    send({ kind: 'move', ...location });
  }

  function touchStart(event) {
    const location = point(event);
    clearPairFrame();
    touches.set(event.pointerId, location);
    if (touches.size === 1) {
      gesture = { kind: panning || !controlling ? 'pan' : 'tap', start: location, last: location,
        target: screenPoint(frame(), view, location) };
    } else if (touches.size === 2 && gesture?.kind !== 'ignore') {
      release();
      if (stopped) return;
      const [first, second] = touches.values();
      const center = midpoint(first, second);
      gesture = { kind: 'pair', center, last: center, distance: Math.max(1, distance(first, second)), view, carry: 0 };
    } else {
      release();
      gesture = { kind: 'ignore' };
    }
  }

  function touchMove(event) {
    const location = point(event);
    if (!touches.has(event.pointerId) || !gesture) return;
    touches.set(event.pointerId, location);
    if (gesture.kind === 'ignore') return;
    if (touches.size === 1) {
      if (gesture.kind === 'pan') panBy(gesture.last, location);
      else if (gesture.kind === 'tap' && distance(gesture.start, location) >= 7) {
        gesture.kind = begin(event.pointerId, 0, gesture.target) ? 'drag' : 'ignore';
      }
      if (gesture?.kind === 'drag') move(screenPoint(frame(), view, location, true));
      if (gesture) gesture.last = location;
      return;
    }
    if (!pairFrame) pairFrame = requestAnimationFrame(movePair);
  }

  function clearPairFrame() {
    if (!pairFrame) return false;
    cancelAnimationFrame(pairFrame);
    pairFrame = 0;
    return true;
  }

  function movePair() {
    pairFrame = 0;
    if (touches.size !== 2 || !gesture || gesture.kind === 'ignore') return;
    const bounds = frame();
    if (!bounds) return;
    const [first, second] = touches.values();
    const center = midpoint(first, second), spread = distance(first, second);
    if (gesture.kind === 'pair') {
      const travel = distance(center, gesture.center), change = Math.abs(spread - gesture.distance);
      if (change >= 8 && change > travel * .8) gesture.kind = 'pinch';
      else if (travel >= 12 && travel > change * 1.25) gesture.kind = 'scroll';
      else return;
    }
    const last = gesture.last;
    gesture.last = center;
    if (gesture.kind === 'pinch') updateView(zoomView(bounds, gesture.view, gesture.view.zoom * spread / gesture.distance, gesture.center, center), bounds);
    else if (panning || !controlling) panBy(last, center);
    else {
      gesture.carry += center.y - last.y;
      const ticks = clamp(Math.trunc(gesture.carry / 32), -3, 3);
      if (ticks) {
        const location = screenPoint(bounds, view, gesture.center);
        if (!gesture.scrolled && (!location || !send({ kind: 'move', ...location }))) return;
        gesture.scrolled = true;
        gesture.carry -= ticks * 32;
        send({ kind: 'wheel', delta: ticks * 120 });
      }
    }
  }

  function finishTouch(event, cancelled) {
    if (touches.has(event.pointerId) && clearPairFrame() && !cancelled) movePair();
    if (!touches.delete(event.pointerId)) return;
    if (cancelled) release();
    else if (gesture?.kind === 'tap' && distance(gesture.start, point(event)) < 7) {
      const location = screenPoint(frame(), view, point(event));
      if (gesture.target && begin(event.pointerId, 0, location)) end(event.pointerId, location);
    } else if (gesture?.kind === 'drag') end(event.pointerId, screenPoint(frame(), view, point(event), true));
    gesture = touches.size ? { kind: 'ignore' } : null;
  }

  video.addEventListener('contextmenu', (event) => event.preventDefault());
  video.addEventListener('pointerdown', (event) => {
    const bounds = frame(), location = point(event);
    if (stopped || !bounds) return;
    if (event.pointerType === 'touch') {
      if ((pressed && !touches.size) || mousePan) return;
      touchStart(event);
    } else {
      if (touches.size || pressed || mousePan) return;
      if (event.button === 1 || (event.button === 0 && panning)) mousePan = { id: event.pointerId, last: location };
      else if (![0, 2].includes(event.button) || !begin(event.pointerId, event.button, screenPoint(bounds, view, location))) return;
    }
    if (stopped) return;
    event.preventDefault();
    if (controlling && !panning) video.focus({ preventScroll: true });
    video.setPointerCapture(event.pointerId);
  });
  video.addEventListener('pointermove', (event) => {
    if (stopped) return;
    if (event.pointerType === 'touch') return touchMove(event);
    if (mousePan?.id === event.pointerId) {
      const location = point(event);
      panBy(mousePan.last, location);
      mousePan.last = location;
    } else if (!panning && controlling && !touches.size && (!pressed || pressed.id === event.pointerId)) {
      move(screenPoint(frame(), view, point(event), Boolean(pressed)));
    }
  });
  video.addEventListener('pointerup', (event) => {
    if (event.pointerType === 'touch') finishTouch(event, false);
    else if (mousePan?.id === event.pointerId) mousePan = null;
    else end(event.pointerId, screenPoint(frame(), view, point(event), true));
  });
  for (const type of ['pointercancel', 'lostpointercapture']) video.addEventListener(type, (event) => {
    if (event.pointerType === 'touch') finishTouch(event, true);
    if (pressed?.id === event.pointerId) release();
    if (mousePan?.id === event.pointerId) mousePan = null;
  });
  video.addEventListener('blur', cancelPointers);
  window.addEventListener('blur', cancelPointers);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelPointers(); });
  video.addEventListener('wheel', (event) => {
    if (!event.deltaY || !screenPoint(frame(), view, point(event))) return;
    if (event.ctrlKey) {
      zoomBy(Math.exp(clamp(-event.deltaY, -50, 50) / 100), point(event));
      event.preventDefault();
    } else if (controlling && !panning && send({ kind: 'wheel', delta: Math.sign(event.deltaY) * -120 })) event.preventDefault();
  }, { passive: false });
  video.addEventListener('keydown', (event) => {
    if (!controlling || panning || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const key = event.key;
    const safe = ['Enter', 'Escape', 'Backspace', 'Tab', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
    if (!safe.includes(key) && key.length !== 1) return;
    if (send(safe.includes(key) ? { kind: 'key', code: key } : { kind: 'text', text: key })) event.preventDefault();
  });

  zoomOut.addEventListener('click', () => zoomBy(1 / 1.26));
  zoomIn.addEventListener('click', () => zoomBy(1.26));
  select('fit').addEventListener('click', () => updateView(fitted));
  pan.addEventListener('click', () => {
    cancelPointers();
    panning = !panning;
    setRight(false);
    stage.toggleAttribute('data-pan', panning);
    pan.setAttribute('aria-pressed', String(panning));
    right.disabled = panning;
  });
  fullscreen.hidden = !document.fullscreenEnabled || !document.body.requestFullscreen;
  fullscreen.addEventListener('click', () => {
    const toggle = document.fullscreenElement ? document.exitFullscreen() : document.body.requestFullscreen();
    toggle.catch(() => {});
  });
  document.addEventListener('fullscreenchange', () => { fullscreen.textContent = document.fullscreenElement ? '退出全屏' : '全屏'; });
  right.addEventListener('click', () => setRight(!rightClick));
  keyboard.addEventListener('click', () => { if (controlling) keyboardVisible(form.hidden); });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (field.value && controlling && send({ kind: 'text', text: field.value })) field.value = '';
  });
  for (const key of form.querySelectorAll('[data-key]')) key.addEventListener('click', () => {
    if (controlling) send({ kind: 'key', code: key.dataset.key });
  });
  video.addEventListener('resize', () => updateView());
  viewport?.addEventListener('resize', fitKeyboard);
  new ResizeObserver(() => updateView()).observe(stage);

  return {
    setControl(allowed) {
      if (stopped) return;
      cancelPointers();
      if (stopped) return;
      controlling = allowed;
      keyboard.hidden = right.hidden = !allowed;
      if (!allowed) { keyboardVisible(false); setRight(false); }
    },
    stop() {
      stopped = true;
      cancelPointers();
      controlling = false;
      keyboardVisible(false);
      tools.hidden = true;
    },
  };
}
