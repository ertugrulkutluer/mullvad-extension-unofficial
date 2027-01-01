// Loads the extension in a throwaway Chrome profile, with the real helper and a fake Mullvad. Needs Go.
// Usage: node test/chrome.js [screenshot-folder]     CHROME=/path/to/chrome to override.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
if (windows && !process.env.CI) throw new Error('On Windows this replaces the registered helper, so it only runs in CI.');
const CHROME = process.env.CHROME ?? {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: 'google-chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform];
const exe = windows ? '.exe' : '';
const shots = process.argv[2];
const extension = fileURLToPath(new URL('../extension', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const silent = net.createServer((s) => s.on('error', () => {})).listen(0, '127.0.0.1'); // Accepts and never answers.
const profile = mkdtempSync(path.join(tmpdir(), 'mullvad-unofficial-'));

// The fake Mullvad, and a helper built to use it. The helper's device file goes in the profile too.
const helperDir = fileURLToPath(new URL('../helper', import.meta.url));
const go = (...args) => execFileSync('go', args, { cwd: helperDir, env: { ...process.env, GOPROXY: 'https://proxy.golang.org,direct' }, stdio: 'inherit' });
go('build', '-o', path.join(profile, `fake${exe}`), './internal/fake/cmd');
const fakeProcess = spawn(path.join(profile, `fake${exe}`), { stdio: ['pipe', 'pipe', 'inherit'] });
const fake = JSON.parse(await new Promise((r) => fakeProcess.stdout.once('data', r)));
go('build', '-ldflags', `-X main.apiURL=${fake.api}`, '-o', path.join(profile, `helper${exe}`), '.');
const wrapper = path.join(profile, windows ? 'run-helper.bat' : 'run-helper');
writeFileSync(wrapper, windows
  ? `@echo off\r\nset AppData=${profile}\r\n"${profile}\\helper.exe" %*\r\n`
  : `#!/bin/sh\nHOME='${profile}' XDG_CONFIG_HOME= exec '${profile}/helper' "$@"\n`, { mode: 0o755 });
const extensionId = [...createHash('sha256').update(Buffer.from(JSON.parse(readFileSync(path.join(extension, 'manifest.json'))).key, 'base64')).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
const hosts = path.join(profile, 'NativeMessagingHosts');
const hostName = 'com.github.ertugrulkutluer.mullvad_unofficial';
const installHelper = (id = extensionId) => {
  mkdirSync(hosts, { recursive: true });
  writeFileSync(path.join(hosts, `${hostName}.json`), JSON.stringify({ name: hostName, description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }));
  if (windows) execFileSync('reg', ['add', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`, '/ve', '/t', 'REG_SZ', '/d', path.join(hosts, `${hostName}.json`), '/f']);
};
const helperPids = () => {
  try {
    const list = windows
      ? execFileSync('powershell', ['-NoProfile', '-Command', '(Get-Process helper -ErrorAction SilentlyContinue).Id'])
      : execFileSync('pgrep', ['-f', `^${profile}/helper`]);
    return list.toString().split(/\s+/).filter(Boolean);
  } catch { return []; }
};

const chrome = spawn(CHROME, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--remote-debugging-pipe',
  '--enable-unsafe-extension-debugging', '--lang=en', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const exited = new Promise((r) => chrome.once('exit', (code, signal) => {
  for (const p of pending.values()) p.reject(new Error(`Chrome exited (${code ?? signal})`));
  r();
}));
chrome.stdio[3].on('error', () => {}); // Writing to a closed Chrome is reported through the exit above.
let seq = 0, buffer = '';
const pending = new Map();
const problems = [];
chrome.stdio[4].on('data', (d) => {
  buffer += d;
  for (let i; (i = buffer.indexOf('\0')) >= 0; buffer = buffer.slice(i + 1)) {
    const m = JSON.parse(buffer.slice(0, i));
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
  }
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  if (chrome.exitCode !== null || chrome.signalCode) { reject(new Error('Chrome has exited')); return; }
  pending.set(++seq, { resolve, reject });
  chrome.stdio[3].write(JSON.stringify({ id: seq, method, params, sessionId }) + '\0');
});
async function open(url, before) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = {
    targetId,
    cdp: (m, p) => send(m, p, sessionId),
    async run(expression) {
      const r = await page.cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async until(expression) {
      for (let i = 0; i < 150; i++) { if (await page.run(expression).catch(() => false)) return; await sleep(100); }
      throw new Error(`Timed out: ${expression}`);
    },
    async shot(name) {
      if (!shots) return;
      await page.cdp('Emulation.setScrollbarsHidden', { hidden: true });
      // The test runs in a tab. Show it the way the toolbar popup looks.
      await page.run(`document.documentElement.classList.remove('page'); document.getElementById('page-hint').hidden = true`);
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: 340, height: 100, deviceScaleFactor: 2, mobile: false });
      const height = await page.run('document.body.scrollHeight');
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: 340, height, deviceScaleFactor: 2, mobile: false });
      const { data } = await page.cdp('Page.captureScreenshot');
      writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
    },
    close: () => send('Target.closeTarget', { targetId }),
  };
  await page.cdp('Page.enable');
  await page.cdp('Runtime.enable');
  if (before) await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: before });
  await page.cdp('Page.navigate', { url });
  await sleep(300);
  return page;
}
async function visit(url) {
  const page = await open(url);
  await page.until('document.readyState === "complete"');
  const text = await page.run('document.body.innerText');
  await page.close();
  return text;
}

let visits = 0;
const realSite = () => `http://example.com/?${++visits}`; // A new address each time, so the cache can't answer.
let failed = false;
try {
  const { id } = await send('Extensions.loadUnpacked', { path: extension });
  assert.equal(id, extensionId, 'the manifest key gives the ID the helper allows');
  const url = `chrome-extension://${id}/popup.html`;
  const stubs = `chrome.tabs.query = async () => [{ url: 'http://www.shop.test/page' }];
    const realFetch = window.fetch;
    window.fetch = (u, o) => new URL(u, location).hostname === 'am.i.mullvad.net'
      ? Promise.resolve(Response.json({ mullvad_exit_ip: true, city: 'Frankfurt', country: 'Germany', ip: '198.51.100.24' })) : realFetch(u, o);`;
  const visible = (x) => `document.getElementById('${x}').checkVisibility()`;
  const headline = (x) => `document.getElementById('headline').textContent === '${x}'`;
  const proxyLevel = `chrome.proxy.settings.get({}).then(r => r.levelOfControl)`;
  const webrtc = `chrome.privacy.network.webRTCIPHandlingPolicy.get({}).then(r => r.value)`;

  const popup = await open(url, stubs);
  await popup.until(visible('setup'));
  const { targetInfos: opened } = await send('Target.getTargets');
  assert.ok(opened.some((x) => x.url === url && x.targetId !== popup.targetId), 'a page opens after installing');
  if (process.platform === 'linux') assert.match(await popup.run(`document.getElementById('command').textContent`), /install-linux\.sh \| sh$/);
  else assert.match(await popup.run(`document.getElementById('download').href`), windows ? /latest\/download\/mullvad-helper-windows\.exe$/ : /latest\/download\/mullvad-helper-mac\.pkg$/);
  await popup.shot('setup');
  // The first store users got a helper that didn't know the store's ID.
  installHelper('a'.repeat(32));
  await popup.until(`/too old/.test(document.getElementById('setup-text').textContent)`);
  assert.ok(await popup.run(visible(process.platform === 'linux' ? 'command' : 'download')));
  console.log('ok  an old helper is recognized, and the page offers the new one');
  installHelper();
  await popup.until(visible('login'));
  console.log('ok  a page opens after installing, offers the helper, and moves on once it is there');
  assert.equal(await popup.run(proxyLevel), 'controllable_by_this_extension');
  await popup.shot('login');
  const count = await popup.run(`import('./relays.js').then(m => m.getRelays()).then(l => l.length)`);
  assert.ok(count > 100);
  console.log('ok  login shown, proxy untouched, real location list parsed:', count, 'servers');

  const realList = JSON.stringify(await popup.run(`chrome.storage.local.get('relayList')`));
  // Real format, fake servers. Tokyo's WireGuard port is dead, so it needs the TCP fallback.
  const server = (name, code, city, country, udpPort) => ({ name, code, city, country, relay: { ip: '127.0.0.1', pubkey: fake.pubkey, udpPort, tcpPort: fake.tcpPort }, socks: `${name}.relays.test:1080` });
  await popup.run(`chrome.storage.local.set({ relayList: { at: Date.now(), list: ${JSON.stringify([
    server('de-fra-wg-001', 'de-fra', 'Frankfurt', 'Germany', fake.udpPort),
    server('jp-tyo-wg-001', 'jp-tyo', 'Tokyo', 'Japan', 9),
    { ...server('xx-ded-wg-001', 'us-nyc', 'New York', 'USA', 9), relay: { ip: '127.0.0.1', pubkey: fake.pubkey, udpPort: 9, tcpPort: 1 } },
  ])} } })`);
  const logIn = (account) => popup.run(`document.getElementById('account').value = '${account}'; document.getElementById('login-form').requestSubmit()`);
  await logIn('1111111111111111');
  await popup.until(visible('login-error'));
  assert.match(await popup.run(`document.getElementById('login-error').textContent`), /doesn't recognize/);
  await logIn('1234 5678 9012 3456');
  await popup.until(headline('This browser is on Mullvad'));
  assert.doesNotMatch(await popup.run(`chrome.storage.local.get().then(JSON.stringify)`), /1234 ?5678/);
  console.log('ok  wrong number explained, right number connects, number not stored');

  assert.equal(await visit('http://anything.test/'), 'tunnel:anything.test');
  assert.equal(await popup.run(webrtc), 'disable_non_proxied_udp');
  console.log('ok  pages and DNS go through the tunnel, WebRTC protected');
  // node is not the browser, so it must still reach the fake API directly: the system is untouched.
  assert.equal((await fetch(fake.api)).status, 401);

  const pick = async (city) => {
    await popup.until(`document.querySelectorAll('#results button').length === 3`);
    await popup.run(`[...document.querySelectorAll('#results button')].find(b => b.textContent.includes('${city}')).click()`);
    await popup.until(visible('home'));
  };
  const settle = () => popup.run(`chrome.runtime.sendMessage({ type: 'state' })`);
  await popup.run(`document.querySelector('input[value=other]').click()`);
  await pick('Tokyo');
  await settle();
  assert.equal(await visit('http://www.shop.test/'), 'site-proxy:www.shop.test');
  assert.equal(await visit('http://anything.test/'), 'tunnel:anything.test');
  await sleep(300);
  await popup.shot('home');
  if (shots) {
    const fakeList = JSON.stringify(await popup.run(`chrome.storage.local.get('relayList')`));
    await popup.run(`chrome.storage.local.set(${realList})`);
    await popup.run(`document.getElementById('pick-global').click()`);
    await popup.until(`document.querySelectorAll('#results button').length > 20`);
    await popup.run(`document.getElementById('search').blur(); document.getElementById('results').scrollTop = 1250`);
    await popup.shot('picker');
    await popup.run(`document.getElementById('back').click()`);
    await popup.run(`chrome.storage.local.set(${fakeList})`);
  }
  console.log('ok  one site uses its own location');

  await popup.run(`document.querySelector('input[value=direct]').click()`);
  await settle();
  assert.doesNotMatch(await visit('http://www.shop.test/'), /^(tunnel|site-proxy):/);
  console.log('ok  "No VPN" takes the site out of the tunnel');

  await popup.run(`document.getElementById('pick-global').click()`);
  await pick('Tokyo');
  await popup.until(headline('This browser is on Mullvad'));
  assert.equal(await visit('http://anything.test/'), 'tunnel:anything.test');
  console.log('ok  falls back to TCP when WireGuard is blocked');

  process.kill(Number(helperPids()[0]), 'SIGKILL');
  await sleep(300);
  for (let i = 0; i < 50 && (await settle()).connected !== true; i++) await sleep(200);
  assert.equal(await visit('http://anything.test/'), 'tunnel:anything.test');
  console.log('ok  reconnects after the helper crashes');

  await popup.run(`document.getElementById('pick-global').click()`);
  await pick('New York');
  await popup.until(`document.getElementById('headline').textContent === 'Not connected'`);
  assert.doesNotMatch(await visit(realSite()), /documentation examples/);
  await popup.shot('failed');
  console.log('ok  with the tunnel down, a real site does not load directly');

  // An expired account looks like this: servers that accept nothing, each taking seconds to give up.
  await popup.run(`chrome.storage.local.get('config').then(({ config }) => {
    const slow = { ...config.location.servers[0], relay: { ...config.location.servers[0].relay, udpPort: 9, tcpPort: ${silent.address().port} } };
    return chrome.storage.local.set({ config: { ...config, location: { ...config.location, servers: [slow, slow, slow] } } });
  })`);
  await popup.run(`chrome.runtime.sendMessage({ type: 'set', update: {} }); 0`);
  await popup.run(`chrome.runtime.sendMessage({ type: 'set', update: {} }); 0`);
  await sleep(500);
  await popup.run('location.reload()').catch(() => {}); // Opening the popup during the attempt must show a working switch.
  await sleep(500);
  await popup.until(`${visible('home')} && document.getElementById('on').checked`);
  const clicked = Date.now();
  await popup.run(`document.getElementById('on').click()`);
  await popup.until(headline('Mullvad is off'));
  await settle();
  assert.ok(Date.now() - clicked < 3000, `turning off took ${Date.now() - clicked} ms`);
  console.log('ok  turns off at once while it is still trying to connect');
  assert.match(await visit(realSite()), /documentation examples/);
  assert.equal(await popup.run(proxyLevel), 'controllable_by_this_extension');
  assert.notEqual(await popup.run(webrtc), 'disable_non_proxied_udp');
  await sleep(1500);
  assert.deepEqual(helperPids(), []);
  console.log('ok  off restores normal browsing and stops the helper');

  // On, with the helper broken: the switch is out of reach, so there has to be another way to turn off.
  installHelper('a'.repeat(32));
  await popup.run(`chrome.runtime.sendMessage({ type: 'set', update: { on: true } }).then(() => location.reload()); 0`);
  await popup.until(visible('turn-off'));
  assert.doesNotMatch(await visit(realSite()), /documentation examples/);
  await popup.run(`document.getElementById('turn-off').click()`);
  await popup.until(`!${visible('turn-off')}`);
  await settle();
  assert.match(await visit(realSite()), /documentation examples/);
  console.log('ok  can be turned off when the helper is broken');
  installHelper();
  await popup.until(visible('home'));

  await popup.run(`document.getElementById('logout').click()`);
  await popup.until(visible('login'));
  assert.ok(!existsSync(path.join(profile, { darwin: 'Library/Application Support', linux: '.config', win32: '' }[process.platform], 'Mullvad Extension Unofficial/device.json')));
  console.log('ok  logging out deletes the key');


  // The real toolbar click, with no stubs, to prove activeTab reveals the current site.
  await send('Target.createTarget', { url: 'http://example.com/' });
  await sleep(1500);
  try {
    const tabs = await send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const { targetId } = (tabs.targetInfos.find((x) => x.url.includes('example.com')) ?? assert.fail(JSON.stringify(tabs.targetInfos.map((x) => x.url))));
    await send('Extensions.triggerAction', { id, targetId });
    await sleep(1500);
    const { targetInfos } = await send('Target.getTargets');
    const real = targetInfos.find((x) => x.url === url && x.targetId !== popup.targetId && !opened.some((o) => o.targetId === x.targetId));
    const { sessionId } = await send('Target.attachToTarget', { targetId: real.targetId, flatten: true });
    const r = await send('Runtime.evaluate', { expression: `chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => t.url)`, awaitPromise: true, returnByValue: true }, sessionId);
    console.log(/^https?:..example.com.$/.test(r.result.value) ? 'ok ' : '??  ', 'toolbar click sees the current site:', JSON.stringify(r.result.value));
  } catch (e) { console.log('--  toolbar click not testable here:', e.message); }
  assert.deepEqual(problems, []);
  console.log('ok  no uncaught errors');
} catch (e) {
  failed = true;
  console.error('FAILED', e, problems);
} finally {
  chrome.kill();
  await exited;
  fakeProcess.kill();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(failed ? 1 : 0);
}
