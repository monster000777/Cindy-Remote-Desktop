import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lanOffer } from '../lib/lan-ice.mjs';

const selected = '10.11.144.110';
const udp = 'a=candidate:234 1 udp 2122260223 10.11.144.110 53122 typ host generation 0 network-id 2';
const tcp = 'a=candidate:456 1 tcp 1518280447 10.11.144.110 9 typ host tcptype active generation 0 network-id 2';

test('LAN offer contains only host candidates for the selected address', () => {
  const offer = ['v=0', 'a=ice-ufrag:3Xpg', udp, tcp, udp.replace(selected, '192.168.133.1'),
    udp.replace(selected, 'peer.local'), udp.replace(selected, 'fd00::12'), udp.replace('typ host', 'typ srflx raddr 192.168.133.1 rport 53122'), ''].join('\r\n');
  assert.equal(lanOffer(offer, selected), ['v=0', 'a=ice-ufrag:3Xpg', udp, tcp, ''].join('\r\n'));
});

test('non-selected connection and RTCP addresses become unspecified without changing media lines', () => {
  const offer = ['m=video 53122 UDP/TLS/RTP/SAVPF 96', 'c=IN IP4 192.168.133.1',
    'a=rtcp:9 IN IP6 fd00::12', 'c=IN IP4 ' + selected, udp, ''].join('\n');
  assert.equal(lanOffer(offer, selected), ['m=video 53122 UDP/TLS/RTP/SAVPF 96', 'c=IN IP4 0.0.0.0',
    'a=rtcp:9 IN IP6 ::', 'c=IN IP4 ' + selected, udp, ''].join('\r\n'));
});

test('LAN offer fails closed without a matching candidate, including an IP prefix match', () => {
  for (const offer of ['', 'c=IN IP4 ' + selected, udp.replace(selected, '10.11.144.11'), udp.replace('typ host', 'typ relay')]) {
    assert.equal(lanOffer(offer, selected), null);
  }
});
