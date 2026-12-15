import { parseRelays, pickServers } from './pac.js';

const RELAYS_URL = 'https://api.mullvad.net/www/relays/wireguard/';
const MAX_AGE = 12 * 60 * 60 * 1000;

export async function getRelays() {
  const { relayList } = await chrome.storage.local.get('relayList');
  if (relayList && Date.now() - relayList.at < MAX_AGE) return relayList.list;
  try {
    const res = await fetch(RELAYS_URL, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = parseRelays(await res.json());
    if (!list.length) throw new Error('Empty relay list');
    await chrome.storage.local.set({ relayList: { at: Date.now(), list } });
    return list;
  } catch (e) {
    if (relayList) return relayList.list; // An old list beats no list.
    throw e;
  }
}

/** A location stores its servers, so it keeps working when the list can't be loaded. */
export function makeLocation(relays, choice) {
  const servers = pickServers(relays, choice);
  if (!servers.length) return null;
  const { code, city, country } = servers[0];
  return { code, city, country, name: choice.name ?? null, servers: servers.map(({ relay, socks }) => ({ relay, socks })) };
}

/** Swaps out servers Mullvad has retired, staying in the same city. */
export function renewLocation(relays, location) {
  if (!location) return location;
  const live = new Set(relays.map((r) => `${r.relay.ip} ${r.relay.pubkey} ${r.socks}`));
  if (location.servers.every((s) => live.has(`${s.relay.ip} ${s.relay.pubkey} ${s.socks}`))) return location;
  return makeLocation(relays, location) ?? makeLocation(relays, { code: location.code }) ?? location;
}
