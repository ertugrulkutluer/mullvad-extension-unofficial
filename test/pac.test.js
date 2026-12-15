import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildPac, parseRelays, pickServers, ruleHost } from '../extension/pac.js';

const loc = (...ips) => ({ servers: ips.map((ip) => ({ ip, port: 1080 })) });
function resolver(settings) {
  const ctx = vm.createContext({}); // Bare context: any outside reference in the PAC throws.
  vm.runInContext(buildPac({ enabled: false, location: null, rules: [], ...settings }), ctx);
  return (host) => ctx.FindProxyForURL(`https://${host}/`, host);
}

test('nothing to proxy means no PAC', () => {
  assert.equal(buildPac({ enabled: false, location: loc('10.0.0.1'), rules: [] }), null);
  assert.equal(buildPac({ enabled: true, location: null, rules: [{ host: 'a.com', location: null }] }), null);
});

test('global proxy fails closed and skips the local network', () => {
  const find = resolver({ enabled: true, location: loc('10.124.0.1', '10.124.0.2') });
  assert.equal(find('example.com'), 'SOCKS5 10.124.0.1:1080; SOCKS5 10.124.0.2:1080');
  for (const h of ['localhost', 'printer', 'nas.local', '127.0.0.1', '192.168.1.1', '172.16.0.1', '172.31.9.9', '10.1.2.3', '::1', '[fe80::1]', 'fd00::1', 'api.mullvad.net', 'ipv4.am.i.mullvad.net']) {
    assert.equal(find(h), 'DIRECT', h);
  }
  for (const h of ['172.32.0.1', '10.evil.com', '192.168.1.1.evil.com', 'fd.com', '2606:4700::1', '8.8.8.8']) {
    assert.match(find(h), /^SOCKS5/, h);
  }
});

test('the most specific site rule wins', () => {
  const find = resolver({
    enabled: true, location: loc('10.124.0.1'),
    rules: [{ host: 'example.com', location: null }, { host: 'tv.example.com', location: loc('10.124.0.9') }, { host: 'mullvad.net', location: null }],
  });
  assert.equal(find('example.com'), 'DIRECT');
  assert.equal(find('WWW.example.com.'), 'DIRECT');
  assert.equal(find('a.tv.example.com'), 'SOCKS5 10.124.0.9:1080');
  assert.equal(find('notexample.com'), 'SOCKS5 10.124.0.1:1080');
  assert.equal(find('am.i.mullvad.net'), 'SOCKS5 10.124.0.1:1080');
});

test('a proxied site works while the global proxy is off', () => {
  const find = resolver({ location: loc('10.124.0.1'), rules: [{ host: 'a.com', location: loc('10.124.0.5') }] });
  assert.equal(find('a.com'), 'SOCKS5 10.124.0.5:1080');
  assert.equal(find('b.com'), 'DIRECT');
});

test('relay list is validated', () => {
  const good = { online: true, hostname: 'se-got-wg-socks5-001.relays.mullvad.net', ipv4_address: '10.124.0.3', port: 1080, location: { city: 'Gothenburg', code: 'se-got', country: 'Sweden' } };
  const list = parseRelays([good, { ...good, online: false }, { ...good, ipv4_address: '1.1.1.1; DIRECT' }, { ...good, port: '1080' }, null, {}]);
  assert.deepEqual(list, [{ name: 'se-got-wg-001', ip: '10.124.0.3', port: 1080, code: 'se-got', city: 'Gothenburg', country: 'Sweden' }]);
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
