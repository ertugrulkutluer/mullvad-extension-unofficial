// Pure functions: no chrome.* here, so they can be tested in Node.

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** Turns the API response into the few fields we use, dropping anything malformed or offline. */
export function parseRelays(raw) {
  if (!Array.isArray(raw)) throw new Error('Unexpected relay list');
  return raw
    .filter((r) => r?.active === true && IPV4.test(r.ipv4_addr_in) &&
      /^[A-Za-z0-9+/]{43}=$/.test(r.pubkey) &&
      /^[a-z0-9-]+\.relays\.mullvad\.net$/.test(r.socks_name) && Number.isInteger(r.socks_port) &&
      /^[a-z]{2}$/.test(r.country_code) && /^[a-z0-9]+$/.test(r.city_code) && typeof r.hostname === 'string')
    .map((r) => ({
      name: r.hostname,
      code: `${r.country_code}-${r.city_code}`,
      city: String(r.city_name),
      country: String(r.country_name),
      relay: { ip: r.ipv4_addr_in, pubkey: r.pubkey, udpPort: 51820, tcpPort: 443 },
      socks: `${r.socks_name}:${r.socks_port}`, // Only reachable inside the tunnel.
    }));
}

/**
 * Picks servers for a location. A city gets up to three, so one dead server
 * fails over to another in the same city. A specific server gets only itself.
 */
export function pickServers(relays, { code, name }, random = Math.random) {
  if (name) return relays.filter((r) => r.name === name).slice(0, 1);
  const pool = relays.filter((r) => r.code === code);
  const picked = [];
  while (pool.length && picked.length < 3) {
    picked.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  }
  return picked;
}

/** The PAC program. Serialised with toString(), so it must not use anything outside itself. */
function findProxy(url, host, config) {
  host = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const isV6 = host.indexOf(':') !== -1;

  // Local network. Matched on the literal text only: resolving names here would leak DNS.
  if (isV6 ? /^(::1$|fe[89ab]|f[cd])/.test(host)
    : host.indexOf('.') === -1 || /\.(localhost|local)$/.test(host) ||
      (/^\d+\.\d+\.\d+\.\d+$/.test(host) &&
        /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))) {
    return 'DIRECT';
  }
  // The location list must load while the tunnel is down.
  if (host === 'api.mullvad.net') return 'DIRECT';
  // The exit check reports what ordinary sites see, even if mullvad.net has its own rule.
  if (host === 'am.i.mullvad.net') return config.main;

  // Rules are sorted longest first, so the most specific one wins.
  for (let i = 0; i < config.rules.length; i++) {
    const rule = config.rules[i];
    if (host === rule.host || host.slice(-rule.host.length - 1) === '.' + rule.host) return rule.route;
  }
  return config.main;
}

// Port 1 refuses connections. Used until the tunnel is up, so pages fail instead of leaking.
// For the same reason there is never a DIRECT to fall back to.
const route = (port) => `SOCKS5 127.0.0.1:${port ?? 1}`;

/** `ports` comes from the helper: [all sites, then one per rule that has a location]. */
export function buildPac(rules, ports = []) {
  const [main, ...sites] = ports;
  const config = {
    main: route(main),
    rules: rules
      .map((r) => ({ host: r.host, route: r.location ? route(sites.shift()) : 'DIRECT' }))
      .sort((a, b) => b.host.length - a.host.length),
  };
  return `const findProxy = ${findProxy.toString()};
const config = ${JSON.stringify(config)};
function FindProxyForURL(url, host) { return findProxy(url, host, config); }`;
}

/** The host a rule for this page should cover, or null for pages that can't have one. */
export function ruleHost(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const bare = host.replace(/^www\./, '');
  return bare.includes('.') || bare.includes(':') ? bare : host;
}
