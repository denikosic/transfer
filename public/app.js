import { previewType } from './file-types.js';

const byId = (id) => document.getElementById(id);
const queue = [];
let sending = false;
let loadedVersion = null;
let latestVersion = null;

function create(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit && value < 100 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function showMessage(text) {
  byId('message').textContent = text;
  byId('message').hidden = !text;
}

function updateSendButton() {
  const waiting = queue.filter((item) => item.state === 'waiting' || item.state === 'failed').length;
  byId('send').hidden = !waiting && !sending;
  byId('send').disabled = sending;
  byId('send').textContent = sending ? 'Sending…' : `Send ${waiting} ${waiting === 1 ? 'file' : 'files'}`;
}

function previewUrl(file) {
  const type = previewType(file.name);
  return type && URL.createObjectURL(file.slice(0, file.size, type));
}

function previewLink(name, url) {
  const link = create('a', 'name', name);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
  link.title = 'Open preview';
  return link;
}

function fileInfo(name, detail) {
  const info = create('div', 'info');
  info.append(name, ' ', detail);
  return info;
}

function setDetail(item, text, failed = false) {
  item.detail.textContent = text;
  item.detail.classList.toggle('failed', failed);
}

function removeFromQueue(item) {
  queue.splice(queue.indexOf(item), 1);
  item.row.remove();
  if (item.preview) URL.revokeObjectURL(item.preview);
  updateSendButton();
}

function addFiles(files) {
  for (const item of queue.filter(({ state }) => state === 'sent')) removeFromQueue(item);
  for (const file of files) {
    const item = {
      file,
      state: 'waiting',
      preview: previewUrl(file),
      row: create('li'),
      detail: create('span', 'detail', formatSize(file.size)),
      progress: create('progress'),
      remove: create('button', 'text-button', 'Remove'),
    };
    item.progress.max = 1;
    item.progress.value = 0;
    item.progress.hidden = true;
    item.progress.setAttribute('aria-label', `Sending ${file.name}`);
    item.remove.type = 'button';
    item.remove.setAttribute('aria-label', `Remove ${file.name}`);
    item.remove.addEventListener('click', () => removeFromQueue(item));
    const head = create('div', 'file-head');
    const name = item.preview ? previewLink(file.name, item.preview) : create('span', 'name', file.name);
    head.append(fileInfo(name, item.detail), item.remove);
    item.row.append(head, item.progress);
    queue.push(item);
    byId('queue').append(item.row);
  }
  updateSendButton();
}

function upload(item) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', `/api/files?name=${encodeURIComponent(item.file.name)}`);
    request.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable || !event.total) return;
      item.progress.value = event.loaded / event.total;
      setDetail(item, `${formatSize(event.loaded)} of ${formatSize(event.total)}`);
    });
    request.addEventListener('load', () => {
      if (request.status === 201) return resolve();
      let error = 'Sending failed.';
      try {
        error = JSON.parse(request.responseText).error || error;
      } catch {}
      reject(new Error(error));
    });
    request.addEventListener('error', () => reject(new Error('Connection lost. Try sending again.')));
    request.send(item.file);
  });
}

function reloadIfOutdated() {
  const unsent = queue.some(({ state }) => state !== 'sent');
  if (loadedVersion !== latestVersion && !sending && !unsent) location.reload();
}

async function sendAll() {
  if (sending) return;
  sending = true;
  for (const item of queue) if (item.state === 'failed') item.state = 'waiting';
  updateSendButton();
  let item;
  while ((item = queue.find(({ state }) => state === 'waiting'))) {
    item.state = 'sending';
    item.progress.value = 0;
    item.progress.hidden = false;
    item.remove.hidden = true;
    try {
      await upload(item);
      item.state = 'sent';
      setDetail(item, `Sent, ${formatSize(item.file.size)}`);
    } catch (error) {
      item.state = 'failed';
      item.remove.hidden = false;
      setDetail(item, error.message, true);
    }
    item.progress.hidden = true;
  }
  sending = false;
  updateSendButton();
  reloadIfOutdated();
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

function receivedRow(file) {
  const row = create('li');
  const time = new Date(file.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const actions = create('div', 'actions');
  const url = `/api/files/${file.id}`;

  const download = create('a', 'text-button', 'Download');
  download.href = url;
  download.download = file.name;
  download.setAttribute('aria-label', `Download ${file.name}`);
  actions.append(download);

  const remove = create('button', 'text-button', 'Delete');
  remove.type = 'button';
  remove.setAttribute('aria-label', `Delete ${file.name}`);
  remove.addEventListener('click', async () => {
    remove.disabled = true;
    try {
      await fetchJson(url, { method: 'DELETE' });
      await refresh();
    } catch {
      await refresh();
      showMessage('Could not delete the file. Try again.');
    }
  });
  actions.append(remove);

  const head = create('div', 'file-head received');
  const name = file.canOpen ? previewLink(file.name, `${url}?inline=1`) : create('span', 'name', file.name);
  head.append(fileInfo(name, create('span', 'detail', `${formatSize(file.size)}, ${time}`)), actions);
  row.append(head);
  return row;
}

let latestRefresh = 0;
let receivedFiles = [];

async function refresh() {
  latestRefresh += 1;
  const current = latestRefresh;
  try {
    const [me, files] = await Promise.all([fetchJson('/api/me'), fetchJson('/api/files')]);
    if (current !== latestRefresh) return;
    showMessage('');
    latestVersion = me.version;
    loadedVersion ??= me.version;
    reloadIfOutdated();
    byId('drag-hint').hidden = me.role !== 'laptop';
    byId('phone-offline').hidden = me.role !== 'laptop' || Boolean(me.phoneUrl);
    receivedFiles = files;
    byId('received').replaceChildren(...files.map(receivedRow));
    byId('empty').hidden = files.length > 0;
    byId('download-all').hidden = files.length < 2;
    byId('delete-all').hidden = files.length < 2;
  } catch {
    if (current === latestRefresh) showMessage('Could not load files. Check the connection and reload the page.');
  }
}

async function deleteAll() {
  const files = receivedFiles;
  if (!confirm(`Delete all ${files.length} received files?`)) return;
  byId('delete-all').disabled = true;
  const results = await Promise.allSettled(
    files.map(({ id }) => fetchJson(`/api/files/${id}`, { method: 'DELETE' })),
  );
  await refresh();
  byId('delete-all').disabled = false;
  if (results.some(({ status }) => status === 'rejected')) showMessage('Could not delete all files. Try again.');
}

byId('delete-all').addEventListener('click', deleteAll);
byId('file-input').addEventListener('change', (event) => {
  addFiles([...event.target.files]);
  event.target.value = '';
});
byId('send').addEventListener('click', sendAll);

for (const type of ['dragenter', 'dragover']) {
  document.addEventListener(type, (event) => {
    event.preventDefault();
    byId('picker').classList.add('dragging');
  });
}
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) byId('picker').classList.remove('dragging');
});
document.addEventListener('drop', (event) => {
  event.preventDefault();
  byId('picker').classList.remove('dragging');
  addFiles([...event.dataTransfer.files]);
});

window.addEventListener('beforeunload', (event) => {
  if (sending) event.preventDefault();
});

let events;

function connect() {
  events?.close();
  events = new EventSource('/api/events');
  events.addEventListener('open', () => {
    byId('connection').textContent = 'Connected';
    refresh();
  });
  events.addEventListener('message', refresh);
  events.addEventListener('error', () => {
    byId('connection').textContent = 'Reconnecting…';
  });
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) connect();
});
connect();
