const select = (id) => document.getElementById(id);
const video = select('screen');
const playButton = select('play-screen');
const display = (text) => { select('status').textContent = text; };
const token = location.hash.slice(1);
if (location.hash) history.replaceState(null, '', location.pathname);
let socket, connection, input, pointer, gone, frameTimer, moveAt = 0;

function stop(text) {
  if (gone) return;
  gone = true;
  clearTimeout(frameTimer);
  connection?.close();
  socket?.close();
  video.srcObject = null;
  playButton.hidden = true;
  select('text-form').hidden = true;
  select('disconnect').hidden = true;
  display(text);
}

function gathering(peer) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); peer.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (peer.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, 2500);
    peer.addEventListener('icegatheringstatechange', check);
    check();
  });
}

if (!/^[A-Za-z0-9_-]{43}$/.test(token)) stop('链接缺少配对码，请从被控电脑生成新链接。');
else {
  socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/signal');
  socket.addEventListener('open', () => {
    select('disconnect').hidden = false;
    socket.send(JSON.stringify({ type: 'pair', token }));
  });
  socket.addEventListener('close', () => stop('连接已结束。请在被控电脑重新生成链接。'));
  socket.addEventListener('error', () => stop('无法连接。请检查链接是否过期或被控端是否在线。'));
  socket.addEventListener('message', async (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'pending') return display('等待被控电脑批准…');
      if (message.type === 'ended') return stop(message.message || '被控电脑已停止共享。');
      if (message.type !== 'offer' || connection) return;
      display('正在连接屏幕…');
      connection = new RTCPeerConnection({ iceServers: [] });
      let started = false, blocked = false;
      const waitForScreen = () => {
        clearTimeout(frameTimer);
        if (gone || started || blocked || connection.connectionState !== 'connected') return;
        display('已连接 · 等待画面…');
        frameTimer = setTimeout(() => {
          if (gone || started || blocked || connection.connectionState !== 'connected') return;
          playButton.hidden = !video.srcObject;
          display(video.srcObject ? '已连接，但画面未开始播放。可点「播放画面」重试。' : '已连接，但未收到画面轨道。');
        }, 6000);
      };
      const playScreen = () => {
        video.play().catch((error) => {
          if (gone || !video.paused || error.name !== 'NotAllowedError') return;
          blocked = true;
          playButton.hidden = false;
          display('浏览器未自动播放，请点「播放画面」。');
        });
      };
      playButton.addEventListener('click', () => {
        if (gone || !video.srcObject) return;
        blocked = false;
        if (connection.connectionState !== 'connected') display('正在连接屏幕…');
        waitForScreen();
        playScreen();
      });
      video.addEventListener('playing', () => {
        if (gone || video.paused) return;
        started = true;
        blocked = false;
        clearTimeout(frameTimer);
        playButton.hidden = true;
        display(message.mode === 'control' ? '已连接 · 可以操作' : '已连接 · 仅观看');
      });
      video.addEventListener('pause', () => {
        if (gone || !started || !video.paused) return;
        started = false;
        playButton.hidden = false;
        display('画面已暂停，请点「播放画面」。');
      });
      connection.addEventListener('track', ({ track, streams }) => {
        if (gone || track.kind !== 'video') return;
        video.muted = true;
        video.srcObject = streams[0] || new MediaStream([track]);
        playScreen();
      });
      connection.addEventListener('connectionstatechange', () => {
        if (connection.connectionState === 'connected') waitForScreen();
        else clearTimeout(frameTimer);
        if (connection.connectionState === 'failed') stop('无法建立画面连接。');
      });
      if (message.mode === 'control') connection.addEventListener('datachannel', ({ channel }) => {
        if (channel.label !== 'input') return channel.close();
        input = channel;
        input.addEventListener('open', () => { select('text-form').hidden = false; });
      });
      await connection.setRemoteDescription({ type: 'offer', sdp: message.sdp });
      await connection.setLocalDescription(await connection.createAnswer());
      await gathering(connection);
      if (!gone) socket.send(JSON.stringify({ type: 'answer', sdp: connection.localDescription.sdp }));
    } catch { stop('处理画面连接失败。'); }
  });
}

const send = (event) => {
  if (input?.readyState !== 'open') return false;
  if (input.bufferedAmount > 4096) { if (event.kind !== 'move') stop('操作连接拥塞，已断开保护。'); return false; }
  try { input.send(JSON.stringify(event)); return true; } catch { stop('操作连接已断开。'); return false; }
};

const clamp = (value) => Math.max(0, Math.min(1, value));
function position(event, constrain) {
  const rect = video.getBoundingClientRect();
  if (!video.videoWidth || !video.videoHeight || !rect.width || !rect.height) return null;
  const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const width = video.videoWidth * scale, height = video.videoHeight * scale;
  const origin = { x: rect.left + (rect.width - width) / 2, y: rect.top + (rect.height - height) / 2 };
  const point = { x: event.clientX, y: event.clientY };
  const layout = () => ({ ...origin, width, height });
  const p = point;
  const r = layout(), x = (p.x - r.x) / r.width, y = (p.y - r.y) / r.height;
  return constrain ? { x: clamp(x), y: clamp(y) } : x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

video.addEventListener('contextmenu', (event) => event.preventDefault());
video.addEventListener('pointerdown', (event) => {
  if (pointer || ![0, 2].includes(event.button)) return;
  const pos = position(event, false);
  if (!pos || !send({ kind: 'down', button: event.button, ...pos })) return;
  event.preventDefault();
  video.focus({ preventScroll: true });
  pointer = { id: event.pointerId, button: event.button };
  video.setPointerCapture(event.pointerId);
});
video.addEventListener('pointermove', (event) => {
  if (moveAt + 25 > performance.now() || (pointer ? event.pointerId !== pointer.id : event.pointerType === 'touch')) return;
  moveAt = performance.now();
  const pos = position(event, Boolean(pointer));
  if (pos) send({ kind: 'move', ...pos });
});
video.addEventListener('pointerup', (event) => {
  if (pointer?.id !== event.pointerId) return;
  const pos = position(event, true);
  if (pos) send({ kind: 'up', button: pointer.button, ...pos });
  else send({ kind: 'release' });
  pointer = null;
});
function release() { if (pointer) send({ kind: 'release' }); pointer = null; }
for (const event of ['pointercancel', 'lostpointercapture', 'blur']) video.addEventListener(event, release);
window.addEventListener('blur', release);
video.addEventListener('wheel', (event) => {
  if (!position(event, false)) return;
  if (send({ kind: 'wheel', delta: Math.sign(event.deltaY) * -120 })) event.preventDefault();
}, { passive: false });
video.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const key = event.key;
  const safe = ['Enter', 'Escape', 'Backspace', 'Tab', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
  if (!safe.includes(key) && key.length !== 1) return;
  if (send(safe.includes(key) ? { kind: 'key', code: key } : { kind: 'text', text: key })) event.preventDefault();
});
select('text-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const field = select('text');
  if (field.value && send({ kind: 'text', text: field.value })) field.value = '';
});
select('enter').addEventListener('click', () => send({ kind: 'key', code: 'Enter' }));
select('disconnect').addEventListener('click', () => { if (socket?.readyState === WebSocket.OPEN) socket.send('{"type":"leave"}'); stop('你已断开。'); });
window.addEventListener('pagehide', () => stop('已断开。'));
