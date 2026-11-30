const byId = (name) => document.getElementById(name);
const form = byId('pair'), code = byId('code'), screen = byId('screen'), disconnect = byId('disconnect');
const status = (message) => { byId('status').textContent = message; };
let token = location.hash.slice(1);
history.replaceState(null, '', '/');
const endpoint = location.origin.replace(/^http/, 'ws');
let signal, frames, frameUrl, ended = false;

function stop(message) {
  if (ended) return;
  ended = true;
  signal?.close();
  frames?.close();
  if (frameUrl) URL.revokeObjectURL(frameUrl);
  screen.removeAttribute('src');
  screen.hidden = disconnect.hidden = form.hidden = true;
  status(message);
}

if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
  status('在被控端点击「复制本机测试码」，然后粘贴到这里。');
  form.hidden = false;
} else stop('请在被控端生成中转配对链接。');

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (ended || signal) return;
  const accessCode = code.value.trim();
  code.value = '';
  form.hidden = true;
  disconnect.hidden = false;
  signal = new WebSocket(endpoint + '/signal');
  status('正在连接本机网关…');
  signal.addEventListener('open', () => {
    signal.send(JSON.stringify({ type: 'pair', code: accessCode, token }));
    token = '';
  });
  signal.addEventListener('close', () => stop('会话已断开，请重新生成链接。'));
  signal.addEventListener('message', ({ data }) => {
    if (ended) return;
    const message = JSON.parse(data);
    if (message.type === 'denied') return stop('测试码或邀请无效，请重新打开配对链接再试。');
    if (message.type === 'pending') return status('等待被控电脑批准…');
    if (message.type === 'ended') return stop('会话已结束。');
    if (message.type !== 'approved' || frames) return;
    status('已批准 · 等待画面…');
    frames = new WebSocket(endpoint + '/frames');
    frames.addEventListener('open', () => { frames.send(JSON.stringify({ type: 'frames', id: message.id })); });
    frames.addEventListener('close', () => stop('画面连接已断开。'));
    frames.addEventListener('message', (event) => {
      if (ended || !(event.data instanceof Blob)) return;
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      frameUrl = URL.createObjectURL(new Blob([event.data], { type: 'image/jpeg' }));
      screen.src = frameUrl;
    });
  });
});
screen.addEventListener('load', () => {
  if (ended || !screen.naturalWidth) return;
  screen.hidden = false;
  status('已连接 · 仅观看');
});
disconnect.addEventListener('click', () => stop('你已断开。'));
window.addEventListener('pagehide', () => stop('已断开。'));
