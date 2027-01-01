import { getRelays, makeLocation } from './relays.js';
import { ruleHost } from './pac.js';

const $ = (id) => document.getElementById(id);
const t = (key, ...subs) => chrome.i18n.getMessage(key, subs);
const lang = chrome.i18n.getUILanguage();
const regions = new Intl.DisplayNames([lang], { type: 'region' });

let state; // What the background last reported.
let siteHost = null;
let onPick = null;
let busy = 0;

const countryName = (code, fallback) => {
  try { return regions.of(code.slice(0, 2).toUpperCase()); } catch { return fallback; }
};
const placeName = (loc) => `${loc.city}, ${countryName(loc.code, loc.country)}${loc.name ? ` (${loc.name})` : ''}`;
const siteRule = () => state.config.rules.find((r) => r.host === siteHost);
const errorText = (code) => t(`error_${code}`) || t('error_OTHER');

function el(tag, text, props = {}) {
  return Object.assign(document.createElement(tag), { textContent: text, ...props });
}

// ---- Home ----

function render() {
  const { helper, loggedIn, config, error, connected } = state;
  const ready = helper === 'ok';
  $('setup').hidden = ready;
  $('setup-text').textContent = t(helper === 'old' ? 'setupTextOld' : 'setupText');
  $('login').hidden = !ready || loggedIn;
  $('home').hidden = !ready || !loggedIn || !$('picker').hidden;
  // Without the switch on the home view, this is the only way out. Even the helper's download is blocked.
  $('blocked').hidden = !config.on || (ready && loggedIn);
  if (!ready || !loggedIn) return;

  $('on').checked = config.on;
  $('webrtc').checked = config.webrtc;
  $('pick-global').textContent = config.location ? placeName(config.location) : t('chooseLocation');
  $('headline').textContent = !config.on ? t('headlineOff')
    : connected ? t('headlineOn') : error ? t('headlineFailed') : t('headlineConnecting');
  $('advice').hidden = !error;
  if (error) $('advice').textContent = errorText(error);
  $('route').hidden = !config.on || !connected;

  $('site').hidden = !siteHost || !config.on;
  if (siteHost) {
    const rule = siteRule();
    const mode = !rule ? 'default' : rule.location ? 'other' : 'direct';
    $('site-host').textContent = siteHost;
    document.querySelector(`input[name=site][value=${mode}]`).checked = true;
    $('pick-site').hidden = mode !== 'other';
    if (rule?.location) $('pick-site').textContent = placeName(rule.location);
  }

  const others = config.rules.filter((r) => r.host !== siteHost);
  $('others').hidden = !others.length || !config.on;
  $('rules').replaceChildren(...others.map((rule) => {
    const li = el('li', '');
    const label = el('span', rule.host);
    label.append(el('small', rule.location ? placeName(rule.location) : t('siteDirect')));
    const remove = el('button', t('remove'), {
      onclick: () => update({ rules: state.config.rules.filter((r) => r !== rule) }),
    });
    remove.setAttribute('aria-label', t('removeRule', rule.host));
    li.append(label, remove);
    return li;
  }));
}

async function update(change) {
  const mine = ++busy;
  // Show the choice at once. The background's answer replaces it.
  const reconnects = 'on' in change || 'location' in change;
  state = { ...state, config: { ...state.config, ...change }, error: null, connected: state.connected && !reconnects };
  render();
  const next = await chrome.runtime.sendMessage({ type: 'set', update: change });
  if (mine !== busy) return; // A newer change is on its way.
  state = next.failed ? { ...state, error: next.failed } : next;
  render();
  showExit();
}

/** Asks Mullvad which address it sees, through the tunnel. */
async function showExit() {
  if (!state.connected) return;
  const mine = busy;
  $('exit-place').textContent = '…';
  $('exit-ip').textContent = '';
  let exit = null;
  try {
    const res = await fetch('https://am.i.mullvad.net/json', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    exit = await res.json();
  } catch { /* Handled as no answer. */ }
  if (mine !== busy) return;
  const ok = exit?.mullvad_exit_ip === true;
  $('exit-place').textContent = exit ? [exit.city, exit.country].filter(Boolean).join(', ') : t('noAnswer');
  $('exit-ip').textContent = exit?.ip ?? '';
  $('advice').hidden = ok;
  if (!ok) {
    $('headline').textContent = t('headlineFailed');
    $('advice').textContent = t(exit ? 'adviceNotMullvad' : 'adviceNoTraffic');
  }
}

function setSiteRule(location) {
  const rules = state.config.rules.filter((r) => r.host !== siteHost);
  if (location !== undefined) rules.push({ host: siteHost, location });
  return update({ rules });
}

// ---- Location picker ----

let relays = [];

async function openPicker(callback) {
  onPick = callback;
  $('home').hidden = true;
  $('picker').hidden = false;
  $('search').value = '';
  $('search').focus();
  $('results').replaceChildren(el('p', t('loading')));
  try {
    relays = await getRelays();
    renderResults();
  } catch {
    $('results').replaceChildren(el('p', t('listFailed')));
  }
}

function closePicker() {
  onPick = null;
  $('picker').hidden = true;
  $('home').hidden = false;
  render(); // Undo a segment the user flipped before going back.
}

function choose(choice) {
  const location = makeLocation(relays, choice);
  const callback = onPick;
  closePicker();
  if (location) callback(location);
}

function renderResults() {
  const fold = (s) => s.toLocaleLowerCase(lang).normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
  const query = fold($('search').value.trim());
  const cities = new Map();
  for (const r of relays) {
    if (!cities.has(r.code)) cities.set(r.code, { ...r, country: countryName(r.code, r.country), englishCountry: r.country, servers: [] });
    cities.get(r.code).servers.push(r.name);
  }
  const compare = new Intl.Collator(lang).compare;
  const sorted = [...cities.values()].sort((a, b) => compare(a.country, b.country) || compare(a.city, b.city));

  const nodes = [];
  let lastCountry = null;
  const add = (city, button) => {
    if (city.country !== lastCountry) nodes.push(el('h3', (lastCountry = city.country)));
    nodes.push(button);
  };
  for (const city of sorted) {
    if ([city.city, city.country, city.englishCountry].some((s) => fold(s).includes(query))) {
      const button = el('button', city.city, { onclick: () => choose({ code: city.code }) });
      button.append(el('small', city.servers.length === 1 ? t('serverCountOne') : t('serverCount', String(city.servers.length))));
      add(city, button);
    }
    if (query.length < 2) continue;
    for (const name of city.servers.filter((s) => s.includes(query)).sort()) {
      add(city, el('button', name, { onclick: () => choose({ code: city.code, name }) }));
    }
  }
  $('results').replaceChildren(...(nodes.length ? nodes : [el('p', t('noMatches'))]));
}

// ---- Helper download ----

async function prepareSetup() {
  const base = `https://github.com/ertugrulkutluer/mullvad-extension-unofficial/releases/latest/download`;
  const { os } = await chrome.runtime.getPlatformInfo();
  const file = { mac: 'mullvad-helper-mac.pkg', win: 'mullvad-helper-windows.exe' }[os];
  $('download').hidden = !file;
  $('linux').hidden = os !== 'linux';
  if (file) $('download').href = `${base}/${file}`;
  $('command').textContent = `curl -fsSL ${base}/install-linux.sh | sh`;
  $('download-help').textContent = t(`help_${os}`) || t('help_other');
  const started = () => { $('waiting').hidden = false; };
  $('download').onclick = started;
  $('copy').onclick = async () => {
    await navigator.clipboard.writeText($('command').textContent);
    $('copy').textContent = t('copied');
    started();
  };
}

/** Moves on by itself once the helper is installed. */
async function waitForHelper() {
  while (state.helper !== 'ok') {
    await new Promise((r) => setTimeout(r, 1500));
    state = await chrome.runtime.sendMessage({ type: 'state' });
    render();
  }
  if (!state.loggedIn) $('account').focus();
}

// ---- Wiring ----

document.documentElement.lang = lang;
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder);
for (const node of document.querySelectorAll('[data-i18n-label]')) node.setAttribute('aria-label', t(node.dataset.i18nLabel));

$('on').onchange = (e) => update({ on: e.target.checked });
$('turn-off').onclick = () => update({ on: false });
$('webrtc').onchange = (e) => update({ webrtc: e.target.checked });
$('pick-global').onclick = () => openPicker((location) => update({ location, on: true }));
$('pick-site').onclick = () => openPicker(setSiteRule);
for (const radio of document.querySelectorAll('input[name=site]')) {
  radio.onchange = () => {
    if (radio.value === 'default') setSiteRule(undefined);
    else if (radio.value === 'direct') setSiteRule(null);
    else openPicker(setSiteRule);
  };
}
$('back').onclick = closePicker;
$('search').oninput = renderResults;

$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  $('login-error').hidden = true;
  $('login-button').disabled = true;
  $('login-button').textContent = t('loggingIn');
  const next = await chrome.runtime.sendMessage({ type: 'login', account: $('account').value });
  $('login-button').disabled = false;
  $('login-button').textContent = t('logIn');
  if (next.failed) {
    $('login-error').textContent = errorText(next.failed);
    $('login-error').hidden = false;
    return;
  }
  $('account').value = '';
  state = next;
  render();
  showExit();
};
$('logout').onclick = async () => {
  const next = await chrome.runtime.sendMessage({ type: 'logout' });
  if (!next.failed) state = next;
  render();
};

await prepareSetup();
const inTab = Boolean(await chrome.tabs.getCurrent());
document.documentElement.classList.toggle('page', inTab);
$('page-hint').hidden = !inTab;
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
siteHost = tab?.url ? ruleHost(tab.url) : null;
state = await chrome.runtime.sendMessage({ type: 'peek' });
if (state) render();
const opened = busy;
const settled = await chrome.runtime.sendMessage({ type: 'state' });
if (opened === busy) {
  state = settled;
  render();
  showExit();
  if (state.helper !== 'ok') waitForHelper();
}
