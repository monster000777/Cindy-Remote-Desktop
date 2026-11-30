const api = window.remoteCapture;
let connection;
const fail = () => api.send({ type: 'failed' });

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
