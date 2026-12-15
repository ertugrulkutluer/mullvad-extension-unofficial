import { apply, loadSettings, refreshServers } from './core.js';

async function start() {
  await apply(await loadSettings());
  await refreshServers().catch((e) => console.warn('Relay list refresh failed:', e.message));
}

chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
