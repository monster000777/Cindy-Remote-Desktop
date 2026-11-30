export function lanOffer(sdp, address) {
  let found = false;
  const result = [];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('a=candidate:')) {
      const fields = line.split(/ +/);
      if (fields[4] !== address || fields[6] !== 'typ' || fields[7] !== 'host') continue;
      found = true;
    }
    result.push(line.replace(/^((?:c=IN|a=rtcp:\d+ IN) (IP[46]) )(\S+)$/, (original, prefix, family, endpoint) => {
      if (endpoint === address && family === 'IP4') return original;
      return prefix + (family === 'IP4' ? '0.0.0.0' : '::');
    }));
  }
  return found ? result.join('\r\n') : null;
}
