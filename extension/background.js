import { buildPac } from './pac.js';
import { getRelays, makeLocation, renewLocation } from './relays.js';

const HELPER = 'com.github.ertugrulkutluer.mullvad_unofficial';
const DEFAULT_CITY = 'de-fra';
const RETRY = 'retry';

// ---- Helper process. Chrome starts it on connect and stops it on disconnect. ----

let port = null;
let nextId = 0;
const waiting = new Map();

function openPort() {
  const p = chrome.runtime.connectNative(HELPER);
  port = p;
  p.onMessage.addListener((m) => {
    if (m.event === 'down') return lost();
    const call = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) call?.reject(new Error(m.error));
    else call?.resolve(m.result);
  });
  p.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? '';
    if (port !== p) return;
    port = null;
    // "Forbidden" is a helper from before this extension's ID was known to it.
    rejectWaiting(/not found/i.test(reason) ? 'HELPER_MISSING' : /forbidden/i.test(reason) ? 'HELPER_OLD' : 'HELPER_STOPPED');
    if (ports) lost();
  });
}

function call(cmd, args = {}) {
  if (!port) openPort();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    port.postMessage({ id, cmd, ...args });
  });
}

function rejectWaiting(code) {
  for (const call of waiting.values()) call.reject(new Error(code));
  waiting.clear();
}

function closePort() {
  const p = port;
  port = null; // First, so its onDisconnect is not taken for a crash.
  p?.disconnect();
  rejectWaiting('CANCELLED'); // Chrome doesn't report a disconnect we asked for.
}

// ---- State ----

let ports = null; // Set while the tunnel is up.
let error = null;
let connecting = false;

async function loadConfig() {
  const { config } = await chrome.storage.local.get('config');
  return { on: false, location: null, rules: [], webrtc: true, ...config };
}

// One change at a time, in order.
let queue = Promise.resolve();
let queued = 0;
let choices = 0; // The user's choices that are still waiting for their turn.
function enqueue(job) {
  queued++;
  queue = queue.then(job, job).finally(() => { queued--; });
  return queue;
}

/** Gives up on a connection attempt, which can take half a minute, so the user's next choice applies now. */
function interrupt() {
  if (connecting) closePort();
}

function lost() {
  ports = null;
  enqueue(sync);
}

async function setProxy(config) {
  const webrtc = chrome.privacy.network.webRTCIPHandlingPolicy;
  if (config.on && config.webrtc) await webrtc.set({ value: 'disable_non_proxied_udp' });
  else await webrtc.clear({});
  if (!config.on) return chrome.proxy.settings.clear({ scope: 'regular' });
  return chrome.proxy.settings.set({
    scope: 'regular',
    value: { mode: 'pac_script', pacScript: { data: buildPac(config.rules, ports ?? []), mandatory: true } },
  });
}

function badge(config) {
  const text = !config.on ? '' : error ? '!' : ports ? config.location.code.slice(0, 2).toUpperCase() : '…';
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeTextColor({ color: '#ffffff' });
  chrome.action.setBadgeBackgroundColor({ color: error ? '#8a4b00' : '#b8375a' });
}

/** Makes the browser match the saved config. Safe to call at any time. */
async function sync() {
  const config = await loadConfig();
  if (!config.on) {
    ports = error = null;
    await chrome.alarms.clear(RETRY);
    await setProxy(config);
    closePort();
    badge(config);
    return;
  }
  if (!ports) await setProxy(config); // Block before connecting, so nothing leaks meanwhile.
  await chrome.alarms.create(RETRY, { periodInMinutes: 0.5 });
  if (choices) return; // The user has already chosen something else. Don't make that wait for this.
  error = null;
  connecting = true;
  badge(config);
  try {
    const sites = config.rules.filter((r) => r.location);
    const result = await call('connect', {
      relays: config.location.servers.map((s) => s.relay),
      sites: sites.map((r) => r.location.servers.map((s) => s.socks)),
    });
    ports = result.ports;
  } catch (e) {
    ports = null;
    connecting = false;
    if (e.message === 'CANCELLED') return; // Whatever cancelled it is next in the queue. Pages stay blocked until then.
    error = e.message;
  }
  connecting = false;
  await setProxy(config);
  badge(config);
}

async function change(update) {
  const config = { ...(await loadConfig()), ...update };
  if (config.on && !config.location) {
    const relays = await getRelays();
    config.location = makeLocation(relays, { code: DEFAULT_CITY }) ?? makeLocation(relays, { code: relays[0].code });
  }
  await chrome.storage.local.set({ config });
  await sync();
}

async function state() {
  let loggedIn = false;
  let helper = 'ok';
  try {
    ({ loggedIn } = await call('status'));
  } catch (e) {
    if (e.message === 'HELPER_MISSING') helper = 'missing';
    if (e.message === 'HELPER_OLD') helper = 'old';
  }
  const config = await loadConfig();
  if (!config.on) closePort();
  return { helper, loggedIn, config, error, connected: Boolean(ports) };
}

const commands = {
  state,
  /** Answers without waiting its turn, so the popup has something to show during a slow connect. */
  async peek() {
    return connecting ? { helper: 'ok', loggedIn: true, config: await loadConfig(), error: null, connected: false } : null;
  },
  async set({ update }) {
    await change(update);
    return state();
  },
  async login({ account }) {
    await call('login', { account });
    // The device exists now, so a later problem must not send the user back to log in twice.
    await change({ on: true }).catch(() => { error = 'API_UNREACHABLE'; });
    return state();
  },
  async logout() {
    await change({ on: false });
    await call('logout');
    return state();
  },
};

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !Object.hasOwn(commands, message?.type)) return;
  if (message.type === 'peek') {
    commands.peek().then(reply);
    return true;
  }
  const choice = message.type !== 'state';
  if (choice) {
    choices++;
    interrupt();
  }
  enqueue(() => {
    if (choice) choices--;
    return commands[message.type](message);
  }).then(reply, (e) => reply({ failed: e.message }));
  return true; // Reply later.
});

async function start() {
  await sync();
  try {
    const relays = await getRelays();
    const config = await loadConfig();
    const before = JSON.stringify(config);
    config.location = renewLocation(relays, config.location);
    config.rules = config.rules.map((r) => ({ ...r, location: renewLocation(relays, r.location) }));
    if (JSON.stringify(config) === before) return;
    await chrome.storage.local.set({ config });
    await sync();
  } catch (e) {
    console.warn('Location list refresh failed:', e.message);
  }
}

chrome.runtime.onStartup.addListener(() => enqueue(start));
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') chrome.tabs.create({ url: 'popup.html' });
  await chrome.storage.local.remove(['settings', 'relays']); // Left over from 0.1.
  enqueue(start);
});
// Only when idle. Attempts can take longer than the alarm's interval and would pile up.
chrome.alarms.onAlarm.addListener(() => { if (!ports && !queued) enqueue(sync); });
