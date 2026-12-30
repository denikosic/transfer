import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export class LowSpaceError extends Error {}

function cleanName(name) {
  const cleaned = name
    .toWellFormed()
    .replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/[\\/:]/g, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  if (cleaned.length <= 200) return cleaned;
  const extension = path.extname(cleaned).slice(0, 20);
  return (cleaned.slice(0, 200 - extension.length) + extension).toWellFormed();
}

export function openStore({ dataDir, minFreeBytes, maxAgeMs }) {
  const filesDir = path.join(dataDir, 'files');
  const statePath = path.join(dataDir, 'state.json');
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);

  let files = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : [];
  let reservedBytes = 0;

  const filePath = (id) => path.join(filesDir, id);

  function save(next) {
    const temporary = `${statePath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(temporary, statePath);
    files = next;
  }

  function remove(shouldRemove) {
    const removed = files.filter(shouldRemove);
    if (!removed.length) return removed;
    save(files.filter((file) => !removed.includes(file)));
    for (const file of removed) fs.rmSync(filePath(file.id), { force: true });
    return removed;
  }

  function removeExpired() {
    const oldest = Date.now() - maxAgeMs;
    return remove((file) => file.createdAt < oldest);
  }

  const known = new Set(files.map((file) => file.id));
  for (const entry of fs.readdirSync(filesDir)) {
    if (!known.has(entry)) fs.rmSync(path.join(filesDir, entry), { force: true });
  }
  remove((file) => !fs.existsSync(filePath(file.id)));
  removeExpired();

  return {
    filePath,
    removeExpired,

    list: (recipient) => files.filter((file) => file.to === recipient),

    find: (recipient, id) => files.find((file) => file.to === recipient && file.id === id),

    remove: (recipient, id) => remove((file) => file.to === recipient && file.id === id).length > 0,

    async add({ to, name, size, stream }) {
      reservedBytes += size;
      const id = randomUUID();
      const partial = filePath(`${id}.part`);
      try {
        const disk = await fs.promises.statfs(filesDir);
        if (disk.bavail * disk.bsize - reservedBytes < minFreeBytes) throw new LowSpaceError();
        await pipeline(stream, fs.createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
        const written = (await fs.promises.stat(partial)).size;
        if (written !== size) throw new Error('Incomplete upload');
        await fs.promises.rename(partial, filePath(id));
        const file = { id, to, name: cleanName(name), size, createdAt: Date.now() };
        save([...files, file]);
        return file;
      } catch (error) {
        await fs.promises.rm(partial, { force: true });
        await fs.promises.rm(filePath(id), { force: true });
        throw error;
      } finally {
        reservedBytes -= size;
      }
    },
  };
}
