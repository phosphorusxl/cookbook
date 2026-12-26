// Which folder the book is kept in. Shared by the page (setup.js), which asks
// for it, and the service worker (sw.js), which reads and writes it.
// Same database as app.js uses for its own file handle.
const BACKUP_FILE = 'cookbook-backup.json';
const FOLDER_KEY = 'bookFolder';

function folderStore(mode, use) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('cookbook-app-db', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('handles');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('handles', mode);
      const req = use(tx.objectStore('handles'));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

// { root, inside }: the folder that was picked, and whether the book is in a
// "Cookbook" folder within it. The picked folder itself is what's kept,
// because that's the one Chrome's permission is attached to.
const keptFolder = () => folderStore('readonly', store => store.get(FOLDER_KEY));
const keepFolder = (kept) => folderStore('readwrite', store => store.put(kept, FOLDER_KEY));

async function openFolder(kept) {
  return kept.inside ? kept.root.getDirectoryHandle('Cookbook') : kept.root;
}
