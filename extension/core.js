import { parseRelays, pickServers, buildPac } from './pac.js';

const RELAYS_URL = 'https://api.mullvad.net/network/v1-beta1/socks-proxies';
const MAX_AGE = 12 * 60 * 60 * 1000;
const DEFAULTS = { enabled: false, location: null, rules: [], webrtc: true };

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...structuredClone(DEFAULTS), ...settings };
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings });
  await apply(settings);
}

export async function getRelays() {
  const { relays } = await chrome.storage.local.get('relays');
  if (relays && Date.now() - relays.at < MAX_AGE) return relays.list;
  try {
    const res = await fetch(RELAYS_URL, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = parseRelays(await res.json());
    if (!list.length) throw new Error('Empty relay list');
    await chrome.storage.local.set({ relays: { at: Date.now(), list } });
    return list;
  } catch (e) {
    if (relays) return relays.list; // An old list beats no list.
    throw e;
  }
}

export function makeLocation(relays, choice) {
  const servers = pickServers(relays, choice);
  if (!servers.length) return null;
  const { code, city, country } = servers[0];
  return { code, city, country, name: choice.name ?? null, servers: servers.map(({ ip, port }) => ({ ip, port })) };
}

/** Replaces servers Mullvad has retired since they were chosen, staying in the same city. */
export async function refreshServers() {
  const relays = await getRelays();
  const live = new Set(relays.map((r) => `${r.ip}:${r.port}`));
  const settings = await loadSettings();
  let changed = false;
  const renew = (loc) => {
    if (!loc || loc.servers.every((s) => live.has(`${s.ip}:${s.port}`))) return loc;
    const next = makeLocation(relays, loc) ?? makeLocation(relays, { code: loc.code });
    if (next) changed = true;
    return next ?? loc;
  };
  settings.location = renew(settings.location);
  settings.rules = settings.rules.map((r) => ({ ...r, location: renew(r.location) }));
  if (changed) await saveSettings(settings);
}

export async function apply(settings) {
  const pac = buildPac(settings);
  if (pac) {
    await chrome.proxy.settings.set({
      scope: 'regular',
      value: { mode: 'pac_script', pacScript: { data: pac, mandatory: true } },
    });
  } else {
    await chrome.proxy.settings.clear({ scope: 'regular' });
  }

  const webrtc = chrome.privacy.network.webRTCIPHandlingPolicy;
  if (settings.webrtc) await webrtc.set({ value: 'disable_non_proxied_udp' });
  else await webrtc.clear({});

  const on = settings.enabled && settings.location;
  await chrome.action.setBadgeText({ text: on ? settings.location.code.slice(0, 2).toUpperCase() : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#b8375a' });
  await chrome.action.setBadgeTextColor({ color: '#ffffff' });
}

/** True when another extension or a policy owns the proxy setting, so ours has no effect. */
export async function proxyBlocked() {
  const { levelOfControl } = await chrome.proxy.settings.get({});
  return levelOfControl === 'controlled_by_other_extensions' || levelOfControl === 'not_controllable';
}

async function check(host) {
  try {
    const res = await fetch(`https://${host}/json`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** `tunnel` is the exit without the proxy, `exit` is what ordinary sites see. */
export async function checkConnection() {
  const [tunnel, exit] = await Promise.all([check('ipv4.am.i.mullvad.net'), check('am.i.mullvad.net')]);
  return { tunnel, exit };
}
