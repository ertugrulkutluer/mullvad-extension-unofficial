// Checks an installed helper the way a browser would: find its manifest, start it, ask for its status.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const name = 'com.github.ertugrulkutluer.mullvad_unofficial';
const file = {
  darwin: () => path.join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts', `${name}.json`),
  linux: () => path.join(homedir(), '.config/google-chrome/NativeMessagingHosts', `${name}.json`),
  win32: () => execFileSync('reg', ['query', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}`, '/ve']).toString().match(/REG_SZ\s+(.+?)\r?\n/)[1],
}[process.platform]();
const manifest = JSON.parse(readFileSync(file));
for (const id of ['ecfpdcfpmifbmamondbcelmehhcklmng', 'pniicljmliicejbhenooedeincpfkbgl']) assert.ok(manifest.allowed_origins.includes(`chrome-extension://${id}/`), id);
const host = spawn(manifest.path, [manifest.allowed_origins[0]], { stdio: ['pipe', 'pipe', 'inherit'] });
const message = Buffer.from(JSON.stringify({ id: 1, cmd: 'status' }));
const size = Buffer.alloc(4);
size.writeUInt32LE(message.length);
host.stdin.write(Buffer.concat([size, message]));
const answer = await new Promise((r) => host.stdout.once('data', r));
assert.deepEqual(JSON.parse(answer.subarray(4)), { id: 1, result: { loggedIn: false } });
host.stdin.end();
assert.equal(await new Promise((r) => host.once('exit', r)), 0);
console.log('ok  installed helper answers and exits with the browser:', manifest.path);
