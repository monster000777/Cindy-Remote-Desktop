const api = window.remoteConsole;
const byId = (id) => document.getElementById(id);
let snapshot = { phase: 'loading' };
let link;
let lanBusy = false;
let relayBusy = false;

function renderLan() {
  const idle = snapshot.phase === 'idle';
  const address = byId('lan-address');
  const port = byId('lan-port');
  byId('lan-config').hidden = !!snapshot.network;
  byId('lan-active').hidden = !snapshot.network;
  byId('lan-blocked').hidden = idle || snapshot.phase === 'loading';
  byId('lan-enable').disabled = lanBusy || relayBusy || snapshot.relay || !idle || !address.value || !port.validity.valid || !port.value;
  byId('lan-disable').disabled = lanBusy || !idle;
  byId('lan-trust').hidden = !snapshot.rootFingerprint;
  byId('lan-fingerprint').textContent = snapshot.rootFingerprint || '';
  byId('lan-export').disabled = lanBusy;
  byId('invite').disabled = lanBusy || relayBusy;
  byId('relay-enable').hidden = snapshot.relay;
  byId('relay-enable').disabled = relayBusy || lanBusy || !idle;
  byId('relay-disable').hidden = !snapshot.relay;
  byId('relay-disable').disabled = relayBusy || !idle;
}

function lanResult(message) {
  byId('lan-result').textContent = message;
  byId('lan-result').hidden = !message;
}

function render(state) {
  if (!state) return;
  snapshot = state;
  if (state.phase !== 'invite') link = null;
  byId('network').textContent = state.relay ? '本机中转 · 仅观看' : state.network ? '局域网 HTTPS · ' + state.origin : '本机预览 · 只有本机浏览器可以连接';
  byId('status').textContent = { idle: '还未共享桌面', invite: '等待连接', pending: '有设备请求连接', active: state.mode === 'control' ? '正在共享 · 可操作' : '正在共享 · 仅观看' }[state.phase];
  byId('description').textContent = state.message || ({ idle: '生成一个两分钟内有效的链接。只有你批准后，对方才能看到主屏幕。', invite: '链接仅可使用一次。请不要转发给不认识的人。', pending: '来自 ' + (state.address || '未知地址') + '。请选择要授予的权限。', active: '对方正在连接或观看主屏幕。你可以随时停止。' })[state.phase];
  byId('invite').hidden = !['idle', 'invite'].includes(state.phase);
  byId('invite').textContent = state.phase === 'invite' ? '重新生成' : '生成配对链接';
  byId('view').hidden = state.phase !== 'pending';
  byId('control').hidden = state.relay || state.phase !== 'pending';
  byId('control').disabled = !state.inputAvailable;
  byId('stop').hidden = !['invite', 'pending', 'active'].includes(state.phase);
  byId('invitation').hidden = state.phase !== 'invite' || !link;
  byId('lan-link-hint').hidden = !state.network;
  byId('qr').hidden = state.relay;
  if (link?.qr) byId('qr').src = link.qr;
  byId('relay-code-hint').hidden = byId('relay-copy-code').hidden = !state.relay;
  renderLan();
}

api.state(render);
void api.action('state').then(render);
byId('lan-panel').addEventListener('toggle', async (event) => {
  if (!event.target.open) return;
  const select = byId('lan-address');
  try {
    const selected = select.value;
    const addresses = await api.action('lan-addresses');
    select.replaceChildren(...addresses.map(({ address, name }) => new Option(address + ' · ' + name, address)));
    if (addresses.some(({ address }) => address === selected)) select.value = selected;
    if (!addresses.length) select.add(new Option('未发现可用的私有 IPv4', ''));
  } catch { select.replaceChildren(new Option('无法读取本机 IP', '')); }
  renderLan();
});
for (const id of ['lan-address', 'lan-port']) byId(id).addEventListener('input', renderLan);
byId('lan-export').addEventListener('click', async () => {
  lanBusy = true;
  renderLan();
  try {
    if (await api.action('lan-export')) lanResult('已导出根证书，不含私钥。请核对指纹后再信任。');
  } catch { lanResult('无法导出根证书。'); }
  finally { lanBusy = false; renderLan(); }
});
for (const action of ['lan-enable', 'lan-disable']) byId(action).addEventListener('click', async () => {
  lanBusy = true;
  renderLan();
  try {
    const result = await api.action(action, { address: byId('lan-address').value, port: byId('lan-port').valueAsNumber });
    if (result?.state) render(result.state);
    lanResult(result?.error || (result?.state ? '已切换。请重新生成配对链接。' : '未切换模式。'));
  } catch { lanResult('无法切换模式，当前监听不变。'); }
  finally { lanBusy = false; renderLan(); }
});
byId('invite').addEventListener('click', async () => {
  try {
    const result = await api.action('invite');
    if (result?.error) { byId('description').textContent = result.error; return; }
    link = result;
    render(snapshot);
  } catch { byId('description').textContent = '无法生成配对链接'; }
});
for (const action of ['relay-enable', 'relay-disable']) byId(action).addEventListener('click', async () => {
  relayBusy = true;
  renderLan();
  const resultText = byId('relay-result');
  try {
    const result = await api.action(action);
    if (result?.state) render(result.state);
    resultText.textContent = result?.error || (action === 'relay-enable' ? '已启用。请在上方生成配对链接。' : '已退出本机中转。');
  } catch { resultText.textContent = '无法切换中转模式。'; }
  finally { resultText.hidden = false; relayBusy = false; renderLan(); }
});
for (const name of ['preview', 'copy', 'view', 'control', 'stop', 'relay-copy-code']) byId(name).addEventListener('click', async () => {
  try {
    await api.action(name);
    if (name === 'copy') byId('description').textContent = '链接已复制，转发前请确认对方身份。';
    if (name === 'relay-copy-code') byId('description').textContent = '测试码已复制，请粘贴到本机观看页。';
  }
  catch { byId('description').textContent = '操作失败，请重新生成链接。'; }
});
