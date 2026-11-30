const api = window.remoteCapture;
let connection;
const fail = () => api.send({ type: 'failed' });

async function relayFrames(stream) {
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { alpha: false });
  const track = stream.getVideoTracks()[0];
  track.addEventListener('ended', fail, { once: true });
  video.srcObject = stream;
  video.muted = true;
  await video.play();
  if (!video.videoWidth || !video.videoHeight) throw Error('No capture dimensions');
  const scale = Math.min(1, 960 / video.videoWidth, 540 / video.videoHeight);
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  let timer, stopped = false;
  window.addEventListener('pagehide', () => {
    stopped = true;
    clearTimeout(timer);
    track.stop();
  }, { once: true });
  async function frame() {
    if (stopped) return;
    try {
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.65));
      if (!jpeg) return fail();
      const data = await jpeg.arrayBuffer();
      if (stopped) return;
      api.send({ type: 'jpeg', data });
      timer = setTimeout(frame, 333);
    } catch { fail(); }
  }
  void frame();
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

api.start(async (mode) => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 20, max: 24 } }, audio: false });
    if (mode === 'relay-view') return await relayFrames(stream);
    connection = new RTCPeerConnection({ iceServers: [] });
    for (const track of stream.getVideoTracks()) {
      track.addEventListener('ended', fail, { once: true });
      connection.addTrack(track, stream);
    }
    if (mode === 'control') {
      const input = connection.createDataChannel('input', { ordered: true });
      input.addEventListener('message', ({ data }) => {
        if (typeof data !== 'string' || data.length > 1024) return;
        try { api.send({ type: 'input', input: JSON.parse(data) }); } catch {}
      });
      input.addEventListener('close', fail);
    }
    let timer = setTimeout(fail, 15_000);
    connection.addEventListener('connectionstatechange', () => {
      if (connection.connectionState === 'connected') clearTimeout(timer);
      if (connection.connectionState === 'failed' || connection.connectionState === 'closed') fail();
      if (connection.connectionState === 'disconnected') { clearTimeout(timer); timer = setTimeout(() => { if (connection.connectionState !== 'connected') fail(); }, 3000); }
    });
    await connection.setLocalDescription(await connection.createOffer());
    await gathering(connection);
    api.send({ type: 'offer', sdp: connection.localDescription.sdp });
  } catch (error) { console.error('Capture startup:', error.name); fail(); }
});

api.answer(async (sdp) => {
  try { await connection.setRemoteDescription({ type: 'answer', sdp }); } catch (error) { console.error('Capture answer:', error.name); fail(); }
});
