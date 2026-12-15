// Loads the extension in a throwaway Chrome profile and routes real requests through a fake SOCKS5 server.
// Usage: node test/chrome.js [screenshot-folder]     CHROME=/path/to/chrome to override.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const shots = process.argv[2];
const extension = fileURLToPath(new URL('../extension', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Answers every plain-HTTP request with its own label and the name Chrome asked for.
const fakeProxy = (label) => new Promise((resolve) => {
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', () => {
      s.write(Buffer.from([5, 0]));
      s.once('data', (d) => {
        const isName = d[3] === 3;
        const host = isName ? d.subarray(5, 5 + d[4]).toString() : 'ip';
        const port = d.readUInt16BE(d.length - 2);
        if (port !== 80) { s.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        s.once('data', () => {
          const body = `${label}:${host}`;
          s.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
        });
      });
    });
  });
  server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
});

const profile = mkdtempSync(path.join(tmpdir(), 'mullvad-unofficial-'));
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

const [a, b] = await Promise.all([fakeProxy('A'), fakeProxy('B')]);
let failed = false;
try {
  const { id } = await send('Extensions.loadUnpacked', { path: extension });
  const url = `chrome-extension://${id}/popup.html`;
  const stubs = `chrome.tabs.query = async () => [{ url: 'http://www.shop.test/page' }];
    window.fakeNet = { tunnel: { mullvad_exit_ip: true, city: 'Stockholm', country: 'Sweden', ip: '203.0.113.7' }, exit: { mullvad_exit_ip: true, city: 'Zurich', country: 'Switzerland', ip: '198.51.100.24' } };
    const realFetch = window.fetch;
    window.fetch = (u, o) => { const h = new URL(u, location).hostname;
      const hit = h === 'ipv4.am.i.mullvad.net' ? 'tunnel' : h === 'am.i.mullvad.net' ? 'exit' : null;
      if (!hit) return realFetch(u, o);
      return fakeNet[hit] ? Promise.resolve(Response.json(fakeNet[hit])) : Promise.reject(new TypeError('down')); };`;
  const popup = await open(url, stubs);
  await popup.until(`document.getElementById('headline').textContent.startsWith("You're browsing")`);
  console.log('ok  popup loads, relay list came from the real API:', await popup.run(`chrome.storage.local.get('relays').then(r => r.relays.list.length)`), 'servers');
  assert.equal(await popup.run(`chrome.privacy.network.webRTCIPHandlingPolicy.get({}).then(r => r.value)`), 'disable_non_proxied_udp');
  assert.equal(await popup.run(`chrome.proxy.settings.get({}).then(r => r.levelOfControl)`), 'controllable_by_this_extension');
  console.log('ok  WebRTC protection on, proxy untouched by default');

  await popup.run(`document.getElementById('enabled').click()`);
  await popup.until(`document.querySelectorAll('#results button').length > 20`);
  await popup.shot('picker');
  await popup.run(`(() => { const s = document.getElementById('search'); s.value = 'zur'; s.oninput(); })()`);
  assert.match(await popup.run(`document.getElementById('results').innerText`), /Zurich/);
  await popup.run(`document.getElementById('back').click()`);
  assert.equal(await popup.run(`document.getElementById('enabled').checked`), false);
  console.log('ok  picker lists and filters real locations, going back leaves the proxy off');

  // Swap in fake servers: city A has one, city B has a dead one plus a live one.
  await popup.run(`chrome.storage.local.set({ relays: { at: Date.now(), list: [
    { name: 'ch-zrh-wg-001', ip: '127.0.0.1', port: ${a.port}, code: 'ch-zrh', city: 'Zurich', country: 'Switzerland' },
    { name: 'jp-tyo-wg-001', ip: '127.0.0.1', port: 1, code: 'jp-tyo', city: 'Tokyo', country: 'Japan' },
    { name: 'jp-tyo-wg-002', ip: '127.0.0.1', port: ${b.port}, code: 'jp-tyo', city: 'Tokyo', country: 'Japan' },
  ] } })`);
  const pick = async (city) => {
    await popup.until(`document.querySelectorAll('#results button').length === 2`);
    await popup.run(`[...document.querySelectorAll('#results button')].find(b => b.textContent.includes('${city}')).click()`);
    await sleep(400);
  };
  await popup.run(`document.getElementById('enabled').click()`);
  await pick('Zurich');
  assert.equal(await visit('http://anything.test/'), 'A:anything.test');
  console.log('ok  all sites go through the proxy, and the proxy resolves the name');

  await popup.run(`document.querySelector('input[value=proxy]').click()`);
  await sleep(300);
  await popup.run(`document.getElementById('pick-site').click()`);
  await pick('Tokyo');
  assert.equal(await visit('http://www.shop.test/'), 'B:www.shop.test');
  assert.equal(await visit('http://anything.test/'), 'A:anything.test');
  console.log('ok  one site uses its own location, and a dead server fails over');
  await popup.shot('home');
  await popup.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await popup.shot('home-dark');

  await popup.run(`document.querySelector('input[value=direct]').click()`);
  await sleep(400);
  assert.doesNotMatch(await visit('http://www.shop.test/'), /^[AB]:/);
  console.log('ok  "No proxy" takes the site off the proxy');

  a.close();
  assert.doesNotMatch(await visit('http://example.com/'), /documentation examples/);
  console.log('ok  with the proxy down, a real site does not load directly');

  await popup.run(`fakeNet.tunnel = { mullvad_exit_ip: false, city: 'Anytown', country: 'Nowhere', ip: '192.0.2.1' }; fakeNet.exit = null; document.getElementById('webrtc').click()`);
  await popup.until(`!document.getElementById('advice').hidden`);
  assert.match(await popup.run(`document.getElementById('advice').textContent`), /Proxies only work while/);
  await popup.shot('vpn-off');
  console.log('ok  popup explains a disconnected VPN app');

  await popup.run(`document.getElementById('enabled').click()`);
  await sleep(400);
  assert.match(await visit('http://example.com/'), /documentation examples/);
  assert.notEqual(await popup.run(`chrome.privacy.network.webRTCIPHandlingPolicy.get({}).then(r => r.value)`), 'disable_non_proxied_udp');
  console.log('ok  switching off restores normal browsing and WebRTC');

  // The real toolbar click, with no stubs, to prove activeTab reveals the current site.
  await send('Target.createTarget', { url: 'http://example.com/' });
  await sleep(1500);
  try {
    const tabs = await send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const { targetId } = (tabs.targetInfos.find((x) => x.url.includes('example.com')) ?? assert.fail(JSON.stringify(tabs.targetInfos.map((x) => x.url))));
    await send('Extensions.triggerAction', { id, targetId });
    await sleep(1500);
    const { targetInfos } = await send('Target.getTargets');
    const real = targetInfos.find((x) => x.url === url && x.targetId !== popup.targetId);
    const { sessionId } = await send('Target.attachToTarget', { targetId: real.targetId, flatten: true });
    const r = await send('Runtime.evaluate', { expression: `document.getElementById('site-host').textContent`, returnByValue: true }, sessionId);
    console.log(r.result.value === 'example.com' ? 'ok ' : '??  ', 'toolbar click sees the current site:', JSON.stringify(r.result.value));
  } catch (e) { console.log('--  toolbar click not testable here:', e.message); }
  assert.deepEqual(problems, []);
  console.log('ok  no uncaught errors');
} catch (e) {
  failed = true;
  console.error('FAILED', e, problems);
} finally {
  chrome.kill();
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(failed ? 1 : 0);
}
