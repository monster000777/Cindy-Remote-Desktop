import { randomBytes, timingSafeEqual } from 'node:crypto';

const INVITE_MS = 120_000;
const REQUEST_MS = 60_000;
const SESSION_MS = 30 * 60_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function createSession({ now = Date.now, onChange = () => {}, onEnd = () => {} } = {}) {
  let state = { phase: 'idle' };
  function end(reason = 'stopped') {
    if (state.phase === 'idle') return;
    const previous = state;
    state = { phase: 'idle', reason };
    onEnd(previous, reason);
    onChange(state);
  }
  function expire() {
    if (state.until && now() >= state.until) end('expired');
  }
  return {
    read() { expire(); return state; },
    invite() {
      end();
      const token = randomBytes(32).toString('base64url');
      state = { phase: 'invite', token, until: now() + INVITE_MS };
      onChange(state);
      return token;
    },
    request(token, peer, address) {
      expire();
      if (state.phase !== 'invite' || typeof token !== 'string' || !TOKEN.test(token) ||
          !timingSafeEqual(Buffer.from(token), Buffer.from(state.token))) return false;
      state = { phase: 'pending', peer, address, until: now() + REQUEST_MS };
      onChange(state);
      return true;
    },
    approve(mode) {
      expire();
      if (state.phase !== 'pending' || !['view', 'control'].includes(mode)) return null;
      state = { ...state, phase: 'active', mode, until: now() + SESSION_MS };
      onChange(state);
      return state;
    },
    permits(peer, input = false) {
      expire();
      return state.phase === 'active' && state.peer === peer && (!input || state.mode === 'control');
    },
    closePeer(peer) { if (state.peer === peer) end('disconnected'); },
    end,
  };
}
