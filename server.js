import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import yazl from 'yazl';
import { extensionOf, previewType } from './public/file-types.js';
import { LowSpaceError, openStore } from './store.js';
import { createTailscale } from './tailscale.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/file-types.js': ['file-types.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/fonts/montserrat-latin.woff2': ['fonts/montserrat-latin.woff2', 'font/woff2'],
  '/fonts/montserrat-latin-ext.woff2': ['fonts/montserrat-latin-ext.woff2', 'font/woff2'],
};

const PHONE_DOCUMENT_TYPES = {
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': [
    "default-src 'self'",
    "img-src 'self' blob:",
    "media-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

async function pageVersion() {
  const hash = createHash('sha256');
  for (const [name] of Object.values(PAGES)) hash.update(await fs.promises.readFile(path.join(ROOT, 'public', name)));
  return hash.digest('hex').slice(0, 16);
}

function inlineType(name, role) {
  const type = previewType(name);
  if (type || role !== 'phone') return type;
  const extension = extensionOf(name);
  return Object.hasOwn(PHONE_DOCUMENT_TYPES, extension) ? PHONE_DOCUMENT_TYPES[extension] : undefined;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function disposition(kind, name) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*!]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[1] && match[2] && Number(match[2]) < Number(match[1])) return null;
  return start < size ? { start, end } : 'invalid';
}

async function sendFile(req, res, file, filePath, role, inline) {
  const type = inline ? inlineType(file.name, role) : undefined;
  if (type?.startsWith('application/')) res.removeHeader('Content-Security-Policy');
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': type || 'application/octet-stream',
    'Content-Disposition': disposition(type ? 'inline' : 'attachment', file.name),
  };
  const range = parseRange(req.headers.range, file.size);
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${file.size}` });
    res.end();
    return;
  }
  const handle = await fs.promises.open(filePath);
  if (range) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.size}`;
    headers['Content-Length'] = range.end - range.start + 1;
  } else {
    headers['Content-Length'] = file.size;
  }
  res.writeHead(range ? 206 : 200, headers);
  await pipeline(handle.createReadStream(range ?? {}), res);
}

function uniqueNames(files) {
  const used = new Set();
  return files.map(({ name }) => {
    const { name: base, ext } = path.parse(name);
    let candidate = name;
    for (let index = 2; used.has(candidate.toLowerCase()); index += 1) {
      candidate = `${base} (${index})${ext}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

async function sendZip(res, files, store) {
  const zip = new yazl.ZipFile();
  const names = uniqueNames(files);
  let current = null;
  zip.on('error', (error) => zip.outputStream.destroy(error));
  files.forEach((file, index) => {
    const options = { compress: false, size: file.size, mtime: new Date(file.createdAt) };
    zip.addReadStreamLazy(names[index], options, (callback) => {
      current = fs.createReadStream(store.filePath(file.id));
      current.on('error', (error) => zip.emit('error', error));
      callback(null, current);
    });
  });
  const size = await new Promise((resolve) => zip.end(resolve));
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': disposition('attachment', 'transfer.zip'),
    'Content-Length': size,
  });
  try {
    await pipeline(zip.outputStream, res);
  } finally {
    current?.destroy();
  }
}

export async function startServer({
  dataDir,
  port = 8080,
  tailscale = createTailscale(),
  minFreeBytes = 5 * 1024 ** 3,
  maxAgeMs = 24 * 60 * 60 * 1000,
  refreshMs = 10_000,
  cleanupMs = 60 * 60 * 1000,
}) {
  const subscribers = { laptop: new Set(), phone: new Set() };
  let store;
  let phoneServer = null;
  let phoneAccess = null;
  let refreshing = null;

  function notify(role) {
    for (const res of subscribers[role]) res.write('data: changed\n\n');
  }

  function subscribe(role, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': connected\n\n');
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
    subscribers[role].add(res);
    res.on('close', () => {
      clearInterval(heartbeat);
      subscribers[role].delete(res);
    });
  }

  async function upload(req, res, role, url) {
    const size = Number(req.headers['content-length'] ?? NaN);
    if (!Number.isSafeInteger(size)) return sendJson(res, 411, { error: 'File size is required.' });
    const to = role === 'laptop' ? 'phone' : 'laptop';
    try {
      const file = await store.add({ to, name: url.searchParams.get('name') ?? '', size, stream: req });
      sendJson(res, 201, { id: file.id });
      notify(to);
    } catch (error) {
      if (req.destroyed && !req.complete) return;
      if (!(error instanceof LowSpaceError)) throw error;
      sendJson(res, 507, { error: 'Not enough free space on the laptop.' });
    }
  }

  async function route(req, res, role) {
    const url = new URL(req.url, 'http://transfer.invalid');
    const { method } = req;
    const { pathname } = url;

    if (method === 'GET' && Object.hasOwn(PAGES, pathname)) {
      const [name, type] = PAGES[pathname];
      const body = await fs.promises.readFile(path.join(ROOT, 'public', name));
      res.writeHead(200, { 'Content-Type': type });
      return res.end(body);
    }
    if (method === 'GET' && pathname === '/api/me') {
      const phoneUrl = phoneAccess && `http://${phoneAccess.address}:${port}`;
      const version = await pageVersion();
      return sendJson(res, 200, role === 'laptop' ? { role, version, phoneUrl } : { role, version });
    }
    if (method === 'GET' && pathname === '/api/events') return subscribe(role, res);
    if (method === 'POST' && pathname === '/api/files') return upload(req, res, role, url);
    if (method === 'GET' && pathname === '/api/files') {
      const files = store.list(role).map(({ id, name, size, createdAt }) => ({
        id,
        name,
        size,
        createdAt,
        canOpen: Boolean(inlineType(name, role)),
      }));
      return sendJson(res, 200, files.reverse());
    }
    if (method === 'GET' && pathname === '/api/files.zip') {
      const files = store.list(role);
      if (files.length) return sendZip(res, files, store);
    }
    const id = /^\/api\/files\/([\w-]+)$/.exec(pathname)?.[1];
    const file = id && store.find(role, id);
    if (file && method === 'GET') {
      return sendFile(req, res, file, store.filePath(id), role, url.searchParams.get('inline') === '1');
    }
    if (file && method === 'DELETE') {
      store.remove(role, id);
      sendJson(res, 200, {});
      return notify(role);
    }
    return sendJson(res, 404, { error: 'Not found.' });
  }

  async function handle(req, res, role, hosts) {
    try {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
      const host = (req.headers.host ?? '').toLowerCase();
      const trustedHost = hosts.some((name) => host === `${name}:${port}`);
      const trustedOrigin = req.method === 'GET' || req.headers.origin === `http://${host}`;
      if (!trustedHost || !trustedOrigin) return sendJson(res, 403, { error: 'Access denied.' });
      if (role === 'phone' && !(await tailscale.isOwnDevice(req.socket.remoteAddress))) {
        return sendJson(res, 403, { error: 'Access denied.' });
      }
      await route(req, res, role);
    } catch (error) {
      if (res.destroyed || error.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
      console.error(error);
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: 'Something went wrong.' });
    }
  }

  async function listen(address, role, hosts) {
    const server = http.createServer((req, res) => handle(req, res, role, hosts));
    server.requestTimeout = 0;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, address, resolve);
    });
    return server;
  }

  function closeServer(server) {
    return new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }

  async function updatePhoneServer() {
    const next = await tailscale.refresh();
    if (next?.hosts.join() === phoneAccess?.hosts.join()) return;
    if (phoneServer) await closeServer(phoneServer);
    phoneServer = null;
    phoneAccess = null;
    if (next) {
      try {
        phoneServer = await listen(next.address, 'phone', next.hosts);
        phoneAccess = next;
        console.log(`Phone:  http://${next.address}:${port}`);
      } catch (error) {
        console.error(`Could not listen on the Tailscale address: ${error.message}`);
      }
    }
    notify('laptop');
  }

  function refresh() {
    refreshing ??= updatePhoneServer().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  const laptopServer = await listen('127.0.0.1', 'laptop', ['localhost', '127.0.0.1']);
  store = openStore({ dataDir, minFreeBytes, maxAgeMs });
  await refresh();

  const refreshTimer = setInterval(() => refresh().catch(console.error), refreshMs);
  const cleanupTimer = setInterval(() => {
    try {
      for (const role of new Set(store.removeExpired().map((file) => file.to))) notify(role);
    } catch (error) {
      console.error(error);
    }
  }, cleanupMs);

  return {
    refresh,
    phoneReady: () => Boolean(phoneServer),
    async close() {
      clearInterval(refreshTimer);
      clearInterval(cleanupTimer);
      await refreshing;
      await Promise.all([laptopServer, phoneServer].filter(Boolean).map(closeServer));
    },
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8080);
  try {
    const server = await startServer({ dataDir: path.join(ROOT, 'data'), port });
    console.log(`Laptop: http://localhost:${port}`);
    if (!server.phoneReady()) console.log('Phone:  waiting for Tailscale to connect');
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : error);
    process.exit(1);
  }
}
