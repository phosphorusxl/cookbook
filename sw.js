// The web version's stand-in for serve.py. It runs inside the browser and
// answers the same requests, so app.js can't tell the difference: the backup
// file, photos and earlier versions are kept in the folder chosen in setup.js.
// It also holds a copy of the app itself, which is what makes it work offline.
//
// Keep the rules here in step with serve.py; the reasons for them are there.
importScripts('folder.js');

const BUILD = '0321ee8605db';
const FILES = 'index.html app.js style.css page-turn.mp3 cookbook.ico add-bookmark.html recipe-grabber.js folder.js setup.js manifest.webmanifest icon-192.png icon-512.png icon-maskable.png'.split(' ');
const CACHE = 'cookbook-app-' + BUILD;
const BASE = new URL('./', self.location).pathname;

const IMAGE_NAME = /^images\/[0-9a-f]{16}\.jpg$/;
const PHOTO_REF = /images\/[0-9a-f]{16}\.jpg/g;
const HISTORY_NAME = /^cookbook-(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})\.json$/;
const KEEP_VERSIONS = 30;
const REMOVED_PHOTOS = 'removed-photos.json';

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(cache =>
    cache.addAll(FILES.map(name => new Request(name, { cache: 'reload' })))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('cookbook-app-') && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

// A page loaded with a hard refresh isn't handled by this until it asks to be.
self.addEventListener('message', (e) => {
  if (e.data === 'claim') e.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  const path = decodeURIComponent(url.pathname.slice(BASE.length));
  const answer = ROUTES[e.request.method + ' ' + path]
    || (e.request.method === 'GET' && /^(images|backups)\//.test(path) && (dir => sendFile(dir, path)));
  if (answer) e.respondWith(fromFolder(e.request, answer));
  else if (e.request.method === 'GET') e.respondWith(fromApp(e.request, path));
});

async function fromApp(request, path) {
  const cache = await caches.open(CACHE);
  return await cache.match(new URL(path || 'index.html', self.registration.scope)) || fetch(request);
}

async function fromFolder(request, answer) {
  try {
    const kept = await keptFolder();
    if (!kept) return json(503, { error: 'no folder chosen' });
    return await answer(await openFolder(kept), request);
  } catch (err) {
    console.error('Cookbook folder problem', err);
    // A save that can't reach the folder has to be seen, not just logged.
    if (request.method === 'POST') {
      for (const page of await self.clients.matchAll()) page.postMessage('folder-trouble');
    }
    return json(500, { error: String(err) });
  }
}

const ROUTES = {
  'GET ping': async (dir) => json(200, { ok: true, savedAt: stampOf(await readBackup(dir)) }),
  'GET backup': async (dir) => json(200, { recipes: await readBackup(dir) }),
  'GET history': async (dir) => json(200, { versions: await listHistory(dir) }),
  'POST backup': async (dir, request) => saveBackup(dir, await request.json()),
  'POST image': async (dir, request) => saveImage(dir, await request.json()),
  'POST image/delete': async (dir, request) => deleteImage(dir, await request.json())
};

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// One change to the folder at a time, whichever window it came from.
const oneAtATime = (work) => navigator.locks.request('cookbook-folder', work);

// ---- Files ----

// null if there's no such file; any other problem is thrown.
async function fileIn(dir, name) {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (e) {
    if (e.name === 'NotFoundError') return null;
    throw e;
  }
}

async function folderIn(dir, name) {
  try {
    return await dir.getDirectoryHandle(name);
  } catch (e) {
    if (e.name === 'NotFoundError') return null;
    throw e;
  }
}

// The browser writes to a temporary file and swaps it in on close, so an
// interrupted save can't leave a half-written file.
async function writeFile(dir, name, contents) {
  const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await out.write(contents);
  await out.close();
}

async function removeFile(dir, name) {
  try {
    await dir.removeEntry(name);
  } catch (e) {
    if (e.name !== 'NotFoundError') throw e;
  }
}

async function sendFile(dir, path) {
  const [folder, name] = path.split('/');
  if (!IMAGE_NAME.test(path) && !HISTORY_NAME.test(name)) return json(404, { error: 'not found' });
  const within = await folderIn(dir, folder);
  const file = within && await fileIn(within, name);
  if (!file) return json(404, { error: 'not found' });
  return new Response(file, {
    headers: { 'Content-Type': folder === 'images' ? 'image/jpeg' : 'application/json', 'Cache-Control': 'no-store' }
  });
}

// ---- The backup file ----

// null if there isn't one yet. A file that can't be read is an error rather
// than an empty book, so it's never saved over.
async function readBackup(dir) {
  const file = await fileIn(dir, BACKUP_FILE);
  const text = file ? await file.text() : '';
  return text.trim() ? JSON.parse(text) : null;
}

const stampOf = (data) => (data && !Array.isArray(data) && data.savedAt) || null;
const recipesIn = (data) => (Array.isArray(data) ? data : data && data.recipes);

function saveBackup(dir, payload) {
  const entries = recipesIn(payload);
  if (!Array.isArray(entries)) return json(400, { error: 'expected a recipes list' });
  const { basedOn = null, keepCopy = false, ...book } = payload;
  return oneAtATime(async () => {
    const current = await readBackup(dir);
    const stamp = stampOf(current);
    if (stamp !== null && basedOn !== stamp) return json(409, { conflict: true, recipes: current });
    const kept = await putAside(dir, current, keepCopy);
    await writeFile(dir, BACKUP_FILE, JSON.stringify(book, null, 2));
    if (kept) await tidyHistory(dir).catch(err => console.error('Could not tidy earlier versions', err));
    return json(200, { saved: entries.length, savedAt: stampOf(book) });
  });
}

// ---- Earlier versions ----

const two = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

async function putAside(dir, current, force) {
  const entries = recipesIn(current);
  if (!Array.isArray(entries) || !entries.length) return false;
  try {
    const file = await fileIn(dir, BACKUP_FILE);
    const saved = new Date(file.lastModified);
    if (!force && dayOf(saved) === dayOf(new Date())) return false;
    const history = await dir.getDirectoryHandle('backups', { create: true });
    const name = `cookbook-${dayOf(saved)}-${two(saved.getHours())}${two(saved.getMinutes())}${two(saved.getSeconds())}.json`;
    if (await fileIn(history, name)) return false;
    await writeFile(history, name, await file.text());
    return true;
  } catch (err) {
    console.error('Could not keep an earlier version', err);
    return false;
  }
}

async function historyNames(history) {
  const names = [];
  for await (const name of history.keys()) if (HISTORY_NAME.test(name)) names.push(name);
  return names.sort();
}

async function listHistory(dir) {
  const history = await folderIn(dir, 'backups');
  if (!history) return [];
  const versions = [];
  for (const name of (await historyNames(history)).reverse()) {
    let data;
    try { data = JSON.parse(await (await fileIn(history, name)).text()); } catch (e) { continue; }
    const entries = recipesIn(data);
    if (!Array.isArray(entries)) continue;
    const [, day, h, m, s] = name.match(HISTORY_NAME);
    versions.push({
      name, saved: `${day}T${h}:${m}:${s}`, recipes: entries.length,
      photos: Array.isArray(data.album) ? data.album.length : 0
    });
  }
  return versions;
}

async function removedPhotos(history) {
  try {
    const listed = JSON.parse(await (await fileIn(history, REMOVED_PHOTOS)).text());
    return listed.filter(p => typeof p === 'string' && IMAGE_NAME.test(p));
  } catch (e) {
    return [];
  }
}

// Drop versions past the limit, then photos nothing points to any more.
async function tidyHistory(dir) {
  const history = await dir.getDirectoryHandle('backups', { create: true });
  for (const old of (await historyNames(history)).slice(0, -KEEP_VERSIONS)) await removeFile(history, old);

  const waiting = await removedPhotos(history);
  if (!waiting.length) return;
  const inUse = new Set();
  const note = async (file) => ((await file.text()).match(PHOTO_REF) || []).forEach(p => inUse.add(p));
  await note(await fileIn(dir, BACKUP_FILE));
  for (const name of await historyNames(history)) await note(await fileIn(history, name));

  const images = await folderIn(dir, 'images');
  for (const path of waiting) {
    if (!inUse.has(path) && images) await removeFile(images, path.slice('images/'.length));
  }
  await writeFile(history, REMOVED_PHOTOS, JSON.stringify(waiting.filter(p => inUse.has(p)), null, 2));
}

// ---- Photos ----

async function saveImage(dir, payload) {
  let raw;
  try {
    raw = Uint8Array.from(atob(payload.data), c => c.charCodeAt(0));
  } catch (e) {
    return json(400, { error: 'bad image data' });
  }
  if (raw[0] !== 0xff || raw[1] !== 0xd8 || raw[2] !== 0xff) return json(400, { error: 'expected a jpeg' });
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  await writeFile(await dir.getDirectoryHandle('images', { create: true }), id + '.jpg', raw);
  return json(200, { path: `images/${id}.jpg` });
}

function deleteImage(dir, payload) {
  const path = payload && payload.path;
  if (typeof path !== 'string' || !IMAGE_NAME.test(path)) return json(400, { error: 'not a recipe photo' });
  return oneAtATime(async () => {
    const history = await dir.getDirectoryHandle('backups', { create: true });
    const waiting = await removedPhotos(history);
    if (!waiting.includes(path)) await writeFile(history, REMOVED_PHOTOS, JSON.stringify([...waiting, path], null, 2));
    return json(200, { deleted: path });
  });
}
