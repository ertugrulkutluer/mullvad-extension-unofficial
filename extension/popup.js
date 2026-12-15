import { checkConnection, getRelays, loadSettings, makeLocation, proxyBlocked, refreshServers, saveSettings } from './core.js';
import { ruleHost } from './pac.js';

const $ = (id) => document.getElementById(id);
const t = (key, ...subs) => chrome.i18n.getMessage(key, subs);
const lang = chrome.i18n.getUILanguage();
const regions = new Intl.DisplayNames([lang], { type: 'region' });

let settings;
let siteHost = null;
let onPick = null;
let checkId = 0;

const countryName = (code, fallback) => {
  try { return regions.of(code.slice(0, 2).toUpperCase()); } catch { return fallback; }
};
const placeName = (loc) => `${loc.city}, ${countryName(loc.code, loc.country)}${loc.name ? ` (${loc.name})` : ''}`;
const siteRule = () => settings.rules.find((r) => r.host === siteHost);

function el(tag, text, props = {}) {
  return Object.assign(document.createElement(tag), { textContent: text, ...props });
}

// ---- Home ----

function render() {
  $('enabled').checked = Boolean(settings.enabled && settings.location);
  $('webrtc').checked = settings.webrtc;
  $('pick-global').textContent = settings.location ? placeName(settings.location) : t('chooseLocation');

  $('site').hidden = !siteHost;
  if (siteHost) {
    const rule = siteRule();
    const mode = !rule ? 'default' : rule.location ? 'proxy' : 'direct';
    $('site-host').textContent = siteHost;
    document.querySelector(`input[name=site][value=${mode}]`).checked = true;
    $('pick-site').hidden = mode !== 'proxy';
    if (rule?.location) $('pick-site').textContent = placeName(rule.location);
  }

  const others = settings.rules.filter((r) => r.host !== siteHost);
  $('others').hidden = !others.length;
  $('rules').replaceChildren(...others.map((rule) => {
    const li = el('li', '');
    const label = el('span', rule.host);
    label.append(el('small', rule.location ? placeName(rule.location) : t('siteDirect')));
    const remove = el('button', t('remove'), {
      onclick: () => update({ rules: settings.rules.filter((r) => r !== rule) }),
    });
    remove.setAttribute('aria-label', t('removeRule', rule.host));
    li.append(label, remove);
    return li;
  }));
}

async function update(change) {
  Object.assign(settings, change);
  render();
  await saveSettings(settings);
  await showConnection();
}

function setHop(id, on, where, ip = '') {
  const hop = $(id);
  hop.classList.toggle('off', !on);
  hop.querySelector('.where').textContent = where;
  if (hop.querySelector('.ip')) hop.querySelector('.ip').textContent = ip;
}

async function showConnection() {
  const id = ++checkId;
  const proxied = settings.enabled && settings.location;
  const needsProxy = proxied || settings.rules.some((r) => r.location);
  const where = (r) => [r.city, r.country].filter(Boolean).join(', ');

  $('headline').textContent = t('checking');
  $('advice').hidden = true;
  $('hop-proxy').hidden = !proxied;
  if (proxied) setHop('hop-proxy', false, placeName(settings.location));
  setHop('hop-tunnel', false, '…');
  setHop('hop-exit', false, '…');

  const [{ tunnel, exit }, blocked] = await Promise.all([checkConnection(), proxyBlocked()]);
  if (id !== checkId) return; // A newer check has started.

  const vpn = Boolean(tunnel?.mullvad_exit_ip);
  const safe = Boolean(exit?.mullvad_exit_ip);
  setHop('hop-tunnel', vpn, vpn ? where(tunnel) : tunnel ? t('vpnOff') : t('noAnswer'), vpn ? tunnel.ip : '');
  if (proxied) setHop('hop-proxy', safe && !blocked, placeName(settings.location));
  setHop('hop-exit', safe, exit ? where(exit) : t('noAnswer'), exit?.ip);

  $('headline').textContent = safe ? t('headlineSafe') : exit ? t('headlineExposed') : t(tunnel ? 'headlineProxyDown' : 'headlineBroken');
  const advice = blocked && needsProxy ? t('adviceBlocked')
    : needsProxy && tunnel && !vpn ? t('adviceConnectVpn')
    : !exit && vpn && proxied ? t('adviceTryAnother')
    : !exit && !tunnel ? t('adviceOffline')
    : exit && !safe ? t('adviceVpnOff')
    : '';
  $('advice').textContent = advice;
  $('advice').hidden = !advice;
}

function setSiteRule(location) {
  const rules = settings.rules.filter((r) => r.host !== siteHost);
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
  render(); // Undo a switch or segment the user flipped before going back.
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
      button.append(el('small', t('serverCount', String(city.servers.length))));
      add(city, button);
    }
    if (query.length < 2) continue;
    for (const name of city.servers.filter((s) => s.includes(query)).sort()) {
      add(city, el('button', name, { onclick: () => choose({ code: city.code, name }) }));
    }
  }
  $('results').replaceChildren(...(nodes.length ? nodes : [el('p', t('noMatches'))]));
}

// ---- Wiring ----

document.documentElement.lang = lang;
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder);
for (const node of document.querySelectorAll('[data-i18n-label]')) node.setAttribute('aria-label', t(node.dataset.i18nLabel));

const pickGlobal = () => openPicker((location) => update({ location, enabled: true }));
$('pick-global').onclick = pickGlobal;
$('pick-site').onclick = () => openPicker(setSiteRule);
$('enabled').onchange = (e) => {
  if (e.target.checked && !settings.location) pickGlobal();
  else update({ enabled: e.target.checked });
};
$('webrtc').onchange = (e) => update({ webrtc: e.target.checked });
for (const radio of document.querySelectorAll('input[name=site]')) {
  radio.onchange = () => {
    if (radio.value === 'default') setSiteRule(undefined);
    else if (radio.value === 'direct') setSiteRule(null);
    else if (settings.location) setSiteRule(settings.location);
    else openPicker(setSiteRule);
  };
}
$('back').onclick = closePicker;
$('search').oninput = renderResults;

await refreshServers().catch(() => {});
settings = await loadSettings();
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
siteHost = tab?.url ? ruleHost(tab.url) : null;
render();
showConnection();
