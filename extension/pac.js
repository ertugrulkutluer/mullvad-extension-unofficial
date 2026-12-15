// Pure functions: no chrome.* here, so they can be tested in Node.

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** Turns the API response into the few fields we use, dropping anything malformed or offline. */
export function parseRelays(raw) {
  if (!Array.isArray(raw)) throw new Error('Unexpected relay list');
  return raw
    .filter((r) => r?.online !== false && IPV4.test(r?.ipv4_address) &&
      Number.isInteger(r.port) && r.port > 0 && r.port < 65536 &&
      /^[a-z]{2}-[a-z0-9]+$/.test(r.location?.code) && typeof r.hostname === 'string')
    .map((r) => ({
      name: r.hostname.split('.')[0].replace('-socks5', ''),
      ip: r.ipv4_address,
      port: r.port,
      code: r.location.code,
      city: String(r.location.city),
      country: String(r.location.country),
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
  if (config.alwaysDirect.indexOf(host) !== -1) return 'DIRECT';
  // The exit check reports what ordinary sites see, even if mullvad.net has its own rule.
  if (host === 'am.i.mullvad.net') return config.fallback;

  // Rules are sorted longest first, so the most specific one wins.
  for (let i = 0; i < config.rules.length; i++) {
    const rule = config.rules[i];
    if (host === rule.host || host.slice(-rule.host.length - 1) === '.' + rule.host) return rule.route;
  }
  return config.fallback;
}

// No trailing DIRECT: if every proxy is down the request fails instead of leaking.
const route = (servers) => servers.map((s) => `SOCKS5 ${s.ip}:${s.port}`).join('; ');

/** Returns a PAC script, or null when nothing needs proxying. */
export function buildPac({ enabled, location, rules }) {
  const proxyAll = enabled && location;
  if (!proxyAll && !rules.some((r) => r.location)) return null;
  const config = {
    // The relay list must load, and the tunnel must be checkable, when a proxy is down.
    alwaysDirect: ['api.mullvad.net', 'ipv4.am.i.mullvad.net'],
    rules: [...rules]
      .sort((a, b) => b.host.length - a.host.length)
      .map((r) => ({ host: r.host, route: r.location ? route(r.location.servers) : 'DIRECT' })),
    fallback: proxyAll ? route(location.servers) : 'DIRECT',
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
