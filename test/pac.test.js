import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildPac, parseRelays, pickServers, ruleHost } from '../extension/pac.js';

const here = { city: 'Anywhere' }; // Any location will do, the ports decide the route.
function resolver(rules, ports) {
  const ctx = vm.createContext({}); // Bare context: any outside reference in the PAC throws.
  vm.runInContext(buildPac(rules, ports), ctx);
  return (host) => ctx.FindProxyForURL(`https://${host}/`, host);
}

test('everything goes to the tunnel except the local network', () => {
  const find = resolver([], [5001]);
  assert.equal(find('example.com'), 'SOCKS5 127.0.0.1:5001');
  for (const h of ['localhost', 'printer', 'nas.local', '127.0.0.1', '192.168.1.1', '172.16.0.1', '172.31.9.9', '10.1.2.3', '::1', '[fe80::1]', 'fd00::1', 'api.mullvad.net']) {
    assert.equal(find(h), 'DIRECT', h);
  }
  for (const h of ['172.32.0.1', '10.evil.com', '192.168.1.1.evil.com', 'fd.com', '2606:4700::1', '8.8.8.8', 'am.i.mullvad.net']) {
    assert.match(find(h), /^SOCKS5/, h);
  }
});

test('without a tunnel nothing leaks', () => {
  const find = resolver([{ host: 'a.com', location: here }, { host: 'bank.com', location: null }]);
  assert.equal(find('example.com'), 'SOCKS5 127.0.0.1:1');
  assert.equal(find('a.com'), 'SOCKS5 127.0.0.1:1');
  assert.equal(find('bank.com'), 'DIRECT'); // The user asked for no VPN here.
});

test('site rules: ports match in order, the most specific rule wins', () => {
  const find = resolver([
    { host: 'example.com', location: null },
    { host: 'b.org', location: here },
    { host: 'tv.example.com', location: here },
    { host: 'mullvad.net', location: null },
  ], [5001, 5002, 5003]);
  assert.equal(find('WWW.example.com.'), 'DIRECT');
  assert.equal(find('b.org'), 'SOCKS5 127.0.0.1:5002');
  assert.equal(find('a.tv.example.com'), 'SOCKS5 127.0.0.1:5003');
  assert.equal(find('notexample.com'), 'SOCKS5 127.0.0.1:5001');
  assert.equal(find('am.i.mullvad.net'), 'SOCKS5 127.0.0.1:5001');
});

test('relay list is validated', () => {
  const good = { active: true, hostname: 'se-got-wg-001', country_code: 'se', country_name: 'Sweden', city_code: 'got', city_name: 'Gothenburg', ipv4_addr_in: '185.213.154.66', pubkey: `${'A'.repeat(43)}=`, socks_name: 'se-got-wg-socks5-001.relays.mullvad.net', socks_port: 1080 };
  const list = parseRelays([good, { ...good, active: false }, { ...good, ipv4_addr_in: '1.1.1.1\nx' }, { ...good, pubkey: 'x' }, { ...good, socks_name: 'evil.com' }, null, {}]);
  assert.deepEqual(list, [{ name: 'se-got-wg-001', code: 'se-got', city: 'Gothenburg', country: 'Sweden', relay: { ip: '185.213.154.66', pubkey: good.pubkey, udpPort: 51820, tcpPort: 443 }, socks: 'se-got-wg-socks5-001.relays.mullvad.net:1080' }]);
  assert.throws(() => parseRelays({}));
});

test('server choice', () => {
  const relays = [1, 2, 3, 4, 5].map((n) => ({ name: `s${n}`, code: n < 5 ? 'a-b' : 'c-d' }));
  const picked = pickServers(relays, { code: 'a-b' });
  assert.equal(new Set(picked).size, 3);
  assert.ok(picked.every((r) => r.code === 'a-b'));
  assert.deepEqual(pickServers(relays, { code: 'c-d', name: 's5' }).map((r) => r.name), ['s5']);
  assert.deepEqual(pickServers(relays, { code: 'x-x' }), []);
});

test('rule host', () => {
  assert.equal(ruleHost('https://www.example.com/x'), 'example.com');
  assert.equal(ruleHost('https://münchen.de/'), 'xn--mnchen-3ya.de');
  assert.equal(ruleHost('chrome://settings'), null);
  assert.equal(ruleHost('junk'), null);
});
