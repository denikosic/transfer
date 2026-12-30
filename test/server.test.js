import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.js';
import { createTailscale } from '../tailscale.js';

const LAPTOP = '127.0.0.1';
const TAILNET = '127.0.0.2';
const PHONE = '127.0.0.3';
const STRANGER = '127.0.0.4';
const TAGGED = '127.0.0.5';
const UNKNOWN = '127.0.0.6';

const owner = { ID: 1, LoginName: 'owner@example.com' };
const peers = {
  [TAILNET]: { Node: {}, UserProfile: owner },
  [PHONE]: { Node: {}, UserProfile: owner },
  [STRANGER]: { Node: {}, UserProfile: { ID: 2, LoginName: 'other@example.com' } },
  [TAGGED]: { Node: { Tags: ['tag:server'] }, UserProfile: owner },
};

async function fakeQuery([command, , address]) {
  if (command === 'status') {
    return { BackendState: 'Running', Self: { TailscaleIPs: [TAILNET], DNSName: 'laptop.example.ts.net.' } };
  }
  if (!peers[address]) throw new Error('peer not found');
  return peers[address];
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, LAPTOP, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function setup(t, options = {}) {
  const directory = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-test-'));
  const port = await freePort();
  const query = options.query ?? fakeQuery;
  const server = await startServer({
    minFreeBytes: 0,
    ...options,
    dataDir: directory,
    port,
    tailscale: createTailscale(query),
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function request(from, method, url, { headers = {}, body } = {}) {
    const host = from === LAPTOP ? LAPTOP : TAILNET;
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host,
          port,
          localAddress: from,
          method,
          path: url,
          agent: false,
          headers: {
            ...(method === 'GET' ? {} : { Origin: `http://${host}:${port}`, 'Content-Length': body?.length ?? 0 }),
            ...headers,
          },
        },
        async (res) => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            const data = Buffer.concat(chunks);
            resolve({ status: res.statusCode, headers: res.headers, data, json: () => JSON.parse(data) });
          } catch (error) {
            reject(error);
          }
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  const send = (from, name, body) =>
    request(from, 'POST', `/api/files?name=${encodeURIComponent(name)}`, { body });

  return { directory, port, server, request, send };
}

const hash = (data) => createHash('sha256').update(data).digest('hex');

async function waitFor(check) {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'condition was not met in time');
    await delay(20);
  }
}

test('only the laptop and devices of the same Tailscale user get access', async (t) => {
  const { request } = await setup(t);
  const me = (await request(PHONE, 'GET', '/api/me')).json();
  assert.equal(me.role, 'phone');
  assert.match(me.version, /^[0-9a-f]{16}$/);
  assert.equal('phoneUrl' in me, false);
  assert.equal((await request(LAPTOP, 'GET', '/api/me')).json().role, 'laptop');
  for (const address of [STRANGER, TAGGED, UNKNOWN]) {
    for (const url of ['/', '/api/me', '/api/files', '/api/files.zip', '/api/events']) {
      assert.equal((await request(address, 'GET', url)).status, 403, `${address} ${url}`);
    }
    assert.equal((await request(address, 'POST', '/api/files?name=a', { body: Buffer.from('a') })).status, 403);
  }
});

test('untrusted hosts and origins are rejected', async (t) => {
  const { request, port } = await setup(t);
  assert.equal((await request(LAPTOP, 'GET', '/api/me', { headers: { Host: `evil.example:${port}` } })).status, 403);
  assert.equal((await request(PHONE, 'GET', '/api/me', { headers: { Host: `localhost:${port}` } })).status, 403);
  assert.equal((await request(PHONE, 'GET', '/', { headers: { Host: `laptop:${port}` } })).status, 200);
  for (const origin of ['http://evil.example', 'null', '']) {
    const response = await request(LAPTOP, 'POST', '/api/files?name=a', { headers: { Origin: origin } });
    assert.equal(response.status, 403);
  }
});

test('files arrive unchanged in both directions and stay with the recipient', async (t) => {
  const { request, send } = await setup(t);
  const content = randomBytes(3_000_000);
  for (const [from, to] of [[LAPTOP, PHONE], [PHONE, LAPTOP]]) {
    const { id } = (await send(from, 'photo.jpg', content)).json();
    assert.equal((await request(from, 'GET', `/api/files/${id}`)).status, 404);
    assert.equal((await request(from, 'DELETE', `/api/files/${id}`)).status, 404);
    const received = await request(to, 'GET', `/api/files/${id}`);
    assert.equal(hash(received.data), hash(content));
    assert.equal((await request(to, 'DELETE', `/api/files/${id}`)).status, 200);
    assert.deepEqual((await request(to, 'GET', '/api/files')).json(), []);
  }
});

test('an interrupted upload leaves nothing behind', async (t) => {
  const { directory, port, request } = await setup(t);
  const files = path.join(directory, 'files');
  const req = http.request({
    host: LAPTOP,
    port,
    method: 'POST',
    path: '/api/files?name=a.bin',
    headers: { Origin: `http://${LAPTOP}:${port}`, 'Content-Length': 1_000_000 },
  });
  req.on('error', () => {});
  req.write(randomBytes(100_000));
  await waitFor(() => fs.readdirSync(files).length === 1);
  req.destroy();
  await waitFor(() => fs.readdirSync(files).length === 0);
  assert.deepEqual((await request(PHONE, 'GET', '/api/files')).json(), []);
});

test('ranges are supported', async (t) => {
  const { request, send } = await setup(t);
  const { id } = (await send(LAPTOP, 'clip.mp4', Buffer.from('0123456789'))).json();
  const cases = [
    ['bytes=2-4', 206, '234', 'bytes 2-4/10'],
    ['bytes=7-', 206, '789', 'bytes 7-9/10'],
    ['bytes=-2', 206, '89', 'bytes 8-9/10'],
    ['bytes=0-99', 206, '0123456789', 'bytes 0-9/10'],
    ['bytes=10-', 416, '', 'bytes */10'],
    ['bytes=5-2', 200, '0123456789', undefined],
  ];
  for (const [range, status, body, contentRange] of cases) {
    const response = await request(PHONE, 'GET', `/api/files/${id}?inline=1`, { headers: { Range: range } });
    assert.equal(response.status, status, range);
    assert.equal(response.data.toString(), body, range);
    assert.equal(response.headers['content-range'], contentRange, range);
  }
});

test('only safe types open inline, with Office documents limited to the phone', async (t) => {
  const { request, send } = await setup(t);
  const cases = [
    ['a.PNG', true, true],
    ['a.mov', true, true],
    ['a.pdf', true, true],
    ['a.DOCX', true, false],
    ['a.xlsx', true, false],
    ['a.pptx', true, false],
    ['a.txt', true, true],
    ['a.html', true, true],
    ['a.svg', true, true],
    ['a.zip', false, false],
    ['a.constructor', false, false],
    ['a', false, false],
  ];
  for (const [name, onPhone, onLaptop] of cases) {
    for (const [from, to, inline] of [[LAPTOP, PHONE, onPhone], [PHONE, LAPTOP, onLaptop]]) {
      const { id } = (await send(from, name, Buffer.from('x'))).json();
      const listed = (await request(to, 'GET', '/api/files')).json().find((file) => file.id === id);
      const { headers } = await request(to, 'GET', `/api/files/${id}?inline=1`);
      assert.equal(listed.canOpen, inline, `${name} ${to}`);
      assert.equal(headers['content-disposition'].startsWith('inline;'), inline, `${name} ${to}`);
      assert.equal(headers['content-type'] === 'application/octet-stream', !inline, `${name} ${to}`);
      assert.equal(headers['x-content-type-options'], 'nosniff');
      if (/html|svg|txt/.test(name)) assert.equal(headers['content-type'], 'text/plain; charset=utf-8');
    }
  }
});

test('names are preserved but made safe', async (t) => {
  const { request, send } = await setup(t);
  const cases = [
    ['Čaša šljivovice 📷.jpg', 'Čaša šljivovice 📷.jpg'],
    ['../../etc/passwd', '.._.._etc_passwd'],
    ['..', 'file'],
    ['a\r\nX-Bad: 1.txt', 'aX-Bad_ 1.txt'],
    ['', 'file'],
  ];
  for (const [name, expected] of cases) {
    const { id } = (await send(LAPTOP, name, Buffer.from('x'))).json();
    const { headers } = await request(PHONE, 'GET', `/api/files/${id}`);
    const encoded = /filename\*=UTF-8''(.+)$/.exec(headers['content-disposition'])[1];
    assert.equal(decodeURIComponent(encoded), expected);
  }
  const { id } = (await send(LAPTOP, `${'📷'.repeat(300)}.jpg`, Buffer.from('x'))).json();
  assert.equal((await request(PHONE, 'GET', `/api/files/${id}`)).status, 200);
});

test('download all returns a valid ZIP with unique names', async (t) => {
  const { directory, request, send } = await setup(t);
  assert.equal((await request(PHONE, 'GET', '/api/files.zip')).status, 404);
  const contents = [randomBytes(200_000), randomBytes(10), Buffer.alloc(0)];
  for (const content of contents) await send(LAPTOP, 'šuma.jpg', content);
  const response = await request(PHONE, 'GET', '/api/files.zip');
  assert.equal(Number(response.headers['content-length']), response.data.length);
  const archive = path.join(directory, 'all.zip');
  fs.writeFileSync(archive, response.data);
  const script =
    'import hashlib,json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n:hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist()}))';
  const entries = JSON.parse(execFileSync('python3', ['-I', '-c', script, archive]));
  assert.deepEqual(entries, {
    'šuma.jpg': hash(contents[0]),
    'šuma (2).jpg': hash(contents[1]),
    'šuma (3).jpg': hash(contents[2]),
  });
});

test('files survive a restart and expire', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-test-'));
  const first = await setup(t, { dataDir });
  await first.send(LAPTOP, 'a.txt', Buffer.from('a'));
  await first.server.close();
  const second = await setup(t, { dataDir });
  assert.equal((await second.request(PHONE, 'GET', '/api/files')).json().length, 1);
  await second.server.close();
  await delay(5);
  const third = await setup(t, { dataDir, maxAgeMs: 1, cleanupMs: 20 });
  assert.deepEqual((await third.request(PHONE, 'GET', '/api/files')).json(), []);
  await third.send(LAPTOP, 'b.txt', Buffer.from('b'));
  await waitFor(() => fs.readdirSync(path.join(dataDir, 'files')).length === 0);
});

test('uploads are refused when the disk is nearly full', async (t) => {
  const { directory, send } = await setup(t, { minFreeBytes: Number.MAX_SAFE_INTEGER });
  assert.equal((await send(LAPTOP, 'a.bin', randomBytes(2_000_000))).status, 507);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'files')), []);
});

test('the recipient is notified about new files', async (t) => {
  const { port, send } = await setup(t);
  const events = await new Promise((resolve, reject) => {
    http
      .get({ host: TAILNET, port, localAddress: PHONE, path: '/api/events', agent: false }, resolve)
      .on('error', reject);
  });
  let received = '';
  events.on('error', () => {});
  events.on('data', (chunk) => {
    received += chunk;
  });
  await waitFor(() => received.includes('connected'));
  await send(LAPTOP, 'a.txt', Buffer.from('a'));
  await waitFor(() => received.includes('data: changed'));
  events.destroy();
});

test('the phone address follows the Tailscale state', async (t) => {
  let state = 'Stopped';
  const query = async (args) => {
    if (state === 'Broken') throw new Error('timed out');
    const result = await fakeQuery(args);
    return args[0] === 'status' ? { ...result, BackendState: state } : result;
  };
  const { port, server, request } = await setup(t, { query });
  assert.equal((await request(LAPTOP, 'GET', '/api/me')).json().phoneUrl, null);
  await assert.rejects(request(PHONE, 'GET', '/api/me'), { code: 'ECONNREFUSED' });
  state = 'Running';
  await server.refresh();
  assert.equal((await request(LAPTOP, 'GET', '/api/me')).json().phoneUrl, `http://${TAILNET}:${port}`);
  state = 'Broken';
  await server.refresh();
  assert.equal((await request(PHONE, 'GET', '/api/me')).status, 403);
  state = 'Stopped';
  await server.refresh();
  await assert.rejects(request(PHONE, 'GET', '/api/me'), { code: 'ECONNREFUSED' });
});
