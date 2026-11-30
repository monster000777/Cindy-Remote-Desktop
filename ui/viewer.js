import { mountControls } from './viewer-controls.js';

const select = (id) => document.getElementById(id);
const video = select('screen');
const playButton = select('play-screen');
const display = (text) => { select('status').textContent = text; };
const token = location.hash.slice(1);
if (location.hash) history.replaceState(null, '', location.pathname);
let socket, connection, input, gone, frameTimer;
const controls = mountControls(video, send);

function stop(text) {
  if (gone) return;
  gone = true;
  clearTimeout(frameTimer);
  controls.stop();
  connection?.close();
  socket?.close();
  video.srcObject = null;
  playButton.hidden = true;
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
        if (gone || channel.label !== 'input') return channel.close();
        input = channel;
        const enable = () => { if (!gone && input === channel) controls.setControl(true); };
        channel.addEventListener('open', enable);
        channel.addEventListener('close', () => { if (!gone && input === channel) controls.setControl(false); });
        if (channel.readyState === 'open') enable();
      });
      await connection.setRemoteDescription({ type: 'offer', sdp: message.sdp });
      await connection.setLocalDescription(await connection.createAnswer());
      await gathering(connection);
      if (!gone) socket.send(JSON.stringify({ type: 'answer', sdp: connection.localDescription.sdp }));
    } catch { stop('处理画面连接失败。'); }
  });
}

function send(event) {
  if (input?.readyState !== 'open') return false;
  if (input.bufferedAmount > 4096) { if (event.kind !== 'move') stop('操作连接拥塞，已断开保护。'); return false; }
  try { input.send(JSON.stringify(event)); return true; } catch { stop('操作连接已断开。'); return false; }
}

select('disconnect').addEventListener('click', () => { if (socket?.readyState === WebSocket.OPEN) socket.send('{"type":"leave"}'); stop('你已断开。'); });
window.addEventListener('pagehide', () => stop('已断开。'));
