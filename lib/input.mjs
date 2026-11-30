const keyCodes = { Enter: 13, Escape: 27, Backspace: 8, Tab: 9, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Space: 32 };

export function inputLine(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.kind === 'release') return 'R';
  if (item.kind === 'move' || item.kind === 'down' || item.kind === 'up') {
    if (![item.x, item.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) return null;
    const position = String(Math.round(item.x * 65535)) + ' ' + Math.round(item.y * 65535);
    if (item.kind === 'move') return 'M ' + position;
    if (item.button !== 0 && item.button !== 2) return null;
    return (item.kind === 'down' ? 'D ' : 'U ') + position + ' ' + item.button;
  }
  if (item.kind === 'wheel' && Number.isInteger(item.delta) && Math.abs(item.delta) <= 1200) return 'W ' + item.delta;
  if (item.kind === 'key' && typeof item.code === 'string' && Object.hasOwn(keyCodes, item.code)) return 'K ' + keyCodes[item.code];
  if (item.kind === 'text' && typeof item.text === 'string' && item.text.length > 0 && item.text.length <= 120 && !/\p{Cc}/u.test(item.text)) {
    return 'T ' + Buffer.from(item.text, 'utf16le').toString('base64');
  }
  return null;
}
