(() => {
  'use strict';

  const STORAGE_KEY = 'cookbook_recipes_v1';
  const CATEGORY_ORDER_KEY = 'cookbook_category_order_v1';
  const ALBUM_KEY = 'cookbook_album_v1';
  const MERGES_KEY = 'cookbook_shopping_merges_v1';
  const SECTIONS_KEY = 'cookbook_shopping_sections_v1';
  const STAPLES_KEY = 'cookbook_shopping_staples_v1';
  const COVER_KEY = 'cookbook_cover_v1';

  // A new book starts empty; the Contents page offers to add the first recipe.
  const SEED_RECIPES = [];

  let recipes = [];
  // The running order of chapters in the book. Categories not listed here
  // (newly created ones) fall in alphabetically after the ones that are, so
  // this only has to hold an arrangement once you've actually made one.
  let categoryOrder = [];
  // The photo album that closes the book: snapshots of things cooked and the
  // people they were eaten with, kept in date order.
  let album = [];
  // Ingredient names you've said are the same thing on a shopping list:
  // { 'chicken': { key: 'chicken breast or thigh', name: 'chicken breast or thigh' } }.
  // Kept with the book, since it's knowledge about your recipes rather than
  // the state of one week's list.
  let shoppingMerges = {};
  // Which part of the shop you've said an item is found in:
  // { 'coconut milk': 'cupboard' }. Only your own placings — anything not
  // here is guessed from its name each time (see guessSection).
  let shoppingSections = {};
  // Things you always have in: { 'olive oil': 'olive oil' } (item → the name
  // to show for it). On a shopping list they start under "Already have".
  let shoppingStaples = {};
  // What the front cover says. The tagline may be empty; the title may not.
  const DEFAULT_COVER = { title: 'My Cookbook', subtitle: 'A collection of recipes worth keeping' };
  let cover = Object.assign({}, DEFAULT_COVER);

  function cleanCover(raw) {
    const given = raw && typeof raw === 'object' ? raw : {};
    const title = typeof given.title === 'string' ? given.title.trim() : '';
    return {
      title: title || DEFAULT_COVER.title,
      subtitle: typeof given.subtitle === 'string' ? given.subtitle.trim() : DEFAULT_COVER.subtitle
    };
  }
  let currentCategory = null;
  let currentMaxMinutes = null;   // Contents' time filter: only recipes this quick, or null for any
  let currentRecipeId = null;
  let editingId = null;

  // ---- Auto-backup (writes a mirrored copy of the recipes to a real file) ----
  // Two ways this can work:
  //   1. Served by serve.py — the page POSTs to it and the script writes the
  //      file. No browser file permission exists to lapse, so this never has
  //      to be reconnected. Preferred whenever it's available.
  //      The installed web version looks the same from here: web-app/sw.js
  //      answers in serve.py's place.
  //   2. Opened straight off disk (file://) — falls back to the File System
  //      Access API, which Chrome refuses to remember across restarts for
  //      file:// pages, hence the periodic "Reconnect Backup".
  const IDB_NAME = 'cookbook-app-db';
  const IDB_STORE = 'handles';
  let backupHandle = null;
  let backupStatus = 'disconnected'; // 'unsupported' | 'disconnected' | 'connected' | 'needs-permission'
  let serverBackup = false;          // true when serve.py is handling the file
  let seededFresh = false;           // no saved recipes existed on this device

  // Stamps for keeping windows and the backup file in step (see syncWithFile).
  const STAMP_KEY = 'cookbook_saved_at';    // when the copy held here was saved
  const SYNCED_KEY = 'cookbook_synced_at';  // the file's stamp when last in step
  let localStamp = null;
  let syncedStamp = null;

  // What gets written to the backup file and to exports. Older backups were
  // a bare array of recipes; they're now an object so the chapter order
  // you've arranged survives a cleared browser too. Both are still read.
  function snapshot() {
    return { version: 3, savedAt: localStamp, recipes, categoryOrder, album, shoppingMerges, shoppingSections, shoppingStaples, cover };
  }

  function cleanSections(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    Object.keys(raw).forEach(key => { if (typeof raw[key] === 'string') out[key] = raw[key]; });
    return out;
  }

  function cleanMerges(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    Object.keys(raw).forEach(from => {
      const to = raw[from];
      if (to && typeof to.key === 'string' && typeof to.name === 'string' && to.key !== from) {
        out[from] = { key: to.key, name: to.name };
      }
    });
    return out;
  }

  function normalizeBackup(data) {
    if (Array.isArray(data)) return { recipes: data, categoryOrder: [], album: [], shoppingMerges: {}, shoppingSections: {}, shoppingStaples: {}, cover: cleanCover(null) };
    if (data && Array.isArray(data.recipes)) {
      return {
        recipes: data.recipes,
        categoryOrder: Array.isArray(data.categoryOrder) ? data.categoryOrder : [],
        album: Array.isArray(data.album) ? data.album : [],
        shoppingMerges: cleanMerges(data.shoppingMerges),
        shoppingSections: cleanSections(data.shoppingSections),
        shoppingStaples: cleanSections(data.shoppingStaples),   // same shape: name → text
        cover: cleanCover(data.cover)
      };
    }
    return null; // not a cookbook backup at all
  }

  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbSet(key, value) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbGet(key) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function renderBackupButton() {
    const btn = $('#btn-backup');
    const note = $('#backup-note');
    if (!btn) return;
    // Earlier versions are kept by the local server, so only offered with it.
    if ($('#btn-history')) $('#btn-history').hidden = !serverBackup;

    // Launched via the desktop icon, backups need no setup at all — so the
    // button has nothing to do and only the status line is shown.
    if (serverBackup) {
      btn.hidden = true;
      if (note) note.textContent = 'Auto-backup is on. cookbook-backup.json in the Cookbook folder updates itself every time you make a change, and a copy is kept from each of the last 30 days you used the book.'
        + (browserCopyStale ? " The book no longer fits in this browser's own storage, so it loads from that file each time it opens." : '');
      return;
    }

    btn.hidden = false;
    if (backupStatus === 'unsupported') {
      btn.textContent = '🔗 Auto-backup (needs Chrome/Edge)';
    } else if (backupStatus === 'connected') {
      btn.textContent = `✓ Auto-backup: on (${backupHandle && backupHandle.name})`;
    } else if (backupStatus === 'needs-permission') {
      btn.textContent = '⚠ Reconnect auto-backup';
    } else {
      btn.textContent = '🔗 Connect auto-backup';
    }
    if (note) {
      note.textContent = backupStatus === 'connected'
        ? 'Opened from the file directly, so the browser drops this permission when it restarts. Launch with the desktop icon to skip that.'
        : 'Tip: launching with the desktop icon backs up automatically, with nothing to connect.';
    }
  }

  // ---- Keeping this window and the backup file in step ----
  // Every save carries a stamp (when it was made). This window remembers two:
  // the stamp of the copy it holds (`localStamp`), and the file's stamp the
  // last time the two agreed (`syncedStamp`). Comparing those with the file's
  // current stamp says which side has moved on since — so a window that has
  // fallen behind (left open while changes were made elsewhere, or
  // reconnecting after the server restarted) takes the newer copy instead of
  // writing its old one over it. The server enforces the same rule: a save
  // based on anything but the file's current stamp is refused.

  function fileStampOf(raw) {
    return raw && !Array.isArray(raw) ? (Number(raw.savedAt) || null) : null;
  }

  function bumpStamp() {
    localStamp = Math.max(Date.now(), (localStamp || 0) + 1);
    if (browserCopyStale) return; // see storeBook
    try { localStorage.setItem(STAMP_KEY, String(localStamp)); } catch (e) { /* not fatal */ }
  }

  function markSynced(stamp) {
    syncedStamp = stamp;
    if (browserCopyStale) return; // see storeBook
    try { localStorage.setItem(SYNCED_KEY, String(stamp)); } catch (e) { /* not fatal */ }
  }

  // ---- This browser's copy of the book ----
  // The book is held in the browser's own storage as well as in the backup
  // file. That storage is small (about 5 MB) and a write that doesn't fit
  // throws. When that happens the copy here is left behind and its stamps are
  // removed, which marks it as out of date: next time the book opens it takes
  // the backup file's copy rather than trusting what's stored here. The save
  // itself carries on to the file regardless — a full browser must never be
  // the reason a change is lost.
  let browserCopyStale = false;
  let warnedStorageFull = false;

  function storeBook(quiet) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(recipes));
      localStorage.setItem(CATEGORY_ORDER_KEY, JSON.stringify(categoryOrder));
      localStorage.setItem(ALBUM_KEY, JSON.stringify(album));
      localStorage.setItem(MERGES_KEY, JSON.stringify(shoppingMerges));
      localStorage.setItem(SECTIONS_KEY, JSON.stringify(shoppingSections));
      localStorage.setItem(STAPLES_KEY, JSON.stringify(shoppingStaples));
      localStorage.setItem(COVER_KEY, JSON.stringify(cover));
      if (localStamp != null) localStorage.setItem(STAMP_KEY, String(localStamp));
      if (syncedStamp != null) localStorage.setItem(SYNCED_KEY, String(syncedStamp));
      if (browserCopyStale) { browserCopyStale = false; renderBackupButton(); }
      return true;
    } catch (e) {
      console.error('The book did not fit in this browser\'s storage', e);
      browserCopyStale = true;
      try { localStorage.removeItem(STAMP_KEY); localStorage.removeItem(SYNCED_KEY); } catch (e2) { /* nothing more to do */ }
      renderBackupButton();
      if (!quiet) warnStorageFull();
      return false;
    }
  }

  // ---- The app's own dialogs ----
  // Questions and warnings are asked in a panel drawn by the book, in its
  // own style, rather than the browser's grey boxes. A browser box stops
  // everything until it's answered; these can't, so each returns a promise
  // and the code that asks waits on it. They queue, so two can't overlap.
  //
  // `buttons` are { label, value, kind, focus }; the promise resolves to the
  // value of the one pressed. `dismiss` is what Esc or a click outside the
  // panel counts as — leave it out for a question that has to be answered.
  let dialogQueue = Promise.resolve();

  // `extra` is HTML put under the message, such as a box to fill in; a
  // button whose value is a function gives what that returns, read from the
  // dialog as it's pressed.
  function showDialog(message, buttons, dismiss, extra = '') {
    const run = () => new Promise((resolve) => {
      const box = document.querySelector('#dialog');
      const hadFocus = document.activeElement;
      box.querySelector('#dialog-message').innerHTML = String(message).split(/\n\n+/)
        .map(p => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('') + extra;
      box.querySelector('#dialog-buttons').innerHTML = buttons.map((b, i) =>
        `<button type="button" class="tb-btn${b.kind ? ' ' + b.kind : ''}" data-dialog="${i}">${escapeHtml(b.label)}</button>`).join('');
      const done = (value) => {
        box.hidden = true;
        document.removeEventListener('keydown', onKey, true);
        box.onclick = null;
        if (hadFocus && hadFocus.focus && document.contains(hadFocus)) hadFocus.focus();
        resolve(value);
      };
      // Heard before anything else, so the book underneath doesn't also
      // turn a page or close a form on the same key.
      const onKey = (e) => {
        e.stopPropagation();
        const all = [...box.querySelectorAll('[data-dialog]')];
        // In a box to fill in, the arrow keys are for the box. Enter presses
        // the main button, except in a box of several lines.
        if (e.target.closest && e.target.closest('#dialog-message textarea')) {
          if (e.key !== 'Escape' && e.key !== 'Tab') return;
        } else if (e.target.closest && e.target.closest('#dialog-message input')) {
          if (e.key === 'Enter') {
            e.preventDefault();
            const main = buttons.findIndex(b => b.kind === 'primary');
            if (main >= 0) all[main].click();
            return;
          }
          if (e.key !== 'Escape' && e.key !== 'Tab') return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          if (dismiss !== undefined) done(dismiss);
        } else if (e.key === 'Tab' || e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const back = e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey);
          const at = all.indexOf(document.activeElement);
          all[(at + (back ? all.length - 1 : 1)) % all.length].focus();
        }
      };
      box.onclick = (e) => {
        const pressed = e.target.closest('[data-dialog]');
        if (!pressed) { if (e.target === box && dismiss !== undefined) done(dismiss); return; }
        const value = buttons[Number(pressed.dataset.dialog)].value;
        done(typeof value === 'function' ? value(box) : value);
      };
      document.addEventListener('keydown', onKey, true);
      box.hidden = false;
      const first = buttons.findIndex(b => b.focus);
      box.querySelectorAll('[data-dialog]')[first < 0 ? 0 : first].focus();
    });
    dialogQueue = dialogQueue.then(run, run);
    return dialogQueue;
  }

  // A yes-or-no question; resolves true for yes. For something that can't be
  // undone, pass `danger`: the button turns red and Cancel is the one that
  // Enter would press.
  function askUser(message, { yes = 'OK', no = 'Cancel', danger = false } = {}) {
    return showDialog(message, [
      { label: no, value: false, focus: danger },
      { label: yes, value: true, kind: danger ? 'danger' : 'primary', focus: !danger }
    ], false);
  }

  // Something to be told, with nothing to decide.
  function tellUser(message) {
    return showDialog(message, [{ label: 'OK', value: true, kind: 'primary', focus: true }], true);
  }

  function warnStorageFull() {
    if (serverBackup) {
      // Still saved, just not here — worth saying once, not on every change.
      if (warnedStorageFull) return;
      warnedStorageFull = true;
      tellUser("The book no longer fits in this browser's own storage.\n\nNothing is lost: every change is still saved to cookbook-backup.json in the Cookbook folder, and the book loads from that file each time it opens.");
    } else {
      // No server to save through, so this change exists only on screen.
      tellUser("This change could NOT be saved.\n\nThe browser's storage for the book is full, and the book wasn't opened from the desktop icon, so there is nowhere else to put it.\n\nUse Settings → Save a copy… now to keep what you have, then open the book from the desktop icon.");
    }
  }

  // Redraw after the book's contents were replaced, keeping the reader near
  // the page they were on.
  function repaintAfterExternalChange() {
    const leaf = viewToLeftLeaf(book.currentView);
    if (rebuildBook()) jumpToLeaf(leaf);
    if ($('#page-shopping') && $('#page-shopping').classList.contains('active')) showShoppingView(shopping.view);
    if ($('#page-categories') && $('#page-categories').classList.contains('active')) renderCategoriesPage();
    if ($('#page-plan') && $('#page-plan').classList.contains('active')) openPlan();
    if ($('#page-staples') && $('#page-staples').classList.contains('active')) renderStaples();
  }

  function adoptBackup(saved, stamp, message) {
    recipes = saved.recipes;
    categoryOrder = saved.categoryOrder;
    album = normalizeAlbumEntries(saved.album);
    shoppingMerges = saved.shoppingMerges;
    shoppingSections = saved.shoppingSections;
    shoppingStaples = saved.shoppingStaples;
    cover = saved.cover;
    applyCoverTitle();
    seededFresh = false;
    if (stamp != null) {
      localStamp = stamp;
      syncedStamp = stamp;
      storeBook(true); // stamps included; quiet, as nothing was being saved
    } else {
      // A file written before stamps existed: stamp it now, so it's protected
      // from here on. (writeBackupNow gives a stampless copy a fresh stamp.)
      localStamp = null;
      syncedStamp = null;
      try { localStorage.removeItem(STAMP_KEY); localStorage.removeItem(SYNCED_KEY); } catch (e) { /* not fatal */ }
      storeBook(true);
      writeBackup();
    }
    repaintAfterExternalChange();
    if (message) toast(message);
  }

  // Both this window and the file have changes the other hasn't seen. Only a
  // person can say which matters more, so ask — this needs two windows (or
  // browsers) editing at once, so it should be rare.
  async function askWhichToKeep(saved, fileStamp) {
    const useLatest = await showDialog(
      'This cookbook was changed in another window or browser, and this window has ' +
      'changes of its own that aren\'t in the backup file yet.\n\n' +
      'Use the latest saved version, and this window\'s unsaved changes are dropped. ' +
      'Keep this window\'s version, and the other changes are replaced.',
      [{ label: 'Keep this window\'s version', value: false },
        { label: 'Use the latest saved version', value: true, kind: 'primary', focus: true }]);
    if (useLatest) {
      adoptBackup(saved, fileStamp, 'Loaded the latest saved version.');
      return 'adopted';
    }
    markSynced(fileStamp); // seen it, and choosing to replace it
    return 'overwrite';
  }

  // Reconcile with the file as it is now. `interactive` is false for the
  // background check, which never pops a question up out of nowhere — a real
  // conflict waits for this window's next save to raise it.
  async function syncWithFile(raw, interactive) {
    const saved = normalizeBackup(raw);
    const fileStamp = fileStampOf(raw);
    // No stamped file yet (no file, or one written before stamps existed):
    // this window's copy becomes the stamped original.
    if (!saved || fileStamp == null) { await writeBackup(); return; }
    if (fileStamp === localStamp) { markSynced(fileStamp); return; }

    const fileMoved = fileStamp !== syncedStamp;
    const hereMoved = localStamp !== syncedStamp;
    if (fileMoved && !hereMoved) {
      // No stamp here means the browser's copy was marked out of date (see
      // storeBook) and the file is simply being loaded: nothing to announce.
      adoptBackup(saved, fileStamp, localStamp == null ? null : 'Updated with changes saved in another window.');
    } else if (!fileMoved) {
      await writeBackup(); // only this window changed (e.g. while the server was off)
    } else if (interactive && (await askWhichToKeep(saved, fileStamp)) === 'overwrite') {
      await writeBackup();
    }
  }

  // Is this page being served by serve.py? If so it can save the backup
  // file for us, with no browser permission to grant or re-grant.
  async function initServerBackup() {
    if (location.protocol === 'file:') return false;
    let data;
    try {
      const res = await fetch('backup', { cache: 'no-store' });
      if (!res.ok) return false;
      data = await res.json();
      if (!data || !('recipes' in data)) return false;
    } catch (e) {
      return false; // just a plain static server, or nothing listening
    }

    serverBackup = true;
    renderBackupButton();

    // Nothing saved on this device but the folder has a backup — adopt it,
    // so a cleared browser or a fresh machine picks the cookbook back up.
    const saved = normalizeBackup(data.recipes);
    if (seededFresh && saved && saved.recipes.length) {
      adoptBackup(saved, fileStampOf(data.recipes),
        `Restored ${saved.recipes.length} recipe${saved.recipes.length === 1 ? '' : 's'} from the backup file.`);
    } else {
      await syncWithFile(data.recipes, true);
    }
    return true;
  }

  // Tells the server the book is still open — it stops itself a few minutes
  // after these cease, so closing the tab tidies up the background process.
  // This runs whether or not the first probe found a server: if one appears
  // later (or the very first request lost a race with startup), the next
  // beat picks it up rather than leaving backups quietly switched off.
  //
  // It also hears the file's current stamp, so a window that's sitting idle
  // while changes are saved from somewhere else is brought up to date rather
  // than left holding a stale copy.
  function startServerHeartbeat() {
    if (location.protocol === 'file:') return;
    setInterval(async () => {
      let info = null;
      try {
        const res = await fetch('ping', { cache: 'no-store' });
        if (!res.ok) return;
        info = await res.json().catch(() => ({}));
      } catch (e) {
        return; // nothing listening — this is just a plain file server or none
      }
      if (!serverBackup) { await initServerBackup(); return; }
      const fileStamp = Number(info && info.savedAt) || null;
      const behind = fileStamp && fileStamp !== localStamp;
      const unsaved = localStamp !== syncedStamp;
      if (!behind && !unsaved) return;
      try {
        const res = await fetch('backup', { cache: 'no-store' });
        const data = await res.json();
        await syncWithFile(data.recipes, false);
      } catch (e) { /* try again next beat */ }
    }, 30000);
  }

  // Another window of this same browser saved: its copy is now in local
  // storage, so read it back rather than carrying on with an older one.
  function wireCrossWindowSync() {
    const watched = [STORAGE_KEY, ALBUM_KEY, CATEGORY_ORDER_KEY, MERGES_KEY, SECTIONS_KEY, STAPLES_KEY, COVER_KEY, STAMP_KEY, SYNCED_KEY];
    let pending = null;
    window.addEventListener('storage', (e) => {
      if (!watched.includes(e.key)) return;
      clearTimeout(pending); // a save touches several keys at once
      pending = setTimeout(() => {
        readStoredState();
        repaintAfterExternalChange();
      }, 60);
    });
  }

  async function initBackup() {
    if (!window.showSaveFilePicker) {
      backupStatus = 'unsupported';
      renderBackupButton();
      return;
    }
    try {
      const handle = await idbGet('backupHandle');
      if (handle) {
        backupHandle = handle;
        const perm = await handle.queryPermission({ mode: 'readwrite' });
        backupStatus = perm === 'granted' ? 'connected' : 'needs-permission';
      } else {
        backupStatus = 'disconnected';
      }
    } catch (e) {
      console.error('Failed to restore backup file link', e);
      backupStatus = 'disconnected';
    }
    renderBackupButton();
  }

  // NOTE: nothing here ever asks for file permission on its own. An earlier
  // version piggybacked the first click of a session to re-request write
  // access, hoping the browser would re-grant silently — it doesn't, it
  // shows a real prompt, so every single open began with a permission
  // dialog. Reconnecting is now only ever done from the backup button.

  async function connectBackup() {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: 'cookbook-backup.json',
        types: [{ description: 'JSON backup', accept: { 'application/json': ['.json'] } }]
      });
      backupHandle = handle;
      await idbSet('backupHandle', handle);
      backupStatus = 'connected';
      renderBackupButton();
      await writeBackup();
      toast('Auto-backup connected — this file now updates itself.');
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.error('Could not connect backup file', e);
        toast('Could not connect a backup file.');
      }
    }
  }

  async function reconnectBackup(silent) {
    if (!backupHandle) return silent ? undefined : connectBackup();
    try {
      const perm = await backupHandle.requestPermission({ mode: 'readwrite' });
      if (perm === 'granted') {
        backupStatus = 'connected';
        renderBackupButton();
        await writeBackup();
        if (!silent) toast('Backup reconnected.');
      } else if (!silent) {
        toast('Permission denied — backup not connected.');
      }
      // Silent attempts that don't get 'granted' just leave the status as
      // 'needs-permission' — the visible button is still there as a fallback.
    } catch (e) {
      console.error('Could not reconnect backup file', e);
      if (!silent) toast('Could not reconnect the backup file.');
    }
  }

  // Saves run one at a time. Each is based on the stamp the previous one left
  // behind, so two quick saves in a row would otherwise race: the second
  // would set off still holding the stamp from before the first, and the
  // server would turn it away as out of date.
  let backupQueue = Promise.resolve();

  // Set when the whole book is about to be swapped for another version: the
  // next save asks the server to keep what it's replacing, so the swap can be
  // undone from the earlier-versions page.
  let keepCopyOnNextSave = false;

  function writeBackup() {
    backupQueue = backupQueue.then(writeBackupNow, writeBackupNow);
    return backupQueue;
  }

  async function writeBackupNow() {
    if (localStamp == null) bumpStamp(); // the first stamped save
    if (serverBackup) {
      try {
        const res = await fetch('backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign(snapshot(), { basedOn: syncedStamp },
            keepCopyOnNextSave ? { keepCopy: true } : null))
        });
        if (res.ok) {
          keepCopyOnNextSave = false;
          markSynced(localStamp);
        } else if (res.status === 409) {
          // The file has moved on since this window last saw it.
          const body = await res.json();
          const saved = normalizeBackup(body.recipes);
          if (saved && (await askWhichToKeep(saved, fileStampOf(body.recipes))) === 'overwrite') {
            await writeBackupNow(); // already inside the queue, so go direct
          }
        }
      } catch (e) {
        // Server window probably closed. This window keeps a newer stamp than
        // it has synced, so the heartbeat sends it once the server is back.
        console.error('Backup save failed', e);
      }
      return;
    }
    if (backupStatus !== 'connected' || !backupHandle) return;
    try {
      const perm = await backupHandle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') {
        backupStatus = 'needs-permission';
        renderBackupButton();
        return;
      }
      const writable = await backupHandle.createWritable();
      await writable.write(JSON.stringify(snapshot(), null, 2));
      await writable.close();
    } catch (e) {
      console.error('Backup write failed', e);
      backupStatus = 'needs-permission';
      renderBackupButton();
    }
  }

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // Read everything this browser has stored. Returns false if there were no
  // recipes stored at all.
  function readStoredState() {
    try {
      const rawOrder = localStorage.getItem(CATEGORY_ORDER_KEY);
      const parsedOrder = rawOrder ? JSON.parse(rawOrder) : null;
      categoryOrder = Array.isArray(parsedOrder) ? parsedOrder : [];
    } catch (e) {
      categoryOrder = []; // falls back to alphabetical, which is harmless
    }
    try {
      const rawAlbum = localStorage.getItem(ALBUM_KEY);
      const parsedAlbum = rawAlbum ? JSON.parse(rawAlbum) : null;
      album = normalizeAlbumEntries(parsedAlbum);
    } catch (e) {
      album = [];
    }
    try {
      shoppingMerges = cleanMerges(JSON.parse(localStorage.getItem(MERGES_KEY) || 'null'));
    } catch (e) {
      shoppingMerges = {};
    }
    try {
      shoppingSections = cleanSections(JSON.parse(localStorage.getItem(SECTIONS_KEY) || 'null'));
    } catch (e) {
      shoppingSections = {};
    }
    try {
      shoppingStaples = cleanSections(JSON.parse(localStorage.getItem(STAPLES_KEY) || 'null'));
    } catch (e) {
      shoppingStaples = {};
    }
    try {
      cover = cleanCover(JSON.parse(localStorage.getItem(COVER_KEY) || 'null'));
    } catch (e) {
      cover = cleanCover(null);
    }
    applyCoverTitle();
    localStamp = Number(localStorage.getItem(STAMP_KEY)) || null;
    syncedStamp = Number(localStorage.getItem(SYNCED_KEY)) || null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      recipes = JSON.parse(raw);
      return true;
    } catch (e) {
      console.error('Failed to load recipes', e);
      recipes = [];
      return true;
    }
  }

  function load() {
    if (!readStoredState()) {
      recipes = SEED_RECIPES.slice();
      seededFresh = true; // nothing was stored here — a backup file may win
      save();
    }
  }

  function save() {
    bumpStamp();
    storeBook();
    writeBackup();
  }

  function uid() {
    return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    // In the cooking view the window is shared with the ingredients, so the
    // message centres on the step's side, which is where you're looking.
    const step = document.body.classList.contains('cooking') && $('.cook-main');
    const box = step && step.getBoundingClientRect();
    t.style.left = box && box.width ? `${Math.round(box.left + box.width / 2)}px` : '';
    t.classList.add('show');
    clearTimeout(toast._h);
    toast._h = setTimeout(() => t.classList.remove('show'), 2200);
  }

  function showPage(id) {
    $$('.page-view').forEach(p => p.classList.remove('active'));
    $('#' + id).classList.add('active');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (id !== 'page-cook') releaseScreen();   // only the cooking view keeps the screen awake
    // The cooking view has the window to itself: no top bar, no corner buttons.
    document.body.classList.toggle('cooking', id === 'page-cook');
    // Which page is up, for the stylesheet: a page with its own Close button
    // has no need of the two round corner buttons.
    document.body.dataset.page = id;
    // Once whatever brought us here has finished moving the book about.
    if (id === 'page-book') setTimeout(() => { restoreFullContents(); reopenBarOnCover(); }, 0);
  }

  // `smooth` slides the bar away (or back) rather than having it vanish, so
  // the book glides into the space instead of jumping. That's for when the
  // book moves it by itself (see followCover); ☰ and ✕ are instant.
  function setToolbarCollapsed(collapsed, smooth) {
    const bar = $('#toolbar');
    const settle = () => {
      ['position', 'margin-top', 'transition'].forEach(p => bar.style.removeProperty(p));
      // A slide that never got to run (the window was in the background)
      // would otherwise be left holding the bar where it started.
      if (bar.getAnimations) bar.getAnimations().forEach(a => a.cancel());
      bar.classList.toggle('collapsed', collapsed);
    };
    clearTimeout(setToolbarCollapsed.timer);
    toolbarCollapseOwed = false;
    if (collapsed) clearSearch();
    $('#btn-toolbar-toggle').classList.toggle('visible', collapsed);
    const still = !smooth || bar.classList.contains('collapsed') === collapsed
      || getComputedStyle(bar).display === 'none' && collapsed
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (still) { settle(); placeCornerButton(); return; }
    bar.classList.remove('collapsed');
    placeCornerButton();
    const tucked = `-${bar.offsetHeight}px`;
    bar.style.position = 'relative';   // not stuck to the top while it slides
    bar.style.marginTop = collapsed ? '0px' : tucked;
    void bar.offsetHeight;
    bar.style.transition = 'margin-top 0.35s ease';
    bar.style.marginTop = collapsed ? tucked : '0px';
    setToolbarCollapsed.timer = setTimeout(settle, 380);
  }

  // The full-screen button lives in the top right-hand corner, which is
  // where the bar's own last control is when the bar is out. So while the
  // bar is open the button sits just below it instead of on top of it.
  function placeCornerButton() {
    const bar = $('#toolbar');
    const open = !$('#btn-toolbar-toggle').classList.contains('visible');   // known at once, even mid-slide
    document.body.classList.toggle('bar-open', open);
    if (open && bar.offsetHeight) document.body.style.setProperty('--bar-height', `${bar.offsetHeight}px`);
    fitBookUnderBar(open);
  }

  // The book is sized to the window with the bar put away. While the bar is
  // out (on the cover, or opened with ☰ or /) it's the bar's height short of
  // room, so rather than lay every page out again for a moment, the book is
  // shown a little smaller until the bar goes, and nothing needs scrolling.
  function fitBookUnderBar(open) {
    const stage = $('.book-stage');
    const viewport = $('#recipe-viewport');
    if (!stage || !viewport) return;
    let scale = 1;
    if (open && !isMobileBook() && !document.fullscreenElement) {
      const room = window.innerHeight - $('#toolbar').offsetHeight - BOOK_SPACE_ABOVE - BOOK_SPACE_BELOW;
      const need = viewport.offsetHeight;
      if (need > room && room > 0) scale = Math.max(0.6, room / need);
    }
    stage.style.transform = scale < 1 ? `scale(${scale})` : '';
    // A smaller picture of the book still takes the full-size space, so the
    // page is told how tall the smaller one is.
    $('#page-book').style.height = scale < 1 ? `${Math.ceil(stage.offsetHeight * scale)}px` : '';
  }

  // A search is finished with once the bar is put away: left in the hidden
  // box it would go on narrowing Contents with nothing on screen to say why.
  // The box empties at once; Contents gets its full list back a moment
  // later, once the book has stopped moving (see restoreFullContents).
  let searchJustCleared = false;
  function clearSearch() {
    const box = $('#search-input');
    if (!box || !box.value) return;
    box.value = '';
    searchJustCleared = true;
    const started = Date.now();
    const whenStill = () => {
      const flip = $('#book-flip');
      if (flip && !flip.hidden && Date.now() - started < 1500) setTimeout(whenStill, 100);
      else restoreFullContents();
    };
    setTimeout(whenStill, 0);
  }
  function restoreFullContents() {
    // Only with the book on screen, where it can be measured; otherwise this
    // waits for the next time it's shown (showPage calls back here).
    if (!searchJustCleared || !book.leaves.length || !$('#page-book').classList.contains('active')) return;
    searchJustCleared = false;
    const at = viewToLeftLeaf(book.currentView);
    const frontEnd = book.tocStart + book.tocSplit.left.length + book.tocSplit.list.length;
    if (refreshContentsLeaves()) {
      // Same number of Contents pages: repaint them if they're what's showing.
      if (at > 0 && at < frontEnd) jumpToLeaf(at);
      return;
    }
    // Contents takes more pages with everything listed again, so the pages
    // after it move along. Count back from the end to stay where you are.
    const fromEnd = book.leaves.length - at;
    if (!rebuildBook()) return;
    jumpToLeaf(at === 0 ? 0 : (at < frontEnd ? book.contentsLeftIdx : book.leaves.length - fromEnd));
  }

  // The bar is out while the book is shut, where there's nothing to read and
  // you're choosing what to do, and tucks itself away once the book is opened.
  // It only acts on arriving at the cover or leaving it, so opening or closing
  // the bar yourself in between holds until then. If you leave the cover by
  // typing in the search box, the bar waits for the next turn of the page
  // rather than disappearing from under your fingers.
  let wasOnCover = null;
  let toolbarCollapseOwed = false;
  function bookIsShut() {
    const leaf = leafAt(viewToLeftLeaf(book.currentView));
    return !!leaf && leaf.type === 'cover';
  }
  // Choosing somewhere to go from the bar puts it away (see wireEvents), and
  // a planner or shopping list opened from the cover leaves the book shut
  // underneath. Coming back to it, the bar returns as on any arrival there.
  function reopenBarOnCover() {
    if (wasOnCover && bookIsShut() && $('#page-book').classList.contains('active')
        && $('#toolbar').classList.contains('collapsed')) setToolbarCollapsed(false, true);
  }
  function showingContents() {
    const left = viewToLeftLeaf(book.currentView);
    return [leafAt(left), isSoloView(book.currentView) ? null : leafAt(left + 1)].some(leaf => leaf && leaf.type === 'toc');
  }
  function followCover() {
    const onCover = bookIsShut();
    const typing = document.activeElement === $('#search-input');
    if (onCover !== wasOnCover) {
      const first = wasOnCover === null;
      wasOnCover = onCover;
      if (!onCover && typing) toolbarCollapseOwed = true;
      else setToolbarCollapsed(!onCover, !first);
    } else if (!onCover && !typing && !showingContents() && (toolbarCollapseOwed || $('#search-input').value)) {
      // Moved on from the search results, by picking one or turning past
      // them: the search has done its job, and so has the bar.
      setToolbarCollapsed(true, true);
    }
  }

  // ---- Text size ----
  const FONT_SCALE_KEY = 'cookbook_font_scale';

  function getFontScale() {
    const saved = Number(localStorage.getItem(FONT_SCALE_KEY));
    return saved >= 0.8 && saved <= 1.5 ? saved : 1;
  }

  // Bigger text means less fits on a page, so the book has to be laid out
  // again from scratch rather than just restyled — hold the reader's place
  // by leaf while that happens.
  function applyFontScale(scale, repaginate) {
    document.documentElement.style.setProperty('--book-font-scale', String(scale));
    try { localStorage.setItem(FONT_SCALE_KEY, String(scale)); } catch (e) { /* only a preference */ }
    if (!repaginate) return;
    const leafIdx = viewToLeftLeaf(book.currentView);
    if (rebuildBook()) jumpToLeaf(leafIdx);
  }

  // Categories in book order, as [name, recipeCount] pairs: the arrangement
  // from the Categories page first, then any category it doesn't mention
  // (one you've only just invented) alphabetically after it. Empty
  // categories drop out, and a saved order is never destroyed by a category
  // temporarily having no recipes in it.
  function getCategories() {
    const counts = new Map();
    recipes.forEach(r => {
      const cat = r.category || 'Uncategorized';
      counts.set(cat, (counts.get(cat) || 0) + 1);
    });
    const arranged = categoryOrder.filter(c => counts.has(c));
    const rest = Array.from(counts.keys())
      .filter(c => !arranged.includes(c))
      .sort((a, b) => a.localeCompare(b));
    return arranged.concat(rest).map(c => [c, counts.get(c)]);
  }

  // Persist the whole visible order, not just the pair that moved —
  // otherwise categories still sitting on the alphabetical tail would
  // reshuffle themselves the moment an arranged one landed next to them.
  function setCategoryOrder(order) {
    categoryOrder = order.slice();
    bumpStamp();
    storeBook();
    writeBackup();
  }

  // ---- How long a recipe takes ----
  // Prep and cook are free text ("40 min + 3 hours chilling", "1 hr 5 min",
  // "20–25 mins", "1½ hours"), so the minutes are read out of the words. A
  // range counts as its longer end, so "20–25 min" isn't called 20 minutes.
  // Null when neither says a time.
  function minutesIn(text) {
    let s = String(text || '').toLowerCase()
      .replace(/(\d)\s*½/g, '$1.5').replace(/½/g, '0.5').replace(/(\d)\s*¼/g, '$1.25').replace(/¼/g, '0.25')
      .replace(/(\d)\s*¾/g, '$1.75').replace(/¾/g, '0.75')
      .replace(/\bhalf an? hour\b/g, '30 min').replace(/\ban? hour\b/g, '1 hour').replace(/\bovernight\b/g, '12 hours')
      .replace(/(\d)\s*h\s*(\d{1,2})\b(?!\s*(?:m|min))/g, '$1 h $2 min');
    if (/^\s*\d+(\.\d+)?\s*$/.test(s)) return Number(s);   // a number alone is minutes
    let total = 0, found = false;
    for (const m of s.matchAll(/(\d+(?:\.\d+)?)(?:\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?))?\s*(hours?|hrs?|h|minutes?|mins?|m)\b/g)) {
      const n = Number(m[2] || m[1]);
      total += /^h/.test(m[3]) ? n * 60 : n;
      found = true;
    }
    return found ? Math.round(total) : null;
  }
  function recipeMinutes(r) {
    const prep = minutesIn(r.prep), cook = minutesIn(r.cook);
    return prep == null && cook == null ? null : (prep || 0) + (cook || 0);
  }
  const TIME_FILTERS = [20, 30, 60];
  const timeLabel = (mins) => (mins >= 60 ? `${mins / 60} hour${mins === 60 ? '' : 's'} or less` : `${mins} min or less`);
  function quickEnough(r) {
    if (currentMaxMinutes == null) return true;
    const mins = recipeMinutes(r);
    return mins != null && mins <= currentMaxMinutes;
  }

  function matchesSearch(r, q) {
    if (!q) return true;
    q = q.toLowerCase();
    const hay = [
      r.title, r.category, (r.tags || []).join(' '),
      (r.ingredients || []).join(' '), (r.instructions || []).join(' '),
      r.notes, r.source
    ].join(' ').toLowerCase();
    return hay.includes(q);
  }

  // Cover and Contents are now generated as leaf content inside
  // rebuildBook() (see buildCoverHtml and the Contents builders below)
  // rather than rendered into their own
  // static DOM sections, since they're pages in the same flip-able book.

  // Called ~30 times per recipe on every layout, so it does the substitution
  // directly rather than building a throwaway DOM node each time. Quotes are
  // escaped too: this goes into attributes as well as text, and the old
  // version left a quote in (say) a category name able to break out of one.
  const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
  }

  // ---- Cross-references between recipes ----
  // Written as [[Recipe Title]] in any of the free-text fields, and shown the
  // way a cookbook does it: the recipe's name and the page it's on.
  //
  // The page number is baked into the text BEFORE that text is measured for
  // pagination, so what gets measured is exactly what gets painted. Filling
  // the number in afterwards would widen the line after the page had been
  // packed, and a page is fixed height with overflow hidden — the extra line
  // would be silently clipped off the bottom.
  const XREF_RE = /\[\[([^\[\]]+)\]\]/g;

  function anyXrefs() {
    if (album.some(p => p.recipeId || String(p.caption || '').includes('[['))) return true;
    return recipes.some(r =>
      (r.ingredients || []).some(t => String(t).includes('[[')) ||
      (r.instructions || []).some(t => String(t).includes('[[')) ||
      String(r.notes || '').includes('[['));
  }

  function findRecipeByTitle(title) {
    const want = String(title).trim().toLowerCase();
    return recipes.find(r => String(r.title || '').trim().toLowerCase() === want) || null;
  }

  // Page numbers as they stand in the layout currently on screen.
  //
  // Read from a frozen snapshot rather than live, because laying the book out
  // empties recipeStart and refills it with indices into the half-built new
  // layout while book.leaves still holds the old one. Reading that mixture
  // gave references to not-yet-processed recipes no page at all, and could
  // read a number off an unrelated leaf for the rest.
  let xrefPages = {};

  function snapshotXrefPages() {
    const map = {};
    const starts = book.recipeStart || {};
    Object.keys(starts).forEach(id => {
      const leaf = book.leaves[starts[id]];
      if (leaf && leaf.pageNumber) map[id] = leaf.pageNumber;
    });
    return map;
  }

  function xrefPagesKey(map) {
    return Object.keys(map).sort().map(k => k + ':' + map[k]).join('|');
  }

  function recipePageNumber(id) {
    return xrefPages[id] || null;
  }
  function renderXref(title) {
    const target = findRecipeByTitle(title);
    if (!target) {
      // Shown, not silently dropped: a mistyped name should be visible.
      return `<span class="xref xref-missing" title="No recipe called &quot;${escapeHtml(title)}&quot; yet">${escapeHtml(title)}</span>`;
    }
    const page = recipePageNumber(target.id);
    const ref = page ? `<span class="xref-page">p.&nbsp;${page}</span>` : '';
    return `<a class="xref" data-xref="${escapeHtml(target.id)}" tabindex="0" title="Turn to ${escapeHtml(target.title)}">${escapeHtml(target.title)}${ref}</a>`;
  }

  // Escapes exactly as escapeHtml does, but turns [[Recipe Title]] into a link.
  function renderRichText(str) {
    const text = String(str == null ? '' : str);
    if (!text.includes('[[')) return escapeHtml(text);
    let out = '', last = 0, m;
    XREF_RE.lastIndex = 0;
    while ((m = XREF_RE.exec(text)) !== null) {
      out += escapeHtml(text.slice(last, m.index)) + renderXref(m[1]);
      last = m.index + m[0].length;
    }
    return out + escapeHtml(text.slice(last));
  }

  // Renaming a recipe would otherwise quietly orphan every [[...]] pointing
  // at it, since references are matched on the title. Carry them across.
  function retitleXrefs(oldTitle, newTitle) {
    if (!oldTitle || oldTitle === newTitle) return 0;
    const want = String(oldTitle).trim().toLowerCase();
    const token = '[[' + newTitle + ']]';
    let changed = 0;
    // Scans for the same [[...]] spans the renderer does, rather than
    // building a regex out of the old title — titles carry brackets,
    // parentheses and apostrophes often enough that escaping one into a
    // pattern is a bug waiting to happen.
    const fix = (value) => {
      const text = String(value);
      if (!text.includes('[[')) return text;
      let out = '', last = 0, m, hit = false;
      XREF_RE.lastIndex = 0;
      while ((m = XREF_RE.exec(text)) !== null) {
        const isTarget = m[1].trim().toLowerCase() === want;
        if (isTarget) hit = true;
        out += text.slice(last, m.index) + (isTarget ? token : m[0]);
        last = m.index + m[0].length;
      }
      out += text.slice(last);
      if (hit) changed++;
      return out;
    };
    recipes.forEach(r => {
      if (r.ingredients) r.ingredients = r.ingredients.map(fix);
      if (r.instructions) r.instructions = r.instructions.map(fix);
      if (r.notes) r.notes = fix(r.notes);
    });
    return changed;
  }
  // ---- Following a reference, and finding your way back ----
  // Clicking a reference is the one jump you almost always want to undo: you
  // looked something up mid-recipe and now want the page you were cooking
  // from. The browser's own Back can't help — the app puts nothing in
  // history, so Back would close the book — so the trail is kept here, and a
  // history entry is pushed alongside it purely so the browser gesture lands
  // in the same place as the button.
  //
  // A step records where you were, which may be a recipe or a page of the
  // album, since photographs can carry a reference to the recipe they show.
  let xrefTrail = [];
  let trailInHistory = false;
  let viewingAlbum = false;   // kept current by updateRecipeContextFromView

  function currentLocation() {
    if (viewingAlbum) {
      const at = viewToLeftLeaf(book.currentView);
      return { type: 'album', offset: Math.max(0, at - (book.albumStart || 0)) };
    }
    return currentRecipeId ? { type: 'recipe', id: currentRecipeId } : null;
  }

  function sameLocation(a, b) {
    if (!a || !b || a.type !== b.type) return false;
    return a.type === 'album' ? a.offset === b.offset : a.id === b.id;
  }

  function goToLocation(where) {
    if (!where) return;
    if (where.type === 'album') {
      ensureBookLaidOut();
      jumpToLeaf((book.albumStart || 0) + (where.offset || 0));
    } else {
      openRecipe(where.id);
    }
  }

  function followXref(toId) {
    const from = currentLocation();
    if (from && !sameLocation(from, { type: 'recipe', id: toId })) {
      xrefTrail.push(from);
      try {
        history.pushState({ cookbookTrail: xrefTrail.length }, '');
        trailInHistory = true;
      } catch (e) {
        trailInHistory = false; // file:// refuses pushState; the button still works
      }
    }
    openRecipe(toId);
    updateXrefBackButton();
  }

  function stepBackAlongTrail() {
    if (!xrefTrail.length) return;
    const where = xrefTrail.pop();
    updateXrefBackButton();
    goToLocation(where);
    updateXrefBackButton();
  }

  function goBackFromXref() {
    if (!xrefTrail.length) return;
    // Let the browser drive when it can, so its own Back and this button
    // can't end up disagreeing about how far back you are.
    if (trailInHistory) history.back();
    else stepBackAlongTrail();
  }

  function clearXrefTrail() {
    xrefTrail = [];
    updateXrefBackButton();
  }

  function updateXrefBackButton() {
    const btn = $('#btn-xref-back');
    if (!btn) return;
    const where = xrefTrail.length ? xrefTrail[xrefTrail.length - 1] : null;
    let label = null;
    if (where && where.type === 'album') label = 'the album';
    else if (where) {
      const r = recipes.find(x => x.id === where.id);
      if (r) label = r.title;
    }
    if (!label) { btn.hidden = true; return; }
    btn.hidden = false;
    // Named, not just "Back": it says where you'll land without you having to
    // remember what you were reading before you looked something up.
    btn.textContent = `↩ Back to ${label}`;
    btn.title = `Return to ${label}`;
    // It hangs under the left-hand arrow and runs leftwards from it, so it's
    // kept narrow enough to stay on screen.
    const arrow = $('#recipe-prev-page').getBoundingClientRect();
    btn.style.maxWidth = arrow.right ? `${Math.max(40, Math.min(170, Math.floor(arrow.right) - 10))}px` : '';
  }

  // ---- The photo album ----
  // Closes the book, after every recipe: what was cooked, when, and who it
  // was eaten with. Ordered by the date on the photo rather than the order
  // they were added, so uploading a batch of older pictures still lands them
  // in the right place.

  // An entry is one occasion, which may have several photographs of it.
  // Older entries held a single `src`; they're read into the same shape.
  const MAX_PHOTOS_PER_ENTRY = 12;

  // Entries have been written three ways as this grew: a single `src`, then
  // an array of paths, now an array of {src, w, h}. All three read in here.
  function normalizeAlbumEntries(list) {
    return (Array.isArray(list) ? list : []).map(p => {
      const raw = Array.isArray(p.images) ? p.images : (p.src ? [p.src] : []);
      const images = raw.filter(Boolean).map(im =>
        typeof im === 'string' ? { src: im, w: 0, h: 0 }
          : { src: im.src, w: Number(im.w) || 0, h: Number(im.h) || 0 });
      const out = Object.assign({}, p, { images });
      delete out.src;
      return out;
    });
  }

  function albumSorted() {
    return album.slice().sort((a, b) => {
      const byDate = String(a.date || '').localeCompare(String(b.date || ''));
      return byDate !== 0 ? byDate : String(a.id).localeCompare(String(b.id));
    });
  }

  function formatAlbumDate(iso) {
    if (!iso) return '';
    // Midday, so a timezone behind UTC can't roll the date back a day.
    const d = new Date(iso + 'T12:00:00');
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  }

  // How to lay out a set of photographs, and how tall each one is.
  //
  // The grid tightens as the count grows so an entry's total height stays
  // bounded. That matters more than it looks: a block too tall for a page
  // gets a page to itself and is then clipped by it, so "one occasion with
  // a dozen photos" must still fit inside a single page.
  const ALBUM_GRID_GAP = 6;

  // Lay a set of photographs into rows that fill the width exactly, each one
  // keeping its own proportions. This is done here rather than left to the
  // browser because the result has to be a known height: pagination measures
  // a page before any picture has loaded, and because every frame is sized to
  // its photograph there is no fixed box to fall back on.
  //
  // Rows that fill the width are scaled to fit it; a short last row keeps the
  // target height instead of being blown up to span the page on its own.
  function justifyPhotos(images, width, maxHeight) {
    const ratios = images.map(im => (im.w > 0 && im.h > 0) ? im.w / im.h : 4 / 3);
    const gap = ALBUM_GRID_GAP;

    const layOut = (target) => {
      const rows = [];
      let row = [], sum = 0;
      ratios.forEach((ratio, i) => {
        row.push(i);
        sum += ratio;
        if (sum * target + gap * (row.length - 1) >= width) {
          rows.push({ idx: row, sum });
          row = []; sum = 0;
        }
      });
      if (row.length) rows.push({ idx: row, sum, short: true });
      return rows.map(r => {
        const avail = width - gap * (r.idx.length - 1);
        const fitted = avail / r.sum;
        // A short last row keeps the target height rather than being stretched
        // to span the page; the room left beside it can take the next entry.
        const h = r.short ? Math.min(fitted, target) : fitted;
        return { idx: r.idx, h: Math.max(40, Math.round(h)), full: !r.short };
      });
    };

    const totalOf = (rows) => rows.reduce((a, r) => a + r.h, 0) + gap * (rows.length - 1);

    let target = Math.round(maxHeight * 0.6);
    let rows = layOut(target);
    // Shrink until the whole set fits its share of the page. Bounded, and it
    // converges quickly because each pass cuts the target by a sixth.
    for (let i = 0; i < 12 && totalOf(rows) > maxHeight; i++) {
      target = Math.round(target * 0.84);
      rows = layOut(target);
    }
    return { rows, ratios };
  }

  // Entries narrower than the page leave room beside them, so an album page
  // is filled by lines of entries: as many as fit side by side, in date order
  // reading left to right. Each line is one block to the page packer, so an
  // entry and its caption still never split across a page.
  const ALBUM_LINE_GAP = 18;
  const ALBUM_MIN_ENTRY = 150;   // narrow enough to pair, wide enough for a caption

  // Every picture in the book has its size fixed by its styles, so working
  // out page breaks never needs the picture itself. Left as it was, measuring
  // made the browser fetch every photograph in the album at start-up; this
  // swaps each for a one-pixel stand-in while it's only being measured.
  const BLANK_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
  function forMeasuring(html) {
    return html.includes('<img') ? html.replace(/(<img\b[^>]*?\s)src="[^"]*"/g, `$1src="${BLANK_PIXEL}"`) : html;
  }

  function measureHeight(html, width) {
    const probe = document.createElement('div');
    probe.className = 'book-leaf-slot';
    probe.style.cssText = `position:fixed; visibility:hidden; pointer-events:none; top:-9999px; left:-9999px; width:${width}px; height:auto; overflow:hidden;`;
    probe.innerHTML = forMeasuring(html);
    document.body.appendChild(probe);
    const h = probe.scrollHeight;
    document.body.removeChild(probe);
    return h;
  }

  function albumEntryHtml(entry, rowsHtml, width) {
    const images = entry.images || [];
    const madeFor = entry.recipeId ? recipes.find(r => r.id === entry.recipeId) : null;
    const ref = madeFor ? `<div class="album-recipe">${renderXref(madeFor.title)}</div>` : '';
    const caption = entry.caption ? `<div class="album-text">${renderRichText(entry.caption)}</div>` : '';
    const when = entry.date ? `<div class="album-date">${escapeHtml(formatAlbumDate(entry.date))}</div>` : '';
    const count = images.length > 1 ? `<span class="album-count">${images.length} photos</span>` : '';
    return `<figure class="album-entry" style="width:${width}px">
        <div class="album-grid">${rowsHtml}</div>
        <figcaption class="album-caption">${caption}${when}${ref}${count}</figcaption>
        <button type="button" class="album-edit" data-edit-photo="${escapeHtml(entry.id)}" title="Edit this entry">&#9998;</button>
      </figure>`;
  }

  // `seen` and `keep` are the last layout's memory and this one's (see
  // leafCache): an entry measured before isn't measured again.
  function buildAlbumBlocks(pageHeight, leafWidth, seen = new Map(), keep = new Map()) {
    const entries = albumSorted();
    // The way to add to the album sits beside its heading, as Print and
    // Cook do beside a recipe's title.
    const blocks = [{ html: '<h2 class="page-heading album-heading"><span>Photographs</span><button type="button" class="cook-link" data-add-photo title="Add photographs to the album">＋ Add a photograph</button></h2>', heading: true }];
    if (!entries.length) {
      blocks.push({ html: '<p class="empty-msg">No photographs yet. Add one to start the album.</p>' });
      return blocks;
    }

    const items = entries.map(entry => {
      const images = entry.images || [];
      const { rows, ratios } = justifyPhotos(images, leafWidth, pageHeight * 0.42);
      let natural = 0;
      const rowsHtml = rows.map(row => {
        const widths = row.idx.map(i => Math.round(row.h * ratios[i]));
        const gaps = ALBUM_GRID_GAP * (widths.length - 1);
        // A row that fills the page absorbs its rounding in the last picture,
        // so it lands exactly on the page's edge rather than a pixel past it.
        if (row.full) widths[widths.length - 1] += leafWidth - (widths.reduce((a, b) => a + b, 0) + gaps);
        natural = Math.max(natural, widths.reduce((a, b) => a + b, 0) + gaps);
        return `<div class="album-row">${row.idx.map((i, k) =>
          `<img class="album-photo" src="${escapeHtml(images[i].src)}" alt=""
            style="width:${widths[k]}px;height:${row.h}px" data-lightbox="${escapeHtml(entry.id)}" data-index="${i}">`
        ).join('')}</div>`;
      }).join('');

      let width = Math.min(leafWidth, Math.max(ALBUM_MIN_ENTRY, natural));
      let html = albumEntryHtml(entry, rowsHtml, width);
      // A narrow entry wraps its caption into a tall column. If that would be
      // taller than a page, give it the full width instead — the page packer
      // can't split an entry, and one taller than a page would be clipped.
      if (width < leafWidth) {
        const key = `h|${getFontScale()}|${leafWidth}|${html}`;
        const height = seen.has(key) ? seen.get(key) : measureHeight(html, leafWidth);
        keep.set(key, height);
        if (height > pageHeight) {
          width = leafWidth;
          html = albumEntryHtml(entry, rowsHtml, width);
        }
      }
      return { html, width };
    });

    let line = [];
    let used = 0;
    const flush = () => {
      if (line.length) blocks.push({ html: `<div class="album-line">${line.map(it => it.html).join('')}</div>` });
      line = []; used = 0;
    };
    items.forEach(it => {
      if (line.length && used + ALBUM_LINE_GAP + it.width > leafWidth) flush();
      used = line.length ? used + ALBUM_LINE_GAP + it.width : it.width;
      line.push(it);
    });
    flush();
    return blocks;
  }

  // Photographs added before sizes were recorded have none stored, and the
  // album needs proportions to frame them. Measure those once, quietly, then
  // lay the book out again with the real shapes.
  function backfillPhotoSizes() {
    const missing = [];
    album.forEach(entry => (entry.images || []).forEach(im => {
      if (!(im.w > 0 && im.h > 0)) missing.push(im);
    }));
    if (!missing.length) return;

    let settled = 0;
    const done = () => {
      if (++settled < missing.length) return;
      save();
      if (rebuildBook()) renderSpreadImmediate(book.currentView);
    };
    missing.forEach(im => {
      const probe = new Image();
      probe.onload = () => {
        im.w = probe.naturalWidth;
        im.h = probe.naturalHeight;
        done();
      };
      probe.onerror = done; // a missing file keeps its fallback proportions
      probe.src = im.src;
    });
  }

  // ---- Reading the date off the photo ----
  // Phone photos carry the moment they were taken in their EXIF block. The
  // canvas re-encode that shrinks the image throws that away, so it's read
  // from the original file first and used to prefill the date. Any surprise
  // in the bytes just yields null and the form falls back to today.
  function readExifDate(file) {
    return new Promise(resolve => {
      const reader = new FileReader();
      reader.onerror = () => resolve(null);
      reader.onload = () => {
        try { resolve(parseExifDate(new DataView(reader.result))); }
        catch (e) { resolve(null); }
      };
      // EXIF sits near the front of the file, so don't read the whole photo.
      reader.readAsArrayBuffer(file.slice(0, 256 * 1024));
    });
  }

  function parseExifDate(view) {
    if (view.byteLength < 4 || view.getUint16(0) !== 0xFFD8) return null; // not a JPEG
    let offset = 2;
    while (offset + 4 < view.byteLength) {
      const marker = view.getUint16(offset);
      if ((marker & 0xFF00) !== 0xFF00) return null;
      if (marker === 0xFFE1) {                       // APP1 carries EXIF
        const start = offset + 4;
        if (start + 6 > view.byteLength) return null;
        if (view.getUint32(start) !== 0x45786966) return null; // "Exif"
        return readExifDirectories(view, start + 6);
      }
      offset += 2 + view.getUint16(offset + 2);
    }
    return null;
  }

  function readExifDirectories(view, tiff) {
    if (tiff + 8 > view.byteLength) return null;
    const little = view.getUint16(tiff) === 0x4949;
    const u16 = (o) => view.getUint16(o, little);
    const u32 = (o) => view.getUint32(o, little);
    if (u16(tiff + 2) !== 0x002A) return null;

    const ifd0 = tiff + u32(tiff + 4);
    if (ifd0 + 2 > view.byteLength) return null;
    let exifIfd = null;
    const entries0 = u16(ifd0);
    for (let i = 0; i < entries0; i++) {
      const entry = ifd0 + 2 + i * 12;
      if (entry + 12 > view.byteLength) break;
      if (u16(entry) === 0x8769) exifIfd = tiff + u32(entry + 8); // Exif sub-IFD
    }

    // DateTimeOriginal (when the shutter fired) first, then the file's own
    // DateTime as a fallback.
    for (const [dir, tag] of [[exifIfd, 0x9003], [ifd0, 0x0132]]) {
      if (dir == null || dir + 2 > view.byteLength) continue;
      const n = u16(dir);
      for (let i = 0; i < n; i++) {
        const entry = dir + 2 + i * 12;
        if (entry + 12 > view.byteLength) break;
        if (u16(entry) !== tag) continue;
        const len = u32(entry + 4);
        const at = len > 4 ? tiff + u32(entry + 8) : entry + 8;
        if (at + len > view.byteLength) continue;
        let text = '';
        for (let k = 0; k < len - 1; k++) text += String.fromCharCode(view.getUint8(at + k));
        const m = text.match(/^(\d{4}):(\d{2}):(\d{2})/);
        if (m) return `${m[1]}-${m[2]}-${m[3]}`;
      }
    }
    return null;
  }

  function todayISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // ---- Book pagination engine ----
  // The whole cookbook (every recipe, in title order) is packed into one
  // continuous sequence of fixed-size leaves, the way a real book's pages
  // sit back-to-back. Content is broken into small atomic blocks (heading,
  // paragraph, one ingredient, one step, ...) and manually packed by
  // measuring actual rendered height — no CSS-column guesswork. Flipping
  // past a recipe's last leaf lands on the next recipe's first leaf, so
  // Contents is a shortcut into the book, not the only way to reach a page.
  const BOOK_PAD_X = 38;
  const BOOK_PAD_X_MOBILE = 22;
  const BOOK_PAD_Y = 34;
  const BOOK_PAD_Y_MOBILE = 24;
  const BOOK_GAP = 48;
  // What the book page needs around the book itself, so the whole page fits
  // the window without scrolling: a gap above and below it, and the page
  // arrows either side of it. These match "The book page" in style.css.
  const BOOK_SPACE_ABOVE = 14;
  const BOOK_SPACE_BELOW = 14;
  const BOOK_ARROWS_WIDTH = 120;
  const BOOK_MIN_HEIGHT = 380;   // below this the window scrolls rather than the pages becoming unreadable
  const BOOK_FOLIO_HEIGHT = 26;
  // Room at the top of every numbered page for a line in the chapter's
  // colour with the chapter's name under it, so a page says where it is.
  const BOOK_HEAD_HEIGHT = 24;
  // One colour per chapter, in the order the chapters are arranged; they
  // go round again if there are more chapters than colours.
  const CHAPTER_COLORS = ['#7a2e2e', '#2f5d50', '#2c4a6e', '#8a5a1c', '#5b3a6b',
    '#a2472b', '#2f6b7a', '#66692a', '#8a3f5c', '#4f4f4f'];
  const chapterColor = (index) => CHAPTER_COLORS[index % CHAPTER_COLORS.length];
  const NEUTRAL_HEAD = '#9a8a6a';   // reference pages and the album
  const FLIP_MS = 600;
  const book = {
    leaves: [],       // [{ html, recipeId }] in book order, one per recipe's own leaves; blank filler leaves have recipeId: null
    recipeStart: {},  // recipeId -> index into leaves where that recipe begins
    chapterStart: {}, // category name -> index into leaves where its chapter begins
    pagesPerView: 2,
    leafWidth: 0,
    availHeight: 0,
    gap: BOOK_GAP,
    totalViews: 1,
    currentView: 0
  };

  function isMobileBook() {
    return window.matchMedia('(max-width: 760px)').matches;
  }

  function buildRecipeBlocks(r) {
    // The title, with the two ways of using the recipe beside it: printing
    // it, and cooking from it.
    const blocks = [{
      html: `<h2 class="page-heading recipe-heading"><span>${escapeHtml(r.title)}</span><span class="recipe-uses">`
        + `<button type="button" class="cook-link" data-print="${escapeHtml(r.id)}" title="Print this recipe">🖨 Print</button>`
        + `<button type="button" class="cook-link" data-cook="${escapeHtml(r.id)}" title="This recipe one step at a time in large print, with timers, for cooking from">🍳 Cook</button>`
        + '</span></h2>',
      heading: true
    }];

    const metaParts = [];
    if (r.prep) metaParts.push(`Prep: ${r.prep}`);
    if (r.cook) metaParts.push(`Cook: ${r.cook}`);
    if (r.servings) metaParts.push(`Serves: ${r.servings}`);
    // The way to change the recipe: a pen in a box, like the album's, at
    // the right-hand end of its details line, that only shows while you're
    // pointing at the page. (Deleting is done from there too.) It comes
    // first so that it floats to the right of the line's first row.
    const edit = `<button type="button" class="edit-box" data-edit="${escapeHtml(r.id)}" title="Edit this recipe (or delete it)" aria-label="Edit this recipe">✎</button>`;
    blocks.push({ html: `<p class="recipe-meta"><span class="edit-wrap">${edit}</span>${escapeHtml(metaParts.join('   ·   '))}</p>` });

    if (r.tags && r.tags.length) {
      blocks.push({ html: `<div class="recipe-tags">${r.tags.map(t => `<span class="tag-pill">${escapeHtml(t)}</span>`).join('')}</div>` });
    }

    if (r.image) {
      blocks.push({ html: `<img class="recipe-photo" src="${escapeHtml(r.image)}" alt="" data-photo-of="${escapeHtml(r.id)}">` });
    }

    blocks.push({ html: `<h3 class="section-label">Ingredients</h3>`, heading: true });
    (r.ingredients || []).forEach(i => {
      blocks.push({ html: `<ul class="ingredient-list" style="margin:0"><li>${renderRichText(i)}</li></ul>` });
    });

    blocks.push({ html: `<h3 class="section-label">Instructions</h3>`, heading: true });
    (r.instructions || []).forEach((i, idx) => {
      blocks.push({ html: `<ol class="instruction-list" style="margin:0" start="${idx + 1}"><li>${renderRichText(i)}</li></ol>` });
    });

    if (r.notes) {
      blocks.push({ html: `<h3 class="section-label">Notes</h3>`, heading: true });
      blocks.push({ html: `<p class="recipe-notes">${renderRichText(r.notes)}</p>` });
    }
    if (r.source) {
      blocks.push({ html: `<h3 class="section-label">Source</h3>`, heading: true });
      blocks.push({ html: `<p class="recipe-source">${escapeHtml(r.source)}</p>` });
    }
    return blocks;
  }

  // Packs blocks onto pages by measuring, and reports which blocks landed on
  // which page as groups of indices. Knowing the grouping (not just the HTML)
  // lets Contents fix its page breaks first and fill in page numbers later.
  function packBlockIndexGroups(blocks, leafWidth, availHeight) {
    const measurer = document.createElement('div');
    // overflow:hidden, matching the real page, so this measures the same box.
    // A page establishes a block formatting context; with overflow:visible the
    // last block's bottom margin collapsed out of the measurement and was then
    // contained when painted, so a page could come out taller than measured.
    measurer.style.cssText = `position:fixed; visibility:hidden; pointer-events:none; top:-9999px; left:-9999px; width:${leafWidth}px; height:auto; overflow:hidden;`;
    measurer.className = 'book-leaf-slot';
    document.body.appendChild(measurer);

    const leaves = [];
    let current = [];
    // The measuring page holds exactly the blocks in `current`. Each new
    // block is added to what's there rather than the page being written out
    // again from the top, which is the same page for a fraction of the work.
    const refill = () => { measurer.innerHTML = current.map(j => forMeasuring(blocks[j].html)).join(''); };

    blocks.forEach((block, i) => {
      current.push(i);
      measurer.insertAdjacentHTML('beforeend', forMeasuring(block.html));
      if (measurer.scrollHeight > availHeight) {
        current.pop();
        if (current.length === 0) {
          leaves.push([i]);
          refill();
          return;
        }
        const deferred = [i];
        while (current.length && blocks[current[current.length - 1]].heading) {
          deferred.unshift(current.pop());
        }
        if (current.length === 0) current.push(deferred.shift());
        leaves.push(current);
        current = deferred;
        refill();
      }
    });
    if (current.length) leaves.push(current);

    document.body.removeChild(measurer);
    return leaves.length ? leaves : [[]];
  }

  function packBlocksIntoLeaves(blocks, leafWidth, availHeight) {
    return packBlockIndexGroups(blocks, leafWidth, availHeight)
      .map(group => group.map(i => blocks[i].html).join(''));
  }

  // Real book pages are noticeably taller than wide. Rather than stretching
  // leaves to fill whatever horizontal space is available (which produced
  // squat, un-book-like pages), pick dimensions from a fixed page aspect
  // ratio driven by viewport height, and only fall back to shrinking by
  // width when the container is too narrow to fit that at full size.
  const PAGE_ASPECT = 0.7; // width / height of a single page

  function getBookDimensions() {
    const pagesPerView = isMobileBook() ? 1 : 2;
    const padX = isMobileBook() ? BOOK_PAD_X_MOBILE : BOOK_PAD_X;
    const padY = isMobileBook() ? BOOK_PAD_Y_MOBILE : BOOK_PAD_Y;
    const gap = BOOK_GAP;
    const mobile = isMobileBook();
    // On a phone-sized window the arrows go under the page instead of beside it.
    const holder = $('#book');
    const holderStyle = getComputedStyle(holder);
    const containerWidth = holder.clientWidth - parseFloat(holderStyle.paddingLeft) - parseFloat(holderStyle.paddingRight)
      - (mobile ? 0 : BOOK_ARROWS_WIDTH);

    // The book is as tall as the window allows once the space around it is
    // taken off, so the page arrows and the buttons are always in view.
    // Full screen has no gap at the top and no upper limit; the web version,
    // in a window of its own, has no upper limit either.
    const fullscreen = !!document.fullscreenElement;
    const tallest = fullscreen || document.documentElement.classList.contains('web-version') ? Infinity : 920;
    const around = (fullscreen ? 0 : BOOK_SPACE_ABOVE) + BOOK_SPACE_BELOW;
    let totalHeight = mobile
      ? Math.max(560, Math.min(920, window.innerHeight * 0.82))
      : Math.max(BOOK_MIN_HEIGHT, Math.min(tallest, window.innerHeight - around));
    let availHeight = totalHeight - padY * 2;
    let leafWidth = availHeight * PAGE_ASPECT;
    let availWidth = leafWidth * pagesPerView + gap * (pagesPerView - 1);
    let totalWidth = availWidth + padX * 2;

    if (totalWidth > containerWidth) {
      totalWidth = containerWidth;
      availWidth = totalWidth - padX * 2;
      leafWidth = (availWidth - gap * (pagesPerView - 1)) / pagesPerView;
      availHeight = leafWidth / PAGE_ASPECT;
      totalHeight = availHeight + padY * 2;
    }

    return { pagesPerView, padX, padY, gap, totalWidth, totalHeight, availWidth, availHeight, leafWidth };
  }

  // Up to four pictures for a chapter's title page: photographs from the
  // album of recipes in the chapter (newest first), then those recipes' own
  // photos.
  function chapterPhotos(inChapter) {
    const ids = new Set(inChapter.map(r => r.id));
    const found = [];
    const take = (src) => { if (src && !found.includes(src) && found.length < 4) found.push(src); };
    album.filter(p => ids.has(p.recipeId))
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
      .forEach(p => (p.images || []).forEach(im => take(im.src)));
    inChapter.forEach(r => take(r.image));
    return found;
  }

  // A whole page announcing a chapter. It's a fixed page rather than one
  // that's measured and packed, so everything on it has a set size: the
  // pictures are cropped to tiles, and without any it lists the recipes.
  function buildChapterPageHtml(cat, inChapter, color) {
    const photos = chapterPhotos(inChapter);
    const n = inChapter.length;
    const titles = inChapter.slice(0, 12).map(r => `<span>${escapeHtml(r.title)}</span>`).join('')
      + (n > 12 ? `<span>and ${n - 12} more</span>` : '');
    return `<div class="chapter-page" style="--chapter:${color}">
      <div class="chapter-page-top">
        <span class="chapter-page-rule"></span>
        <h2 class="chapter-page-title">${escapeHtml(cat)}</h2>
        <p class="chapter-page-count">${n} recipe${n === 1 ? '' : 's'}</p>
        <span class="chapter-page-rule"></span>
      </div>
      ${photos.length
    ? `<div class="chapter-page-photos count-${photos.length}">${photos.map((src, i) => `<img class="chapter-photo" src="${escapeHtml(src)}" data-chapter-photo="${i}" alt="">`).join('')}</div>`
    : `<div class="chapter-page-titles">${titles}</div>`}
    </div>`;
  }

  // The book's name is also what the browser tab is called.
  function applyCoverTitle() {
    document.title = cover.title;
  }

  // ---- Front cover wording (Settings) ----
  function openCoverForm() {
    $('#f-cover-title').value = cover.title;
    $('#f-cover-subtitle').value = cover.subtitle;
    showPage('page-cover');
    $('#f-cover-title').focus();
  }

  function saveCoverForm() {
    cover = cleanCover({ title: $('#f-cover-title').value, subtitle: $('#f-cover-subtitle').value });
    applyCoverTitle();
    bumpStamp();
    storeBook();
    writeBackup();
    // Straight to the cover, to see it.
    clearXrefTrail();
    showPage('page-book');
    rebuildBook();
    jumpToLeaf(0);
    toast('Cover updated.');
  }

  // ---- Category suggestions ----
  // The chapters you already have, offered under the Category box as you
  // type. Drawn by the app rather than left to the browser's own list, so
  // it looks like the rest of the book.
  function wireCategorySuggest() {
    const input = $('#f-category');
    const list = $('#category-suggest');
    let active = -1;
    let typed = false;   // until you type, every chapter is offered

    const matches = () => {
      const q = typed ? input.value.trim().toLowerCase() : '';
      return getCategories().map(([cat]) => cat)
        .filter(cat => cat !== 'Uncategorized' && cat.toLowerCase().includes(q));
    };
    const close = () => { list.hidden = true; active = -1; };
    const render = () => {
      const found = matches();
      if (!found.length) return close();
      active = Math.min(active, found.length - 1);
      list.innerHTML = found.map((cat, i) =>
        `<span class="suggest-option${i === active ? ' active' : ''}" role="option" data-suggest="${escapeHtml(cat)}">${escapeHtml(cat)}</span>`).join('');
      list.hidden = false;
    };
    const choose = (cat) => { input.value = cat; typed = false; close(); };

    input.addEventListener('focus', () => { typed = false; active = -1; render(); });
    input.addEventListener('input', () => { typed = true; active = -1; render(); });
    input.addEventListener('blur', close);
    input.addEventListener('keydown', (e) => {
      if (list.hidden) return;
      const found = matches();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        active = (active + (e.key === 'ArrowDown' ? 1 : found.length - 1) + (active < 0 && e.key === 'ArrowUp' ? 1 : 0)) % found.length;
        render();
      } else if (e.key === 'Enter' && active >= 0) {
        e.preventDefault();
        choose(found[active]);
      } else if (e.key === 'Escape') {
        // Shut the list only; without this the form's own Escape would
        // cancel the whole recipe.
        e.stopPropagation();
        close();
      }
    });
    // mousedown, not click: it comes before the box loses focus, which
    // would otherwise close the list from under the pointer.
    list.addEventListener('mousedown', (e) => {
      const option = e.target.closest('[data-suggest]');
      if (!option) return;
      e.preventDefault();
      choose(option.dataset.suggest);
    });
  }

  function wireCoverForm() {
    $('#btn-cover').onclick = openCoverForm;
    $('#btn-cover-cancel').onclick = () => showPage('page-book');
    $('#cover-form').addEventListener('submit', (e) => { e.preventDefault(); saveCoverForm(); });
  }

  function buildCoverHtml() {
    const n = recipes.length;
    const countText = n === 0
      ? 'No recipes yet — turn the page to add your first one.'
      : `${n} recipe${n === 1 ? '' : 's'} inside`;
    return `<div class="cover-page">
      <div class="cover-page-ornament">❧</div>
      <h1 class="cover-page-title">${escapeHtml(cover.title)}</h1>
      ${cover.subtitle ? `<p class="cover-page-subtitle">${escapeHtml(cover.subtitle)}</p>` : ''}
      <div class="cover-page-ornament">❧</div>
      <p class="cover-page-count">${escapeHtml(countText)}</p>
    </div>`;
  }

  // ---- Common conversions ----
  // A fixed reference page after the last recipe, for recipes from elsewhere
  // that measure in pounds, ounces and cups — the book's own are in metric.
  // Figures are the usual kitchen roundings, not exact equivalents.
  const CONVERSIONS = [
    { title: 'Weight', rows: [
      ['½ oz', '15 g'], ['1 oz', '30 g'], ['2 oz', '55 g'], ['4 oz (¼ lb)', '115 g'],
      ['8 oz (½ lb)', '225 g'], ['12 oz (¾ lb)', '340 g'], ['1 lb', '450 g'], ['2 lb', '900 g']
    ] },
    { title: 'Volume', rows: [
      ['1 teaspoon', '5 ml'], ['1 tablespoon', '15 ml'], ['1 fl oz', '30 ml'], ['¼ cup', '60 ml'],
      ['⅓ cup', '80 ml'], ['½ cup', '120 ml'], ['1 cup', '240 ml'],
      ['1 US pint (2 cups)', '475 ml'], ['1 UK pint', '570 ml']
    ] },
    { title: 'Oven', head: ['°C', 'Fan °C', '°F', 'Gas mark'], rows: [
      ['140', '120', '275', '1'], ['150', '130', '300', '2'], ['160', '140', '325', '3'],
      ['180', '160', '350', '4'], ['190', '170', '375', '5'], ['200', '180', '400', '6'],
      ['220', '200', '425', '7'], ['230', '210', '450', '8']
    ] },
    { title: 'One cup of…', rows: [
      ['Flour', '125 g'], ['Caster or granulated sugar', '200 g'], ['Brown sugar, packed', '220 g'],
      ['Icing sugar', '120 g'], ['Butter (2 US sticks)', '225 g'], ['Rice, uncooked', '185 g'],
      ['Rolled oats', '90 g'], ['Honey or syrup', '340 g'], ['Nuts, whole', '145 g'],
      ['Cheese, grated', '110 g']
    ] },
    // Its own heading, as it's a different subject from the conversions it
    // follows. Figures are the usual food-safety and doneness temperatures;
    // `mark` lets Contents find which page it landed on.
    { heading: 'Meat Temperatures', mark: 'meat', title: 'Cooked when the middle reaches',
      head: ['', '°C', '°F'], columns: 'conv-temps', rows: [
        ['Beef or lamb, rare', '52', '125'], ['Beef or lamb, medium-rare', '57', '135'],
        ['Beef or lamb, medium', '63', '145'], ['Beef or lamb, well done', '71', '160'],
        ['Pork chops and joints', '63', '145'], ['Mince, burgers and sausages', '71', '160'],
        ['Chicken, turkey and duck', '75', '165'], ['Fish', '63', '145'],
        ['Leftovers, reheated', '75', '165']
      ],
      note: 'Take it at the thickest part, away from any bone, and let joints rest before carving. '
        + 'The pinker figures are for whole cuts only: anything minced, and all poultry, needs its full temperature right through.' }
  ];

  // Each table is one block, heading included, so a table is never split
  // across a page or parted from its title.
  // Every row is its own block (a one-row table), so a table flows down the
  // page and over onto the next like a list of ingredients does, instead of
  // each table needing to fit whole. Headings stay with the row after them.
  function buildConversionBlocks() {
    const cells = (row, tag) => row.map(c => `<${tag}>${escapeHtml(c)}</${tag}>`).join('');
    const blocks = [{ html: '<h2 class="page-heading">Common Conversions</h2>', heading: true }];
    CONVERSIONS.forEach(sec => {
      const cls = `conv-table${sec.head ? ' ' + (sec.columns || 'conv-grid') : ''}`;
      const mark = sec.mark ? ` data-ref="${sec.mark}"` : '';
      if (sec.heading) blocks.push({ html: `<h2 class="page-heading conv-heading"${mark}>${escapeHtml(sec.heading)}</h2>`, heading: true });
      blocks.push({ html: `<h3 class="section-label conv-label"${sec.heading ? '' : mark}>${escapeHtml(sec.title)}</h3>`, heading: true });
      if (sec.head) {
        // A table with column headings stays in one piece: split over a
        // page, the rows that carried over would have no headings above them.
        blocks.push({ html: `<table class="${cls}"><thead><tr>${cells(sec.head, 'th')}</tr></thead><tbody>${sec.rows.map(r => `<tr>${cells(r, 'td')}</tr>`).join('')}</tbody></table>` });
      } else {
        sec.rows.forEach(r => blocks.push({ html: `<table class="${cls}"><tbody><tr>${cells(r, 'td')}</tr></tbody></table>` }));
      }
      if (sec.note) blocks.push({ html: `<p class="conv-note">${escapeHtml(sec.note)}</p>` });
    });
    return blocks;
  }

  function openMeatTemperatures() {
    showPage('page-book');
    ensureBookLaidOut();
    jumpToLeaf(book.meatStart || book.referenceStart || 0);
  }

  function openConversions() {
    showPage('page-book');
    ensureBookLaidOut();
    jumpToLeaf(book.referenceStart || 0);
  }

  // ---- Contents ----
  // Two runs of blocks: the heading and category list (left), and the list of
  // recipes (right, onwards). Each flows onto as many pages as it needs, so a
  // long list continues over the page rather than being cut off at the foot.
  //
  // Recipe page numbers are counted from after Contents, so Contents growing
  // never moves them. `withNumbers` is false while the book is still being
  // laid out — the numbers don't exist yet — and a row is one line either
  // way, so the page breaks come out the same with or without them.

  function tocLeftBlocks(totalPages) {
    const cats = getCategories();
    const chip = (value, label, count, active) =>
      `<button type="button" class="category-chip${active ? ' active' : ''}" data-category="${escapeHtml(value)}"><span>${escapeHtml(label)}</span><span class="count">${count}</span></button>`;
    const blocks = [{ html: '<h2 class="page-heading">Contents</h2>', heading: true }];
    // A new, empty book has nothing to count or filter yet.
    if (!recipes.length) return blocks;
    blocks.push({ html: chip('', 'All recipes', recipes.length, currentCategory === null) });
    cats.forEach(([cat, count]) => blocks.push({ html: chip(cat, cat, count, currentCategory === cat) }));
    // How long they take, from their prep and cook times. Only offered once
    // some recipes have a time to go by.
    const timed = recipes.map(recipeMinutes).filter(m => m != null);
    if (timed.length) {
      const timeChip = (mins, label, count) =>
        `<button type="button" class="category-chip time-chip${currentMaxMinutes === mins ? ' active' : ''}" data-max-minutes="${mins == null ? '' : mins}"><span>${label}</span>${count == null ? '' : `<span class="count">${count}</span>`}</button>`;
      blocks.push({ html: '<h3 class="toc-chapter toc-time-head">Time to make</h3>', heading: true });
      blocks.push({ html: timeChip(null, 'Any time', null) });
      TIME_FILTERS.forEach(mins => blocks.push({ html: timeChip(mins, `⏱ ${timeLabel(mins)}`, timed.filter(m => m <= mins).length) }));
    }
    const pages = totalPages || 0;
    blocks.push({ html: `<div class="toc-stats">${recipes.length} recipe${recipes.length === 1 ? '' : 's'} across ${cats.length} categor${cats.length === 1 ? 'y' : 'ies'} · ${pages} page${pages === 1 ? '' : 's'}.</div>` });
    return blocks;
  }

  function tocRow(attrs, title, page) {
    return `<div class="recipe-row" ${attrs}><span class="recipe-row-title">${escapeHtml(title)}</span><span class="recipe-row-leader"></span><span class="recipe-row-page">${page || ''}</span></div>`;
  }

  function tocListBlocks(withNumbers) {
    const searchEl = $('#search-input');
    const q = searchEl ? searchEl.value.trim() : '';
    const pageOf = (leafIdx) => {
      if (!withNumbers || leafIdx == null) return '';
      const leaf = book.leaves[leafIdx];
      return leaf && leaf.pageNumber ? leaf.pageNumber : '';
    };
    const blocks = [];
    let shown = 0;

    getCategories().forEach(([cat], chapterIndex) => {
      if (currentCategory !== null && cat !== currentCategory) return;
      const list = recipes
        .filter(r => (r.category || 'Uncategorized') === cat)
        .filter(r => matchesSearch(r, q))
        .filter(quickEnough)
        .sort((a, b) => a.title.localeCompare(b.title));
      if (!list.length) return;
      shown += list.length;
      blocks.push({ html: `<h3 class="toc-chapter toc-chapter-link" data-goto-chapter="${escapeHtml(cat)}" title="Go to this chapter"><span class="toc-swatch" style="background:${chapterColor(chapterIndex)}"></span>${escapeHtml(cat)}</h3>`, heading: true });
      list.forEach(r => blocks.push({
        html: tocRow(`data-recipe-id="${escapeHtml(r.id)}"`, r.title, pageOf(book.recipeStart[r.id]))
      }));
    });

    // An empty book offers to start it, and still lists the pages it does have.
    if (!recipes.length && !q) {
      blocks.push({ html: '<p class="empty-msg toc-empty">No recipes yet.</p>' });
      blocks.push({ html: '<p class="toc-first"><button type="button" class="cook-link" data-new-recipe>＋ Add your first recipe</button></p>' });
    } else if (!shown) {
      const quick = currentMaxMinutes != null ? ` taking ${timeLabel(currentMaxMinutes)}` : '';
      return [{ html: `<p class="empty-msg">${q ? `No recipes${quick} match "${escapeHtml(q)}".` : (quick ? `No recipes here${quick}. Only recipes with a prep or cook time are counted.` : 'No recipes here yet.')}</p>` }];
    }
    // Listed last, as it sits in the book. Hidden while filtering or
    // searching, since neither applies to photographs.
    if (currentCategory === null && !q && currentMaxMinutes == null) {
      blocks.push({ html: '<h3 class="toc-chapter">Reference</h3>', heading: true });
      blocks.push({ html: tocRow('data-goto-reference="1"', 'Common conversions', pageOf(book.referenceStart)) });
      blocks.push({ html: tocRow('data-goto-meat="1"', 'Meat temperatures', pageOf(book.meatStart)) });
      blocks.push({ html: '<h3 class="toc-chapter">Photographs</h3>', heading: true });
      blocks.push({ html: tocRow('data-goto-album="1"', 'The album', pageOf(book.albumStart)) });
    }
    return blocks;
  }

  // Contents is asked for constantly — every layout, every search keystroke,
  // every return to it — and is usually exactly what it was last time. Its
  // page breaks are remembered by content, for the last few distinct lists
  // (so clearing a search goes straight back to the full list).
  const tocPackMemo = new Map();
  const TOC_PACK_MEMO_MAX = 12;
  function packContents(blocks) {
    const key = `${getFontScale()}|${book.leafWidth}|${book.availHeight}|${blocks.map(b => (b.heading ? '#' : '') + b.html).join('')}`;
    let groups = tocPackMemo.get(key);
    if (groups) tocPackMemo.delete(key);   // put back below, as the most recent
    else groups = packBlockIndexGroups(blocks, book.leafWidth, book.availHeight);
    tocPackMemo.set(key, groups);
    if (tocPackMemo.size > TOC_PACK_MEMO_MAX) tocPackMemo.delete(tocPackMemo.keys().next().value);
    return groups;
  }

  function tocSplit() {
    return { left: packContents(tocLeftBlocks(0)), list: packContents(tocListBlocks(false)) };
  }

  // Paint Contents into the pages reserved for it, keeping the page breaks
  // decided when the book was laid out.
  function fillTocLeaves(split) {
    const left = tocLeftBlocks(book.totalPages);
    const list = tocListBlocks(true);
    const html = (blocks, group) => group.map(i => blocks[i].html).join('');
    split.left.forEach((g, n) => { book.leaves[book.tocStart + n].html = html(left, g); });
    split.list.forEach((g, n) => { book.leaves[book.tocStart + split.left.length + n].html = html(list, g); });
  }

  // Paginated pages, keyed by recipe markup + page size. Rebuilt into a
  // fresh map each time so entries for recipes that were edited, deleted, or
  // laid out at an old window size fall away instead of accumulating.
  let leafCache = new Map();
  let rebuildDepth = 0;
  // Laying out can move the pages the references point at, so it may take a
  // couple of passes to settle. Bounded, and cheap — the cache means only the
  // pages whose text actually changed are measured again.
  const MAX_XREF_PASSES = 3;

  // What the layout depends on: the size of the page, the size of the text,
  // and the contents of the book. Every change to the contents moves
  // localStamp (see bumpStamp), so that stands for all of it.
  function layoutSignature() {
    const dims = getBookDimensions();
    return [dims.pagesPerView, dims.leafWidth, dims.availHeight, getFontScale(), localStamp, recipes.length, album.length].join('|');
  }

  // For going to a page (a recipe, the album, a reference page) rather than
  // after a change: lays the book out only if it isn't already laid out for
  // what's there now. Opening a recipe used to redo the whole book each time.
  function ensureBookLaidOut() {
    if (book.leaves.length && book.signature === layoutSignature()) return true;
    return rebuildBook();
  }

  function rebuildBook() {
    const dims = getBookDimensions();
    if (dims.availWidth <= 0 || dims.availHeight <= 0) return false;

    // Cross-references print the page their target sits on, read from the
    // layout as it stands now. Note where those pages are before rebuilding
    // so we can tell whether this rebuild moved any of them.
    // Freeze the page numbers the references will print, then lay the book
    // out against those, so what gets measured is what gets painted.
    const usesXrefs = anyXrefs();
    const pagesBefore = usesXrefs ? snapshotXrefPages() : null;
    if (usesXrefs) xrefPages = pagesBefore;

    const prevLeafCache = leafCache;
    const nextLeafCache = new Map();

    book.pagesPerView = dims.pagesPerView;
    book.padX = dims.padX;
    book.padY = dims.padY;
    book.gap = dims.gap;
    book.leafWidth = dims.leafWidth;
    book.availHeight = dims.availHeight;
    book.contentHeight = dims.availHeight - BOOK_FOLIO_HEIGHT - BOOK_HEAD_HEIGHT;
    book.totalWidth = dims.totalWidth;
    book.totalHeight = dims.totalHeight;

    book.recipeStart = {};

    // The cover is shown alone — a real cover isn't paired with a facing
    // page — so it's kept out of the normal left/right pairing entirely and
    // handled by the solo-view mapping (viewToLeftLeaf/leafToView) below.
    // Everything from Contents onward pairs up in its own 0-based sequence
    // (rest[0]+rest[1], rest[2]+rest[3], ...) so the "insert a blank to
    // keep pairs aligned" checks aren't thrown off by the cover occupying
    // an odd absolute slot.
    const rest = [];

    // Contents — as many pages as its lists need. The page breaks are fixed
    // here; the text (which quotes page numbers) is painted in once the
    // numbers exist, further down.
    const split = tocSplit();
    const tocStartRel = rest.length;
    split.left.forEach(() => rest.push({ type: 'toc', html: '' }));
    split.list.forEach(() => rest.push({ type: 'toc', html: '' }));
    // Page 1 is the first chapter's title page; known once that's placed.
    let firstNumberedRel = null;

    // Recipes, grouped into chapters. Categories run in the order set on the
    // Categories page; within a chapter, recipes are alphabetical by title.
    // Each chapter opens with a title page of its own, always on the right
    // (with a blank left-hand page before it if that's what it takes), and
    // its first recipe starts overleaf. After that a recipe starts on
    // whichever page comes next, so one that ends on a left-hand page isn't
    // followed by a blank.
    book.chapterStart = {};
    getCategories().forEach(([cat], chapterIndex) => {
      const inChapter = recipes
        .filter(r => (r.category || 'Uncategorized') === cat)
        .sort((a, b) => a.title.localeCompare(b.title));
      if (!inChapter.length) return;
      const color = chapterColor(chapterIndex);

      if (book.pagesPerView === 2 && rest.length % 2 === 0) rest.push({ type: 'blank', html: '' });
      if (firstNumberedRel == null) firstNumberedRel = rest.length;
      book.chapterStart[cat] = 1 + rest.length;
      rest.push({ type: 'chapter', html: buildChapterPageHtml(cat, inChapter, color), section: cat, color });

      inChapter.forEach((r) => {
        book.recipeStart[r.id] = 1 + rest.length;
        const blocks = buildRecipeBlocks(r);

        // Packing means measuring rendered text block by block, which is by
        // far the most expensive thing the app does. The result depends only
        // on this recipe's own markup and the size of the page it's being
        // poured into, so key on exactly that and don't redo the work when
        // neither has changed — a search keystroke or a filter click would
        // otherwise re-measure the entire cookbook.
        // The text size belongs in the key: it changes how tall every line
        // renders without changing the page's dimensions, so without it a size
        // change reused page breaks measured at the old size and clipped the
        // overflow off the bottom of the page.
        const key = `${getFontScale()}|${book.leafWidth}|${book.contentHeight}|${blocks.map(b => b.html).join('')}`;
        let leafHtmls = prevLeafCache.get(key);
        if (!leafHtmls) leafHtmls = packBlocksIntoLeaves(blocks, book.leafWidth, book.contentHeight);
        nextLeafCache.set(key, leafHtmls);

        leafHtmls.forEach(h => rest.push({ type: 'recipe', html: h, recipeId: r.id, section: cat, color }));
      });
    });

    // Conversions follow the last recipe. Cached like a recipe's pages: the
    // tables never change, so they're only measured again at a new page size.
    if (book.pagesPerView === 2 && rest.length % 2 === 1) rest.push({ type: 'blank', html: '' });
    if (firstNumberedRel == null) firstNumberedRel = rest.length; // a book with no recipes yet
    book.referenceStart = 1 + rest.length;
    const convBlocks = buildConversionBlocks();
    const convKey = `${getFontScale()}|${book.leafWidth}|${book.contentHeight}|${convBlocks.map(b => b.html).join('')}`;
    const convLeaves = prevLeafCache.get(convKey) || packBlocksIntoLeaves(convBlocks, book.leafWidth, book.contentHeight);
    nextLeafCache.set(convKey, convLeaves);
    const meatLeaf = convLeaves.findIndex(h => h.includes('data-ref="meat"'));
    book.meatStart = book.referenceStart + Math.max(0, meatLeaf);
    convLeaves.forEach(h => rest.push({ type: 'reference', html: h, section: 'Reference', color: NEUTRAL_HEAD }));

    // The album closes the book. Packed with the same measure-and-fit
    // routine, so a photo and its caption never straddle a page.
    if (book.pagesPerView === 2 && rest.length % 2 === 1) rest.push({ type: 'blank', html: '' });
    book.albumStart = 1 + rest.length;
    const albumBlocks = buildAlbumBlocks(book.contentHeight, book.leafWidth, prevLeafCache, nextLeafCache);
    const albumKey = `album|${getFontScale()}|${book.leafWidth}|${book.contentHeight}|${albumBlocks.map(b => b.html).join('')}`;
    const albumLeaves = prevLeafCache.get(albumKey) || packBlocksIntoLeaves(albumBlocks, book.leafWidth, book.contentHeight);
    nextLeafCache.set(albumKey, albumLeaves);
    albumLeaves.forEach(h => rest.push({ type: 'album', html: h, section: 'Photographs', color: NEUTRAL_HEAD }));

    book.leaves = [{ type: 'cover', html: buildCoverHtml() }, ...rest];
    book.tocStart = 1 + tocStartRel;
    book.contentsLeftIdx = book.tocStart; // where "Contents" jumps to
    book.tocSplit = split;

    // Page numbers start at 1 from the first recipe leaf — cover and
    // contents are front matter and stay unnumbered, like most real books.
    let counter = 1;
    for (let i = 1 + firstNumberedRel; i < book.leaves.length; i++) {
      book.leaves[i].pageNumber = counter++;
    }
    book.totalPages = counter - 1;

    fillTocLeaves(split);

    // View 0 is the cover alone; every view after that holds a normal pair
    // starting from leaf 1.
    const pairCount = book.leaves.length - 1;
    book.totalViews = 1 + (book.pagesPerView === 1 ? pairCount : Math.max(1, Math.ceil(pairCount / 2)));
    leafCache = nextLeafCache;

    // Laying the book out can move the very pages the cross-references point
    // at (adding a recipe shifts everything after it). If that happened, lay
    // it out again with the corrected numbers. Bounded by MAX_XREF_PASSES so
    // it can't spiral, and cheap because the cache means only the pages whose
    // text actually changed get measured again.
    if (usesXrefs && rebuildDepth < MAX_XREF_PASSES - 1
        && xrefPagesKey(snapshotXrefPages()) !== xrefPagesKey(pagesBefore)) {
      rebuildDepth++;
      try { rebuildBook(); } finally { rebuildDepth--; }
    }
    if (rebuildDepth === 0) book.signature = layoutSignature();
    return true;
  }

  // Searching and filtering change only what Contents lists — never how a
  // recipe is paginated or numbered. If the new list still takes the same
  // number of pages it's simply repainted; if it needs more or fewer, this
  // reports false and the caller lays the book out again (cheap, since every
  // recipe's pages come from the cache).
  function refreshContentsLeaves() {
    if (!book.leaves.length || !book.tocSplit) return false;
    const split = tocSplit();
    if (split.left.length !== book.tocSplit.left.length
        || split.list.length !== book.tocSplit.list.length) return false;
    book.tocSplit = split;
    fillTocLeaves(split);
    return true;
  }

  function leafHtmlWithFolio(leaf) {
    if (!leaf) return '';
    const showFolio = leaf.type === 'recipe' || leaf.type === 'album' || leaf.type === 'reference';
    // Only numbered recipe pages need room reserved for a footer — cover,
    // Contents, and blanks get the full page height so e.g. the cover's
    // leather art isn't cut short by an empty printed-number gutter.
    const contentH = leaf.type === 'cover'
      ? book.totalHeight // cover runs the full height of the book board
      : (showFolio ? book.contentHeight : book.availHeight);
    // The same pages carry the running head: which chapter this is.
    // A recipe's first page has Print and Cook beside its title, reaching up
    // into the running head's space (see .recipe-uses in style.css).
    const startsRecipe = leaf.type === 'recipe' && String(leaf.html).startsWith('<h2 class="page-heading recipe-heading"');
    const head = showFolio
      ? `<div class="book-head${startsRecipe ? ' with-uses' : ''}" style="height:${BOOK_HEAD_HEIGHT}px; --chapter:${leaf.color || NEUTRAL_HEAD}"><span>${escapeHtml(leaf.section || '')}</span></div>`
      : '';
    return `${head}<div class="book-leaf-content${startsRecipe ? ' recipe-start' : ''}" style="height:${contentH}px">${leaf.html}</div><div class="book-folio">${showFolio ? leaf.pageNumber : ''}</div>`;
  }

  // View 0 always shows the cover alone (a real cover isn't paired with a
  // facing page). On mobile every view is a single leaf already. Every
  // other desktop view holds a normal left/right pair starting at leaf 1.
  function isSoloView(viewIndex) {
    return book.pagesPerView === 1 || viewIndex === 0;
  }
  function viewToLeftLeaf(viewIndex) {
    if (book.pagesPerView === 1) return viewIndex;
    if (viewIndex === 0) return 0;
    return 1 + (viewIndex - 1) * 2;
  }
  function leafToView(leafIdx) {
    if (book.pagesPerView === 1) return leafIdx;
    if (leafIdx <= 0) return 0;
    return 1 + Math.floor((leafIdx - 1) / 2);
  }

  function positionSlots() {
    const solo = isSoloView(book.currentView);
    const viewport = $('#recipe-viewport');
    const soloWidth = book.leafWidth + book.padX * 2;
    viewport.style.width = (solo ? soloWidth : book.totalWidth) + 'px';
    viewport.style.height = book.totalHeight + 'px';
    viewport.classList.toggle('solo-view', solo);

    const left = $('#book-slot-left');
    const right = $('#book-slot-right');
    // The cover is the board of the book, not a page printed on it — it
    // runs edge to edge with no paper margin showing around it.
    const leftLeaf = leafAt(viewToLeftLeaf(book.currentView));
    const coverView = !!(leftLeaf && leftLeaf.type === 'cover');
    viewport.classList.toggle('cover-view', coverView);
    if (coverView) {
      left.style.left = '0px';
      left.style.top = '0px';
      left.style.width = soloWidth + 'px';
      left.style.height = book.totalHeight + 'px';
      right.style.display = 'none';
      return;
    }
    left.style.left = book.padX + 'px';
    left.style.top = book.padY + 'px';
    left.style.width = book.leafWidth + 'px';
    left.style.height = book.availHeight + 'px';
    if (book.pagesPerView === 2 && !solo) {
      right.style.display = '';
      right.style.left = (book.padX + book.leafWidth + book.gap) + 'px';
      right.style.top = book.padY + 'px';
      right.style.width = book.leafWidth + 'px';
      right.style.height = book.availHeight + 'px';
    } else {
      right.style.display = 'none';
    }
  }

  function leafAt(idx) {
    return book.leaves[idx] || null;
  }

  // When a spread holds two recipes, name them beside the buttons so it's
  // plain which one Edit, Print and Delete will act on. With one recipe on
  // the spread there's nothing to choose, so nothing is shown.
  function renderActionsFor(ids) {
    const el = $('#recipe-actions-for');
    if (!el) return;
    // The buttons that once needed this (Edit, Print, Delete under the book)
    // are now on each recipe's own page, so there's nothing to choose between.
    ids = [];
    el.hidden = ids.length < 2;
    el.innerHTML = ids.length < 2 ? '' : ids.map(id => {
      const r = recipes.find(x => x.id === id);
      return `<button type="button" class="for-chip${id === currentRecipeId ? ' active' : ''}" data-actions-for="${escapeHtml(id)}" aria-pressed="${id === currentRecipeId}">${escapeHtml(r ? r.title : '')}</button>`;
    }).join('');
  }

  function updateRecipeContextFromView() {
    const solo = isSoloView(book.currentView);
    const leftIdx = viewToLeftLeaf(book.currentView);
    const leftLeaf = leafAt(leftIdx);
    const rightLeaf = solo ? null : leafAt(leftIdx + 1);
    // Two recipes can share a spread: one ending on the left, the next
    // starting on the right. Edit, Print and Delete act on the one you came
    // for if it's here, otherwise the first — and renderActionsFor shows
    // which, with the other a click away.
    const here = [...new Set([leftLeaf && leftLeaf.recipeId, rightLeaf && rightLeaf.recipeId].filter(Boolean))];
    const owner = here.includes(currentRecipeId) ? currentRecipeId : (here[0] || null);
    if (owner) currentRecipeId = owner;
    renderActionsFor(here);
    const onAlbum = !!((leftLeaf && leftLeaf.type === 'album') || (rightLeaf && rightLeaf.type === 'album'));
    viewingAlbum = onAlbum;
    const bar = $('#recipe-actions-bar');
    if (bar) bar.style.display = (owner && !onAlbum) ? '' : 'none';
    const albumBar = $('#album-actions-bar');
    if (albumBar) albumBar.style.display = onAlbum ? '' : 'none';
    updateXrefBackButton();
  }

  function updateNavUI() {
    // The pages carry their own numbers, so all there is to do here is say
    // whether there's a page to turn to either way.
    $('#recipe-prev-page').disabled = book.currentView <= 0;
    $('#recipe-next-page').disabled = book.currentView >= book.totalViews - 1;
    followCover();
  }

  function renderSpreadImmediate(viewIndex) {
    book.currentView = Math.max(0, Math.min(book.totalViews - 1, viewIndex));
    positionSlots();
    const solo = isSoloView(book.currentView);
    const leftIdx = viewToLeftLeaf(book.currentView);
    $('#book-slot-left').innerHTML = leafHtmlWithFolio(leafAt(leftIdx));
    if (book.pagesPerView === 2 && !solo) {
      $('#book-slot-right').innerHTML = leafHtmlWithFolio(leafAt(leftIdx + 1));
    }
    updateRecipeContextFromView();
    updateNavUI();
  }

  let flipGen = 0;

  // Geometry of one whole visible half of the book (outer edge to spine,
  // top to bottom) — the turning leaf covers all of it, not just the
  // printed text area. The pages themselves are cream on a cream board, so
  // a leaf sized only to the text block reads as a short card floating in
  // the middle of the book rather than as the page itself turning.
  function flipHalfGeometry(solo, side, leaf) {
    const halfGap = book.gap / 2;
    const spine = book.padX + book.leafWidth + halfGap;
    const coverLeaf = !!(leaf && leaf.type === 'cover');
    const padTop = coverLeaf ? 0 : book.padY;
    if (solo) {
      const w = book.leafWidth + book.padX * 2;
      return { left: 0, width: w, padLeft: coverLeaf ? 0 : book.padX, padTop };
    }
    if (side === 'left') {
      return { left: 0, width: spine, padLeft: coverLeaf ? 0 : book.padX, padTop };
    }
    return { left: spine, width: book.totalWidth - spine, padLeft: coverLeaf ? 0 : halfGap, padTop };
  }

  // ---- The sound of a page turning ----
  // page-turn.mp3 is a seven-second recording of three turns; the book plays
  // only the first, which runs from about 0.1s to 0.6s into it. Each turn is
  // played very slightly faster or slower than the last, so several in a row
  // don't sound like one clip repeated. A preference, kept on this device.
  const SOUND_KEY = 'cookbook_page_sound';
  const SOUND_VOLUME_KEY = 'cookbook_page_sound_volume';
  const PAGE_TURN = { file: 'page-turn.mp3', from: 0.08, length: 0.6 };
  const DEFAULT_SOUND_LEVEL = 45;   // where the page-turn slider starts, out of 100
  // The timers in the cooking view have a slider of their own: someone who
  // wants silent pages still wants to hear that the rice is done.
  const TIMER_VOLUME_KEY = 'cookbook_timer_sound_volume';
  const DEFAULT_TIMER_LEVEL = 70;
  function timerSoundLevel() {
    try {
      const stored = localStorage.getItem(TIMER_VOLUME_KEY);
      const level = stored == null ? DEFAULT_TIMER_LEVEL : Number(stored);
      return level >= 0 && level <= 100 ? level : DEFAULT_TIMER_LEVEL;
    } catch (e) { return DEFAULT_TIMER_LEVEL; }
  }
  let soundBuffer = null;   // the decoded recording, once it has loaded
  let soundCtx = null;      // made on the first turn: browsers only allow sound after a click or key

  // Where the Settings slider sits, 0 to 100. There's no separate switch:
  // all the way down is off.
  function pageSoundLevel() {
    try {
      // There used to be an on/off switch as well. If it was left off, that
      // becomes the slider at nothing.
      if (localStorage.getItem(SOUND_KEY) === 'off') {
        localStorage.setItem(SOUND_VOLUME_KEY, '0');
        localStorage.removeItem(SOUND_KEY);
      }
      const stored = localStorage.getItem(SOUND_VOLUME_KEY);
      const level = stored == null ? DEFAULT_SOUND_LEVEL : Number(stored);
      return level >= 0 && level <= 100 ? level : DEFAULT_SOUND_LEVEL;
    } catch (e) { return DEFAULT_SOUND_LEVEL; }
  }

  // The slider's position squared: loudness is heard in ratios, so this
  // gives the quiet end of the slider as much travel as the loud end.
  // 100 is the recording at its own level.
  function pageSoundGain() {
    return Math.pow(pageSoundLevel() / 100, 2);
  }

  // Fetched and decoded ahead of time, so the first turn isn't late. Decoding
  // doesn't make any sound, so it doesn't need to wait for a click. If the
  // file isn't there (or the book was opened without its server) there's
  // simply no sound.
  async function loadPageSound() {
    const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (soundBuffer || !Offline) return;
    try {
      const res = await fetch(PAGE_TURN.file);
      if (!res.ok) return;
      soundBuffer = await new Offline(1, 44100, 44100).decodeAudioData(await res.arrayBuffer());
    } catch (e) { /* silent book */ }
  }

  function playPageTurn() {
    const volume = pageSoundGain();
    if (!soundBuffer || volume <= 0) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!soundCtx) soundCtx = new Ctx();
      if (soundCtx.state === 'suspended') soundCtx.resume();
      const source = soundCtx.createBufferSource();
      source.buffer = soundBuffer;
      source.playbackRate.value = 0.94 + Math.random() * 0.12;
      // Faded in and out over a few hundredths of a second, so cutting the
      // slice out of the longer recording doesn't click.
      const gain = soundCtx.createGain();
      const now = soundCtx.currentTime;
      const lasts = PAGE_TURN.length / source.playbackRate.value;
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(volume, now + 0.01);
      gain.gain.setValueAtTime(volume, now + lasts - 0.08);
      gain.gain.linearRampToValueAtTime(0.0001, now + lasts);
      source.connect(gain);
      gain.connect(soundCtx.destination);
      source.start(now, PAGE_TURN.from, PAGE_TURN.length);
    } catch (e) { /* a turn without its sound is still a turn */ }
  }

  // The slider, and the little speaker beside it: crossed out at nothing.
  function renderSoundSlider() {
    const level = pageSoundLevel();
    const slider = $('#sound-volume');
    if (slider && slider.value !== String(level)) slider.value = String(level);
    const icon = $('#sound-icon');
    if (icon) icon.textContent = level > 0 ? '🔊' : '🔇';
    const timers = timerSoundLevel();
    const timerSlider = $('#timer-volume');
    if (timerSlider && timerSlider.value !== String(timers)) timerSlider.value = String(timers);
    const timerIcon = $('#timer-sound-icon');
    if (timerIcon) timerIcon.textContent = timers > 0 ? '🔔' : '🔕';
  }

  function flipToView(newIndex) {
    newIndex = Math.max(0, Math.min(book.totalViews - 1, newIndex));
    if (newIndex === book.currentView) return;
    playPageTurn();
    const direction = newIndex > book.currentView ? 'next' : 'prev';
    const myGen = ++flipGen; // invalidates any in-flight flip's cleanup callbacks
    const half = FLIP_MS / 2;

    const flip = $('#book-flip');
    const face = $('#book-flip-face');
    const shade = flip.querySelector('.book-flip-shade');

    // Mid-turn, one half of the spread is deliberately still showing the
    // previous page: the leaf lands on that half, and only once it has
    // landed does that half catch up. Bumping flipGen just cancelled that
    // catch-up, so settle the spread onto the view the book is actually on
    // before measuring anything. Without this, turning pages quickly drew
    // the new leaf over a page two views out of date.
    if (!flip.hidden) {
      const viewport = $('#recipe-viewport');
      if (viewport) viewport.style.transitionDuration = ''; // set while closing the cover
      renderSpreadImmediate(book.currentView);
    }

    // --- The half we're leaving, measured before anything is swapped ---
    const fromSolo = isSoloView(book.currentView);
    const fromSide = (!fromSolo && direction === 'next') ? 'right' : 'left';
    const fromSlot = fromSide === 'right' ? $('#book-slot-right') : $('#book-slot-left');
    const fromLeaf = leafAt(viewToLeftLeaf(book.currentView) + (fromSide === 'right' ? 1 : 0));
    const fromGeo = flipHalfGeometry(fromSolo, fromSide, fromLeaf);
    const oldHtml = fromSlot.innerHTML;
    const fromHeight = book.totalHeight;

    // The cover is a board hinged at the binding, not a leaf that turns
    // onto a facing page, so it gets one continuous motion pivoting on its
    // left edge instead of the two-phase spine turn. Both of these are
    // known before rendering, which matters for closing (below).
    const openingCover = !!(fromLeaf && fromLeaf.type === 'cover');
    const destLeftLeaf = leafAt(viewToLeftLeaf(newIndex));
    const closingCover = !!(destLeftLeaf && destLeftLeaf.type === 'cover');

    const easing = 'cubic-bezier(.4,0,.6,1)';

    const applyHalf = (geo, height, html, origin, animName, shadeName, ms) => {
      flip.style.left = geo.left + 'px';
      flip.style.top = '0px';
      flip.style.width = geo.width + 'px';
      flip.style.height = height + 'px';
      flip.style.transformOrigin = origin;
      face.style.paddingLeft = geo.padLeft + 'px';
      face.style.paddingTop = geo.padTop + 'px';
      face.innerHTML = html;
      flip.style.animation = 'none';
      shade.style.animation = 'none';
      void flip.offsetWidth; // force reflow so the animation restarts cleanly
      flip.style.animation = `${animName} ${ms}ms ${easing} 1 forwards`;
      shade.style.animation = `${shadeName} ${ms}ms ${easing} 1 forwards`;
    };

    const finishFlip = () => {
      if (myGen !== flipGen) return; // a newer flip has already taken over
      flip.hidden = true;
      flip.style.animation = 'none';
      shade.style.animation = 'none';
    };

    flip.hidden = false;

    if (closingCover) {
      // Closing keeps the open spread on screen and lets the cover swing
      // across it, only swapping to the closed book once it lands. Painting
      // the cover underneath first (as every other turn does) showed it
      // twice: once sitting there statically, then again closing over
      // itself. The board also narrows over the same beat, so the book
      // reads as folding shut rather than snapping to a new width.
      const viewport = $('#recipe-viewport');
      const coverGeo = flipHalfGeometry(true, 'left', { type: 'cover' });
      book.currentView = newIndex; // controls should reflect where we land
      updateRecipeContextFromView();
      updateNavUI();
      viewport.style.transitionDuration = FLIP_MS + 'ms';
      viewport.style.width = coverGeo.width + 'px';
      applyHalf(coverGeo, book.totalHeight, leafHtmlWithFolio(leafAt(0)),
        'left center', 'bookFlipIn', 'bookFlipShadeOut', FLIP_MS);
      setTimeout(() => {
        if (myGen !== flipGen) return;
        viewport.style.transitionDuration = '';
        renderSpreadImmediate(newIndex);
        finishFlip();
      }, FLIP_MS);
      return;
    }

    if (openingCover) {
      // Swing the cover away to the left, uncovering the spread underneath.
      renderSpreadImmediate(newIndex);
      const coverGeo = flipHalfGeometry(true, 'left', { type: 'cover' });
      applyHalf(coverGeo, fromHeight, oldHtml, 'left center', 'bookFlipOut', 'bookFlipShadeIn', FLIP_MS);
      setTimeout(finishFlip, FLIP_MS + 60);
      return;
    }

    // --- The half it lands on ---
    // Turning forward the leaf comes to rest as the new left page; turning
    // back, as the new right page. Growing it out on the far side is what
    // reads as a page going over rather than being set back down.
    const toSolo = isSoloView(newIndex);
    const toSide = toSolo ? 'left' : (direction === 'next' ? 'left' : 'right');
    const destLeftIdx = viewToLeftLeaf(newIndex);
    const toLeaf = leafAt(destLeftIdx + (!toSolo && toSide === 'right' ? 1 : 0));
    const newHtml = leafHtmlWithFolio(toLeaf);

    // Paint only the half being vacated, so the new page is revealed as the
    // leaf lifts off it. The half being turned *onto* keeps its old page
    // until the leaf lands — painting it up front made the leaf appear to
    // turn onto an identical copy of itself already lying there.
    book.currentView = newIndex;
    positionSlots();
    const toGeo = flipHalfGeometry(toSolo, toSide, toLeaf);
    if (toSide !== 'left') {
      $('#book-slot-left').innerHTML = leafHtmlWithFolio(leafAt(destLeftIdx));
    }
    if (book.pagesPerView === 2 && !toSolo && toSide !== 'right') {
      $('#book-slot-right').innerHTML = leafHtmlWithFolio(leafAt(destLeftIdx + 1));
    }
    updateRecipeContextFromView();
    updateNavUI();

    // Each phase pivots on the spine edge of the half it occupies.
    const originFor = (solo, side) => {
      if (!solo) return side === 'right' ? 'left center' : 'right center';
      return direction === 'next' ? 'left center' : 'right center';
    };

    applyHalf(fromGeo, fromHeight, oldHtml, originFor(fromSolo, fromSide), 'bookFlipOut', 'bookFlipShadeIn', half);
    setTimeout(() => {
      if (myGen !== flipGen) return;
      applyHalf(toGeo, book.totalHeight, newHtml, originFor(toSolo, toSide), 'bookFlipIn', 'bookFlipShadeOut', half);
    }, half);
    setTimeout(() => {
      if (myGen !== flipGen) return;
      renderSpreadImmediate(newIndex); // the landing half catches up here
      finishFlip();
    }, FLIP_MS + 60);
  }

  function goToBookView(i) {
    flipToView(i);
  }

  // A turn finishes on timers (phase two, then a final repaint). Jumping
  // somewhere else — searching, picking from Contents, resizing — has to
  // call those off, or the turn lands a moment later and drags the reader
  // back to where it was headed. That looked like search doing nothing:
  // results appeared, then the pending turn stole the view back.
  function cancelFlip() {
    flipGen++; // in-flight callbacks check this and bail
    const viewport = $('#recipe-viewport');
    if (viewport) viewport.style.transitionDuration = ''; // set while closing the cover
    const flip = $('#book-flip');
    if (!flip || flip.hidden) return;
    const shade = flip.querySelector('.book-flip-shade');
    flip.hidden = true;
    flip.style.animation = 'none';
    if (shade) shade.style.animation = 'none';
  }

  function jumpToLeaf(leafIdx) {
    cancelFlip();
    renderSpreadImmediate(leafToView(Math.max(0, leafIdx)));
  }

  function layoutBookPages() {
    // Track the actual leaf being shown (not the view number) across a
    // rebuild — the view<->leaf mapping changes when pagesPerView flips
    // (e.g. resizing across the mobile breakpoint), so re-deriving the
    // view from the old view number would land somewhere unrelated.
    const prevLeafIdx = viewToLeftLeaf(book.currentView);
    if (!rebuildBook()) return;
    jumpToLeaf(prevLeafIdx);
    placeCornerButton();   // the book's size has changed, so fit it under the bar again
  }

  function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  function openRecipe(id) {
    if (!recipes.find(x => x.id === id)) return;
    // Said before the jump: if it shares its first spread with the end of
    // the recipe before, this is the one the buttons should be about.
    currentRecipeId = id;
    showPage('page-book');
    // Reading layout (clientWidth, inside rebuildBook) right after the
    // display:block class change forces a synchronous reflow, so this
    // doesn't need to wait for a paint frame — and waiting on
    // requestAnimationFrame here proved unreliable when the tab isn't
    // foregrounded (rAF callbacks can be deferred indefinitely).
    ensureBookLaidOut();
    jumpToLeaf(book.recipeStart[id] || 0);
  }

  // Nothing about the book itself changed — only which recipes the Contents
  // is listing. Used by search, the category chips, and the Contents button.
  function showContents() {
    clearXrefTrail();
    showPage('page-book');
    if (!refreshContentsLeaves()) rebuildBook();
    jumpToLeaf(book.contentsLeftIdx);
  }

  // The recipes themselves changed (added, deleted, imported, or the chapter
  // order was rearranged), so the whole book has to be laid out again.
  function rebuildAndShowContents() {
    clearXrefTrail();
    showPage('page-book');
    rebuildBook();
    jumpToLeaf(book.contentsLeftIdx);
  }

  // ---- Full-size photograph ----
  // The album shows photographs small and cropped to a tidy grid; this is how
  // you actually look at one. Steps through the rest of the same occasion, so
  // a meal with several pictures reads as a set.
  let lightboxImages = [];
  let lightboxAt = 0;
  let lightboxLabel = '';

  function openLightbox(sources, index, label) {
    if (!sources || !sources.length) return;
    lightboxImages = sources;
    lightboxAt = Math.max(0, Math.min(sources.length - 1, index || 0));
    lightboxLabel = label || '';
    $('#lightbox').hidden = false;
    paintLightbox();
  }

  function paintLightbox() {
    const total = lightboxImages.length;
    $('#lightbox-img').src = lightboxImages[lightboxAt];
    $('#lightbox-prev').hidden = total < 2;
    $('#lightbox-next').hidden = total < 2;
    const counter = total > 1 ? `${lightboxAt + 1} of ${total}` : '';
    $('#lightbox-caption').textContent = [lightboxLabel, counter].filter(Boolean).join('  ·  ');
  }

  function stepLightbox(by) {
    if (lightboxImages.length < 2) return;
    lightboxAt = (lightboxAt + by + lightboxImages.length) % lightboxImages.length;
    paintLightbox();
  }

  function closeLightbox() {
    const box = $('#lightbox');
    if (!box || box.hidden) return;
    box.hidden = true;
    $('#lightbox-img').removeAttribute('src');
    lightboxImages = [];
  }

  function lightboxIsOpen() {
    const box = $('#lightbox');
    return !!box && !box.hidden;
  }

  function wireLightbox() {
    const box = $('#lightbox');
    // Clicking the backdrop closes; clicking the picture itself doesn't, so
    // stepping through a set doesn't keep dropping you back into the book.
    box.addEventListener('click', (e) => {
      if (e.target === box || e.target.id === 'lightbox-close') closeLightbox();
    });
    $('#lightbox-prev').onclick = (e) => { e.stopPropagation(); stepLightbox(-1); };
    $('#lightbox-next').onclick = (e) => { e.stopPropagation(); stepLightbox(1); };
  }

  // ---- Adding and editing an album entry ----
  // One entry is one occasion, so the form holds however many photographs
  // were taken of it. Each is either already stored (a path) or freshly
  // chosen and still only in memory, which is what `pending` records.
  let editingPhotoId = null;
  let formPhotos = [];   // [{ src, pending }]

  function openAlbum() {
    showPage('page-book');
    ensureBookLaidOut();
    jumpToLeaf(book.albumStart || 0);
  }

  function renderPhotoStrip() {
    const strip = $('#album-photo-strip');
    strip.innerHTML = formPhotos.map((p, i) => `
      <div class="photo-thumb">
        <img src="${escapeHtml(p.src)}" alt="">
        <button type="button" data-drop-photo="${i}" title="Remove this photograph">&#10005;</button>
      </div>`).join('');
    $('#btn-choose-album-photo').textContent = formPhotos.length
      ? '\u{1F5BC} Add more photos\u2026' : '\u{1F5BC} Add photos\u2026';
    $('#btn-choose-album-photo').disabled = formPhotos.length >= MAX_PHOTOS_PER_ENTRY;
  }

  function openPhotoForm(existing) {
    editingPhotoId = existing ? existing.id : null;
    $('#photo-form-heading').textContent = existing ? 'Edit Entry' : 'Add Photographs';
    $('#f-album-caption').value = existing ? (existing.caption || '') : '';
    $('#f-album-date').value = existing ? (existing.date || '') : todayISO();
    formPhotos = existing
      ? (existing.images || []).map(im => ({ src: im.src, pending: null, w: im.w, h: im.h }))
      : [];
    $('#f-album-photo').value = '';
    renderPhotoStrip();

    const sel = $('#f-album-recipe');
    const options = recipes.slice().sort((a, b) => a.title.localeCompare(b.title));
    sel.innerHTML = '<option value="">\u2014 not from a recipe \u2014</option>'
      + options.map(r => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.title)}</option>`).join('');
    sel.value = existing && existing.recipeId ? existing.recipeId : '';

    $('#btn-remove-photo-entry').hidden = !existing;
    showPage('page-photo');
    $$('.field-textarea').forEach(autoGrow);
  }

  async function savePhotoForm() {
    if (!formPhotos.length) {
      toast('Add at least one photograph.');
      return;
    }
    const existing = editingPhotoId ? album.find(p => p.id === editingPhotoId) : null;
    const had = existing ? (existing.images || []) : [];

    $('#btn-save-photo').disabled = true;
    const images = [];
    for (const photo of formPhotos) {
      const src = photo.pending ? await storePhoto(photo.pending) : photo.src;
      images.push({ src, w: photo.w || 0, h: photo.h || 0 });
    }
    $('#btn-save-photo').disabled = false;

    // Anything dropped from the entry shouldn't be left behind in images/.
    const kept = new Set(images.map(im => im.src));
    had.filter(im => !kept.has(im.src)).forEach(im => forgetPhoto(im.src));

    const entry = {
      images,
      caption: $('#f-album-caption').value.trim(),
      date: $('#f-album-date').value || todayISO(),
      recipeId: $('#f-album-recipe').value || ''
    };

    if (existing) {
      Object.assign(existing, entry);
      toast('Entry updated.');
    } else {
      album.push({ id: 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), ...entry });
      toast(images.length > 1 ? `${images.length} photographs added.` : 'Photograph added to the album.');
    }
    save();
    openAlbum();
  }

  async function removePhotoEntry() {
    const entry = editingPhotoId ? album.find(p => p.id === editingPhotoId) : null;
    if (!entry) return;
    const n = (entry.images || []).length;
    if (!await askUser(`Remove ${n > 1 ? `these ${n} photographs` : 'this photograph'} from the album? This cannot be undone.`,
      { yes: 'Remove', danger: true })) return;
    (entry.images || []).forEach(im => forgetPhoto(im.src));
    album = album.filter(p => p.id !== entry.id);
    save();
    toast('Removed from the album.');
    openAlbum();
  }

  function wirePhotoForm() {
    $('#btn-album').onclick = openAlbum;
    $('#btn-save-photo').onclick = savePhotoForm;
    $('#btn-cancel-photo').onclick = openAlbum;
    $('#btn-remove-photo-entry').onclick = removePhotoEntry;
    $('#btn-choose-album-photo').onclick = () => $('#f-album-photo').click();

    $('#album-photo-strip').addEventListener('click', (e) => {
      const drop = e.target.closest('[data-drop-photo]');
      if (!drop) return;
      formPhotos.splice(Number(drop.dataset.dropPhoto), 1);
      renderPhotoStrip();
    });

    $('#f-album-photo').onchange = async (e) => {
      const chosen = Array.from(e.target.files || []);
      if (!chosen.length) return;
      const room = MAX_PHOTOS_PER_ENTRY - formPhotos.length;
      if (chosen.length > room) {
        toast(`An entry holds up to ${MAX_PHOTOS_PER_ENTRY} photographs — adding the first ${room}.`);
      }
      let earliest = null;
      for (const file of chosen.slice(0, Math.max(0, room))) {
        try {
          // Read the capture date before re-encoding, which discards it.
          const taken = await readExifDate(file);
          if (taken && (!earliest || taken < earliest)) earliest = taken;
          const shot = await processPhoto(file);
          formPhotos.push({ src: shot.dataUrl, pending: shot.dataUrl, w: shot.w, h: shot.h });
        } catch (err) {
          console.error('Could not read that photo', err);
          toast(`Couldn't read ${file.name}.`);
        }
      }
      renderPhotoStrip();
      e.target.value = ''; // so picking the same file again still fires
      // Date the occasion by its earliest photograph, and only when adding —
      // editing must never quietly overwrite a date set by hand.
      if (earliest && !editingPhotoId) {
        $('#f-album-date').value = earliest;
        toast(`Taken ${formatAlbumDate(earliest)}.`);
      }
    };
  }

  // ---- Shopping list: reading an ingredient line ----
  // Ingredient lines are free text from all over, so this aims to be right
  // about the common shapes ("350g chicken breast, diced", "1½ tbsp oil",
  // "2 cans (14 oz each) coconut milk", "Pinch of salt") and harmless about the
  // rest: anything it can't read a quantity from still goes on the list, just
  // without one. Merging only happens on an exact (normalised) name match, so
  // it may leave two lines you'd call the same thing, but it won't wrongly
  // fold two different things together.

  const UNIT_ALIASES = {
    g: 'g', gram: 'g', grams: 'g', gr: 'g',
    kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg',
    ml: 'ml', millilitre: 'ml', millilitres: 'ml', milliliter: 'ml', milliliters: 'ml',
    l: 'l', litre: 'l', litres: 'l', liter: 'l', liters: 'l',
    tsp: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp',
    tbsp: 'tbsp', tbs: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp',
    cup: 'cup', cups: 'cup',
    oz: 'oz', ounce: 'oz', ounces: 'oz',
    lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
    can: 'can', cans: 'can', tin: 'tin', tins: 'tin', jar: 'jar', jars: 'jar',
    clove: 'clove', cloves: 'clove', handful: 'handful', handfuls: 'handful',
    pinch: 'pinch', pinches: 'pinch', bunch: 'bunch', bunches: 'bunch',
    slice: 'slice', slices: 'slice', sprig: 'sprig', sprigs: 'sprig',
    pack: 'pack', packs: 'pack', packet: 'pack', packets: 'pack',
    bag: 'bag', bags: 'bag', stick: 'stick', sticks: 'stick',
    pint: 'pint', pints: 'pint', bottle: 'bottle', bottles: 'bottle',
    carton: 'carton', cartons: 'carton', punnet: 'punnet', punnets: 'punnet',
    tub: 'tub', tubs: 'tub', box: 'box', boxes: 'box', loaf: 'loaf', loaves: 'loaf'
  };

  // Units that convert into one another, as [family, size in the family's base].
  const UNIT_FAMILY = {
    g: ['mass', 1], kg: ['mass', 1000],
    ml: ['volume', 1], l: ['volume', 1000],
    tsp: ['spoon', 1], tbsp: ['spoon', 3],
    oz: ['imperial', 1], lb: ['imperial', 16]
  };

  // Words that describe how much or how prepared, not what to buy.
  const DESCRIPTORS = new Set(['large', 'medium', 'small', 'big', 'fresh', 'freshly',
    'chopped', 'finely', 'roughly', 'thinly', 'minced', 'diced', 'sliced', 'grated',
    'cooked', 'cooled', 'ripe', 'heaped', 'level', 'generous', 'good', 'about', 'approx',
    'approximately', 'of', 'a']);

  const UNICODE_FRACTIONS = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125 };

  // Reads a leading number: "2", "1.5", "1/2", "½", "1½", "1 1/2". Returns
  // [value, remaining text] or null.
  function readNumber(text) {
    let m = text.match(/^(\d+)\s*([½¼¾⅓⅔⅛])/);
    if (m) return [Number(m[1]) + UNICODE_FRACTIONS[m[2]], text.slice(m[0].length)];
    m = text.match(/^([½¼¾⅓⅔⅛])/);
    if (m) return [UNICODE_FRACTIONS[m[1]], text.slice(m[0].length)];
    m = text.match(/^(\d+)\s+(\d+)\/(\d+)/);
    if (m && Number(m[3])) return [Number(m[1]) + Number(m[2]) / Number(m[3]), text.slice(m[0].length)];
    m = text.match(/^(\d+)\/(\d+)/);
    if (m && Number(m[2])) return [Number(m[1]) / Number(m[2]), text.slice(m[0].length)];
    m = text.match(/^(\d+(?:\.\d+)?)/);
    if (m) return [Number(m[1]), text.slice(m[0].length)];
    return null;
  }

  // A quantity, possibly a range ("4-6", "1–2").
  function readQuantity(text) {
    const first = readNumber(text);
    if (!first) return null;
    let [min, rest] = first;
    let max = min;
    const dash = rest.match(/^\s*(?:-|–|to)\s*/);
    if (dash) {
      const second = readNumber(rest.slice(dash[0].length));
      if (second) { max = second[0]; rest = second[1]; }
    }
    return { min, max, rest };
  }

  function singular(word) {
    if (word.length > 4 && /ies$/.test(word)) return word.slice(0, -3) + 'y';
    if (/oes$/.test(word)) return word.slice(0, -2);
    if (/(ches|shes|xes|sses)$/.test(word)) return word.slice(0, -2);
    if (/[^su]s$/.test(word)) return word.slice(0, -1);
    return word;
  }

  function nameKey(name) {
    const words = name.toLowerCase().replace(/[.;:!]+$/, '').split(/\s+/).filter(Boolean);
    if (words.length) words[words.length - 1] = singular(words[words.length - 1]);
    return words.join(' ');
  }

  const WATER = /^(hot |cold |warm |boiling |tap |iced? |ice-cold )?water$/;

  // One ingredient line → zero or more shopping entries
  // [{ key, name, qty: {min,max} | null, unit | null, xrefId | null }].
  function parseIngredient(line) {
    let text = String(line || '').trim();
    if (!text) return [];

    // A reference to another recipe: note which one, keep its title as text.
    let xrefId = null;
    text = text.replace(/\[\[([^\[\]]+)\]\]/g, (m, title) => {
      const target = findRecipeByTitle(title);
      if (target && !xrefId) xrefId = target.id;
      return target ? target.title : title.trim();
    });

    // Drop asides and preparation: "(14 oz each)", ", thinly sliced", "to serve".
    text = text.replace(/\([^()]*\)/g, ' ');
    text = text.split(',')[0];
    text = text.split(/\s+(?:dissolved in|to serve|to taste|to decorate|for the|for finishing|plus|e\.g\.)\b/i)[0];
    text = text.replace(/\s+/g, ' ').trim();

    let qty = null;
    let unit = null;
    const q = readQuantity(text);
    if (q) { qty = { min: q.min, max: q.max }; text = q.rest.trim(); }

    // Units can be stuck to the number ("350g") or follow descriptive words
    // ("1 small handful fresh coriander").
    const words = text.split(' ').filter(Boolean);
    while (words.length) {
      const w = words[0].toLowerCase().replace(/\.$/, '');
      if (!unit && UNIT_ALIASES[w]) { unit = UNIT_ALIASES[w]; words.shift(); continue; }
      if (DESCRIPTORS.has(w)) { words.shift(); continue; }
      break;
    }
    // "Pinch of salt", "Large pinch salt": a unit with no number means one.
    if (unit && !qty) qty = { min: 1, max: 1 };

    let name = words.join(' ').trim();
    // "4 garlic cloves" and "2 cloves garlic" are the same thing.
    if (!unit && /\bcloves?$/i.test(name) && /\S\s+cloves?$/i.test(name)) {
      unit = 'clove';
      name = name.replace(/\s+cloves?$/i, '');
    }
    if (!name) return [];

    // "Salt and black pepper" is two things to buy. Only split short,
    // unquantified pairs, so a dish name with "and" in it is left alone.
    if (!qty && !xrefId) {
      const parts = name.split(/\s+(?:and|&)\s+/i);
      if (parts.length === 2 && parts.every(p => p.split(' ').length <= 3)) {
        return parts.map(p => ({ key: nameKey(p), name: p, qty: null, unit: null, xrefId: null }))
          .filter(e => !WATER.test(e.key));
      }
    }

    const key = xrefId ? 'recipe:' + xrefId : nameKey(name);
    if (WATER.test(key)) return [];   // nobody shops for tap water
    return [{ key, name, qty, unit, xrefId }];
  }

  // ---- Shopping list: combining and showing ----

  // Recipes a recipe's ingredients call on ("4 [[Nitamago Eggs]]"), all the
  // way down, without looping if two recipes refer to each other.
  function ingredientDependencies(recipeId, seen = new Set()) {
    const r = recipes.find(x => x.id === recipeId);
    if (!r) return seen;
    (r.ingredients || []).forEach(line => {
      String(line).replace(/\[\[([^\[\]]+)\]\]/g, (m, title) => {
        const target = findRecipeByTitle(title);
        if (target && target.id !== recipeId && !seen.has(target.id)) {
          seen.add(target.id);
          ingredientDependencies(target.id, seen);
        }
        return m;
      });
    });
    return seen;
  }

  // ---- Shopping list: names that are the same thing ----
  // The list only merges lines whose names match exactly, so "chicken" and
  // "chicken breast or thigh" stay apart until you say they're one item.
  // That's remembered, by name, for every list after.

  // Where a name ends up, following one pairing into the next ("a" combined
  // with "b", then "b" with "c"). Null if it hasn't been combined.
  function resolveMerge(key) {
    let hit = null;
    const seen = new Set([key]);
    while (Object.prototype.hasOwnProperty.call(shoppingMerges, key) && !seen.has(shoppingMerges[key].key)) {
      hit = shoppingMerges[key];
      key = hit.key;
      seen.add(key);
    }
    return hit;
  }

  function saveShoppingMemory() {
    bumpStamp();
    storeBook();
    writeBackup();
  }

  function combineShoppingItems(fromKey, into) {
    if (fromKey === into.key) return;
    shoppingMerges[fromKey] = { key: into.key, name: into.name };
    // The line that was crossed off no longer exists; what it joined decides.
    shopping.removed = shopping.removed.filter(k => k !== fromKey);
    saveShopping();
    saveShoppingMemory();
  }

  function splitShoppingItem(fromKey) {
    delete shoppingMerges[fromKey];
    saveShoppingMemory();
  }

  // ---- Shopping list: parts of the shop ----
  // The list is laid out in the order you'd walk round a shop. Where an item
  // goes is guessed from its name using the words below — nothing is looked
  // up, so it works offline — and anything you move is remembered instead.
  const SHOP_SECTIONS = [
    ['veg', 'Fruit & veg'], ['meat', 'Meat & fish'], ['dairy', 'Dairy & eggs'],
    ['bakery', 'Bakery'], ['cupboard', 'Cupboard'], ['frozen', 'Frozen'], ['other', 'Other']
  ];
  const UNSORTED = 'unsorted';

  // The longest phrase found in a name wins ("coconut milk" over "milk"), and
  // between phrases of the same length the later one, since the last word is
  // usually what the thing is ("chicken stock" is stock, "strawberry jam" jam).
  const SECTION_WORDS = {
    veg: 'onion, shallot, garlic, ginger, potato, sweet potato, carrot, parsnip, swede, turnip, beetroot, celery, celeriac, leek, cabbage, kale, spinach, spring greens, green veg, chard, lettuce, salad, salad leaves, rocket, watercress, cucumber, tomato, pepper, chilli, aubergine, courgette, squash, butternut, pumpkin, broccoli, cauliflower, sprouts, peas, green beans, runner beans, mangetout, sweetcorn, asparagus, mushroom, radish, fennel, avocado, pak choi, bean sprouts, lemon, lime, orange, apple, pear, banana, grapes, berries, strawberry, raspberry, blueberry, cherry, mango, pineapple, melon, peach, plum, basil, coriander, cilantro, parsley, mint, thyme, rosemary, dill, chives, sage, lemongrass',
    meat: 'meat, chicken, beef, pork, lamb, mince, bacon, sausage, ham, gammon, turkey, duck, steak, chorizo, pancetta, fish, salmon, cod, haddock, mackerel, trout, prawn, seafood, squid, mussels',
    dairy: 'milk, butter, margarine, cream, creme fraiche, yoghurt, yogurt, cheese, cheddar, parmesan, mozzarella, feta, halloumi, paneer, mascarpone, ricotta, egg, tofu, hummus',
    bakery: 'bread, flatbread, sourdough, naan, pitta, tortilla, wrap, bun, roll, bagel, baguette, crumpet, croissant, brioche',
    cupboard: 'flour, sugar, rice, pasta, spaghetti, noodles, couscous, quinoa, lentils, chickpeas, beans, oats, oil, olive oil, vinegar, salt, black pepper, white pepper, pepper flakes, cayenne pepper, chilli flakes, chilli powder, cumin, cinnamon, nutmeg, allspice, sumac, paprika, turmeric, cardamom, cloves, oregano, bay leaves, ground ginger, ground coriander, coriander seeds, dried herbs, mixed herbs, spice, seasoning, powder, paste, puree, sauce, stock, stock cube, broth, mirin, sake, miso, nori, seeds, nuts, almonds, walnuts, cashews, pine nuts, peanuts, peanut butter, sultanas, raisins, dates, jam, marmalade, treacle, honey, syrup, coffee, tea, cocoa, chocolate, baking powder, bicarbonate, yeast, vanilla, mustard, ketchup, mayonnaise, pesto, olives, capers, coconut milk, coconut cream, bamboo shoots, sun dried tomato, dried tomato, chopped tomatoes, tinned tomatoes, tinned tuna, passata, breadcrumbs, wine, cider, beer, gelatine, cornflour, crackers',
    frozen: 'frozen, frozen peas, ice cream, ice',
    other: 'kitchen roll, toilet roll, toilet paper, tissues, foil, cling film, baking paper, greaseproof paper, bin bags, freezer bags, washing up liquid, dishwasher tablets, detergent, soap, shampoo, toothpaste, sponges, cloths, bleach, candles, matches, batteries'
  };

  let sectionPhrases = null;   // [{ words, section }], built on first use
  const nameWords = (name) => String(name).toLowerCase().split(/[^a-z]+/).filter(Boolean).map(singular);

  function guessSection(name) {
    if (!sectionPhrases) {
      sectionPhrases = [];
      Object.keys(SECTION_WORDS).forEach(section => {
        SECTION_WORDS[section].split(',').forEach(phrase => {
          const words = nameWords(phrase);
          if (words.length) sectionPhrases.push({ words, section });
        });
      });
    }
    const words = nameWords(name);
    let best = null;
    sectionPhrases.forEach(p => {
      for (let at = 0; at + p.words.length <= words.length; at++) {
        if (!p.words.every((w, i) => words[at + i] === w)) continue;
        const end = at + p.words.length;
        if (!best || p.words.length > best.length || (p.words.length === best.length && end > best.end)) {
          best = { length: p.words.length, end, section: p.section };
        }
      }
    });
    return best ? best.section : null;
  }

  function sectionOf(item) {
    if (Object.prototype.hasOwnProperty.call(shoppingSections, item.key)
        && SHOP_SECTIONS.some(([id]) => id === shoppingSections[item.key])) {
      return shoppingSections[item.key];
    }
    // Something you make yourself (a linked recipe you've unticked) isn't
    // on any shelf.
    if (item.key.startsWith('recipe:')) return 'other';
    return guessSection(item.name) || UNSORTED;
  }

  // The list in shop order — [{ id, name, items }], empty sections left out.
  // Anything not placed comes first, so it gets dealt with.
  function groupBySection(items) {
    const groups = [[UNSORTED, 'Not sorted yet'], ...SHOP_SECTIONS].map(([id, name]) => ({ id, name, items: [] }));
    items.forEach(item => groups.find(g => g.id === sectionOf(item)).items.push(item));
    return groups.filter(g => g.items.length);
  }

  function setItemSection(key, section) {
    shoppingSections[key] = section;
    saveShoppingMemory();
  }

  function buildShoppingItems(ids, factors) {
    const cooking = new Set(ids);
    const items = new Map();
    // `extra` is which of your own lines this came from, if it wasn't a recipe.
    const add = (entry, factor, extra) => {
      // A recipe you're also making supplies this — its own ingredients
      // are already on the list, so the line itself isn't something to buy.
      if (entry.xrefId && cooking.has(entry.xrefId)) return;
      // A name you've combined with another goes on that one's line.
      const merged = resolveMerge(entry.key);
      const key = merged ? merged.key : entry.key;
      let item = items.get(key);
      if (!item) {
        item = { key, name: merged ? merged.name : entry.name, amounts: new Map(), parts: new Map(), added: [] };
        items.set(key, item);
      }
      if (merged) item.parts.set(entry.key, entry.name);
      if (extra == null) item.fromRecipe = true;
      else if (!item.added.includes(extra)) item.added.push(extra);
      if (!entry.qty) return;
      const [family, size] = UNIT_FAMILY[entry.unit] || [entry.unit || 'count', 1];
      const sum = item.amounts.get(family) || { min: 0, max: 0, unit: entry.unit };
      sum.min += entry.qty.min * size * factor;
      sum.max += entry.qty.max * size * factor;
      item.amounts.set(family, sum);
    };
    ids.forEach(id => {
      const r = recipes.find(x => x.id === id);
      if (!r) return;
      const factor = (factors && factors.get(id)) || 1;
      (r.ingredients || []).forEach(line => parseIngredient(line).forEach(entry => add(entry, factor, null)));
    });
    // Read like an ingredient line, so "6 eggs" adds to the eggs already
    // there. Something the reader makes nothing of (it drops plain water,
    // for one) still goes on, as typed.
    shopping.extras.forEach((line, index) => {
      const read = parseIngredient(line);
      const entries = read.length ? read : [{ key: nameKey(line), name: line.trim(), qty: null, unit: null, xrefId: null }];
      entries.forEach(entry => add(Object.assign({}, entry, { xrefId: null }), 1, index));
    });
    return [...items.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  function niceNumber(n) {
    const whole = Math.floor(n + 1e-9);
    const frac = n - whole;
    if (frac < 0.02) return String(whole);
    const fractions = [[0.125, '⅛'], [0.25, '¼'], [1 / 3, '⅓'], [0.5, '½'], [2 / 3, '⅔'], [0.75, '¾']];
    const hit = fractions.find(([v]) => Math.abs(frac - v) < 0.02);
    if (hit) return (whole || '') + hit[1];
    return String(Math.round(n * 100) / 100);
  }

  function metricNumber(n) {
    return String(Math.round(n * 100) / 100);
  }

  const PLURAL_UNITS = { pinch: 'pinches', bunch: 'bunches', box: 'boxes', loaf: 'loaves' };

  function formatAmount(family, sum) {
    const range = (f) => sum.min === sum.max ? f(sum.min) : `${f(sum.min)}–${f(sum.max)}`;
    const scaled = (k, f) => sum.min === sum.max ? f(sum.min / k) : `${f(sum.min / k)}–${f(sum.max / k)}`;
    switch (family) {
      case 'mass': return sum.max >= 1000 ? `${scaled(1000, metricNumber)} kg` : `${range(n => String(Math.round(n)))} g`;
      case 'volume': return sum.max >= 1000 ? `${scaled(1000, metricNumber)} l` : `${range(n => String(Math.round(n)))} ml`;
      case 'spoon': return sum.min >= 3 ? `${scaled(3, niceNumber)} tbsp` : `${range(niceNumber)} tsp`;
      case 'imperial': return sum.max >= 16 ? `${scaled(16, niceNumber)} lb` : `${range(niceNumber)} oz`;
      case 'count': return range(niceNumber);
      default: {
        const unit = sum.max > 1 ? (PLURAL_UNITS[sum.unit] || sum.unit + 's') : sum.unit;
        return `${range(niceNumber)} ${unit}`;
      }
    }
  }

  const AMOUNT_ORDER = ['mass', 'volume', 'imperial', 'spoon', 'cup', 'count'];

  function itemAmount(item) {
    return [...item.amounts.entries()]
      .sort((a, b) => {
        const ia = AMOUNT_ORDER.indexOf(a[0]), ib = AMOUNT_ORDER.indexOf(b[0]);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a[0].localeCompare(b[0]);
      })
      .map(([family, sum]) => formatAmount(family, sum))
      .join(' + ');
  }

  // What the list shows for an item: your own figure if you've typed one.
  function shownAmount(item) {
    return Object.prototype.hasOwnProperty.call(shopping.amounts, item.key)
      ? shopping.amounts[item.key]
      : itemAmount(item);
  }

  function itemLabel(item) {
    return item.name.charAt(0).toUpperCase() + item.name.slice(1);
  }

  // ---- Shopping list: the page ----
  // Which recipes are on it is all that's stored; the list itself is worked
  // out fresh from those recipes each time, so an edit to a recipe shows up
  // in a list made earlier. Kept on this device only — it's a working list,
  // not part of the cookbook, so it isn't written into the backup file.
  const SHOPPING_KEY = 'cookbook_shopping_v1';
  // `extras` are lines you typed in yourself ("2 pints milk"); `amounts` are
  // amounts you've overwritten, by item ({ 'egg': '1 dozen' }); `wanted` are
  // staples you've put back on this list because you've run out.
  const freshShopping = (view = 'pick') =>
    ({ chosen: [], skipped: [], removed: [], wanted: [], servings: {}, extras: [], amounts: {}, view });
  let shopping = freshShopping();

  function loadShopping() {
    try {
      const saved = JSON.parse(localStorage.getItem(SHOPPING_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        shopping = {
          chosen: Array.isArray(saved.chosen) ? saved.chosen : [],
          skipped: Array.isArray(saved.skipped) ? saved.skipped : [],
          removed: Array.isArray(saved.removed) ? saved.removed : [],
          wanted: Array.isArray(saved.wanted) ? saved.wanted : [],
          servings: {},
          extras: (Array.isArray(saved.extras) ? saved.extras : []).filter(x => typeof x === 'string' && x.trim()),
          amounts: {},
          view: saved.view === 'list' ? 'list' : 'pick'
        };
        Object.entries(saved.amounts && typeof saved.amounts === 'object' ? saved.amounts : {})
          .forEach(([key, text]) => { if (typeof text === 'string') shopping.amounts[key] = text; });
        Object.entries(saved.servings && typeof saved.servings === 'object' ? saved.servings : {})
          .forEach(([id, n]) => { if (typeof n === 'number' && n > 0) shopping.servings[id] = n; });
      }
    } catch (e) { /* a fresh list is fine */ }
  }

  function saveShopping() {
    try { localStorage.setItem(SHOPPING_KEY, JSON.stringify(shopping)); } catch (e) { /* not fatal */ }
  }

  // Recipes the ticked ones call for, each with the titles of what needs it.
  function shoppingDependencies() {
    const deps = new Map();
    shopping.chosen.forEach(id => {
      const needer = recipes.find(r => r.id === id);
      ingredientDependencies(id).forEach(dep => {
        if (shopping.chosen.includes(dep)) return;
        if (!deps.has(dep)) deps.set(dep, []);
        if (needer && !deps.get(dep).includes(needer.title)) deps.get(dep).push(needer.title);
      });
    });
    return deps;
  }

  // Ticked by you, plus whatever those call for — less any of those you've
  // unticked because you already have some made.
  function shoppingRecipeIds() {
    const ids = shopping.chosen.slice();
    shoppingDependencies().forEach((_, id) => { if (!shopping.skipped.includes(id)) ids.push(id); });
    return ids;
  }

  function toggleShoppingRecipe(id) {
    const deps = shoppingDependencies();
    if (shopping.chosen.includes(id)) {
      shopping.chosen = shopping.chosen.filter(x => x !== id);
    } else if (deps.has(id)) {
      shopping.skipped = shopping.skipped.includes(id)
        ? shopping.skipped.filter(x => x !== id)
        : shopping.skipped.concat(id);
    } else {
      shopping.chosen.push(id);
      shopping.skipped = shopping.skipped.filter(x => x !== id);
    }
    delete shopping.servings[id];
    saveShopping();
    renderShoppingPicker();
  }

  // ---- Shopping list: cooking for more or fewer ----
  // Only the shopping list scales. The recipe pages stay exactly as written;
  // here you say how many you're cooking for and the amounts to buy follow.

  // A recipe's servings as a number to scale from: "4", "12 buns", "Serves 6".
  // Anything else ("4-6", blank) has no single number to count from, so that
  // recipe scales by a plain multiplier instead.
  function servingsBase(recipe) {
    const m = String((recipe && recipe.servings) || '').trim()
      .match(/^(?:serves|makes)?\s*(\d+(?:\.\d+)?)\s*([a-z ]*)$/i);
    if (!m || !Number(m[1])) return null;
    return { count: Number(m[1]), noun: m[2].trim() };
  }

  // How much you've asked for, as a multiple of the recipe as written — or
  // null if you haven't said.
  function chosenFactor(id) {
    const want = shopping.servings[id];
    if (!(want > 0)) return null;
    const base = servingsBase(recipes.find(r => r.id === id));
    return base ? want / base.count : want;
  }

  // A recipe you haven't set follows whatever calls for it: double the ramen
  // and the eggs it uses double too.
  function shoppingFactors(ids) {
    const needs = new Map(ids.map(id => [id, ingredientDependencies(id)]));
    const factors = new Map();
    ids.forEach(id => {
      let factor = chosenFactor(id);
      if (factor == null) {
        const needers = ids.filter(other => other !== id && needs.get(other).has(id));
        factor = needers.length ? Math.max(...needers.map(n => chosenFactor(n) || 1)) : 1;
      }
      factors.set(id, factor);
    });
    return factors;
  }

  // What goes in a recipe's box: servings where the recipe gives a number,
  // otherwise the multiplier itself.
  function servingsShown(recipe, factor) {
    const base = servingsBase(recipe);
    return Math.round((base ? base.count * factor : factor) * 100) / 100;
  }

  // `page` is which page's handlers pick it up ('shop' or 'plan') and `ref`
  // says which line it belongs to there.
  function servingsControl(recipe, factor, page = 'shop', ref = recipe.id) {
    const base = servingsBase(recipe);
    const step = base ? 1 : 0.5;
    const id = escapeHtml(ref);
    const before = base ? (base.noun ? 'makes' : 'serves') : '×';
    return `<span class="shop-serves">${before}
      <button type="button" class="shop-step" data-${page}-step="-1" data-${page}-for="${id}" title="Fewer">−</button>
      <input type="number" class="shop-serves-input" data-${page}-serves="${id}" min="${step}" step="${step}" value="${servingsShown(recipe, factor)}" aria-label="How much of ${escapeHtml(recipe.title)} to make">
      <button type="button" class="shop-step" data-${page}-step="1" data-${page}-for="${id}" title="More">+</button>
      ${base && base.noun ? escapeHtml(base.noun) : ''}</span>`;
  }

  // Bring every box up to date without rebuilding the list, so the one being
  // typed in keeps its cursor.
  function refreshServingsInputs(except) {
    const factors = shoppingFactors(shoppingRecipeIds());
    document.querySelectorAll('#shopping-recipes [data-shop-serves]').forEach(input => {
      if (input === except) return;
      const recipe = recipes.find(r => r.id === input.dataset.shopServes);
      if (recipe) input.value = servingsShown(recipe, factors.get(recipe.id) || 1);
    });
  }

  function setShoppingServings(id, value, typedInto) {
    if (value > 0) shopping.servings[id] = value; else delete shopping.servings[id];
    saveShopping();
    refreshServingsInputs(typedInto);
  }

  function stepShoppingServings(id, direction) {
    const input = [...document.querySelectorAll('#shopping-recipes [data-shop-serves]')]
      .find(el => el.dataset.shopServes === id);
    if (!input) return;
    const step = Number(input.step) || 1;
    const next = Math.max(step, (Number(input.value) || step) + direction * step);
    setShoppingServings(id, Math.round(next * 100) / 100);
  }

  // "(for 6)" after a recipe's name, only where it isn't as written.
  function scaleNote(recipe, factor) {
    if (Math.abs(factor - 1) < 1e-9) return '';
    const base = servingsBase(recipe);
    if (!base) return ` (×${niceNumber(factor)})`;
    const n = niceNumber(base.count * factor);
    return base.noun ? ` (${n} ${base.noun})` : ` (for ${n})`;
  }

  function renderShoppingPicker() {
    const deps = shoppingDependencies();
    const ticked = new Set(shoppingRecipeIds());
    const factors = shoppingFactors([...ticked]);
    let html = '';
    getCategories().forEach(([cat]) => {
      const list = recipes.filter(r => (r.category || 'Uncategorized') === cat)
        .sort((a, b) => a.title.localeCompare(b.title));
      if (!list.length) return;
      html += `<h3 class="toc-chapter">${escapeHtml(cat)}</h3>`;
      list.forEach(r => {
        let note = '';
        if (deps.has(r.id)) {
          // Unticked, it goes on the list as one item ("Nitamago Eggs — 4")
          // rather than as its ingredients: cross it off if there's a batch
          // made, keep it if it's being bought ready-made.
          const how = shopping.skipped.includes(r.id) ? 'listed as one item · ' : '';
          note = `<span class="shop-note">${how}used in ${escapeHtml(deps.get(r.id).join(', '))}</span>`;
        }
        const serves = ticked.has(r.id) ? servingsControl(r, factors.get(r.id) || 1) : '';
        html += `<div class="shop-pick"><label class="shop-pick-label"><input type="checkbox" data-shop-id="${escapeHtml(r.id)}"${ticked.has(r.id) ? ' checked' : ''}><span class="shop-pick-title">${escapeHtml(r.title)}</span>${note}</label>${serves}</div>`;
      });
    });
    $('#shopping-recipes').innerHTML = html || '<p class="empty-msg">No recipes yet.</p>';
    const n = shoppingRecipeIds().length;
    $('#btn-shop-make').textContent = n ? `✓ Make the list (${n} recipe${n === 1 ? '' : 's'})` : '✓ Make the list';
  }

  function currentShoppingItems() {
    const ids = shoppingRecipeIds();
    return buildShoppingItems(ids, shoppingFactors(ids));
  }

  // Which line has its panel open (move it, or combine it), if any.
  let combining = null;

  const NAME_FILLER = new Set(['or', 'and', 'of', 'the', 'a', 'for', 'with']);

  // The other lines to choose from, those sharing a word with this one first.
  function combinePicker(item, others) {
    const words = (name) => new Set(name.toLowerCase().split(/[^a-z]+/).filter(w => w && !NAME_FILLER.has(w)).map(singular));
    const mine = words(item.name);
    const shared = (o) => [...words(o.name)].filter(w => mine.has(w)).length;
    const option = (o) => `<option value="${escapeHtml(o.key)}">${escapeHtml(itemLabel(o))}</option>`;
    const similar = others.filter(o => shared(o) > 0).sort((a, b) => shared(b) - shared(a));
    const rest = others.filter(o => shared(o) === 0);
    return `<label class="shop-panel-line"><span>Same thing as</span>
      <select data-shop-combine-into="${escapeHtml(item.key)}">
        <option value="">choose…</option>
        ${similar.length ? `<optgroup label="Similar names">${similar.map(option).join('')}</optgroup>` : ''}
        ${rest.length ? `<optgroup label="${similar.length ? 'Everything else' : 'On this list'}">${rest.map(option).join('')}</optgroup>` : ''}
      </select></label>`;
  }

  function sectionPicker(item, section) {
    const options = SHOP_SECTIONS.map(([id, name]) =>
      `<option value="${id}"${id === section ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('');
    return `<label class="shop-panel-line"><span>Part of the shop</span>
      <select data-shop-section-for="${escapeHtml(item.key)}">
        ${section === UNSORTED ? '<option value="" selected>Where in the shop?…</option>' : ''}${options}
      </select></label>`;
  }

  // ---- Shopping list: staples ----
  // A staple is something you always have in. It's still worked out with the
  // rest — a recipe needs what it needs — but it starts under "Already have"
  // rather than on the list, and one click there puts it back on for this
  // list if you've run out. It stays a staple either way.
  const isStaple = (key) => Object.prototype.hasOwnProperty.call(shoppingStaples, key);

  // Under "Already have": crossed off this time, or a staple not put back.
  function isOffList(key) {
    return shopping.removed.includes(key) || (isStaple(key) && !shopping.wanted.includes(key));
  }

  function setStaple(key, name, on) {
    if (on) {
      shoppingStaples[key] = name;
      shopping.wanted = shopping.wanted.filter(k => k !== key);
    } else {
      // It stays where it is on this list: something sitting under "Already
      // have" shouldn't jump back onto the list for no longer being a staple.
      if (isOffList(key) && !shopping.removed.includes(key)) shopping.removed.push(key);
      delete shoppingStaples[key];
    }
    saveShopping();
    saveShoppingMemory();
  }

  // Put back on this list, or taken off it.
  function setOnList(key, on) {
    if (on) {
      shopping.removed = shopping.removed.filter(k => k !== key);
      if (isStaple(key) && !shopping.wanted.includes(key)) shopping.wanted.push(key);
    } else {
      // A staple you'd put back simply goes back to being a staple.
      shopping.wanted = shopping.wanted.filter(k => k !== key);
      if (!isStaple(key) && !shopping.removed.includes(key)) shopping.removed.push(key);
    }
  }

  const AMOUNT_TIP = 'Type to change the amount, or clear it';
  const AMOUNT_EDITED_TIP = 'Your own figure — ⋯ brings back the calculated amount';

  // On the list only because you typed it in, not from any recipe.
  function isOwnItem(item) {
    return !item.fromRecipe && item.added.length > 0;
  }

  // `heading` is the name of the part of the shop, on the first line of each.
  // It's inside the line rather than above it so that, when the list flows
  // into columns, a heading can't be left at the foot of one column with its
  // items at the top of the next.
  function shopRow(item, removed, others, section, heading) {
    const amount = shownAmount(item);
    const calculated = itemAmount(item);
    const edited = Object.prototype.hasOwnProperty.call(shopping.amounts, item.key);
    const key = escapeHtml(item.key);
    const staple = isStaple(item.key);
    // Something only you put on the list has nothing to be "already had"
    // against: its ✕ just takes it off again.
    const label = removed ? 'Put back on the list'
      : (isOwnItem(item) ? 'Take it off the list' : 'Already have it — take it off');
    // What a combined line is made of is only shown in its panel — the list
    // itself just shows the one line — and that's where to split it again.
    const parts = [...item.parts].map(([partKey, name]) =>
      `<div class="shop-panel-line"><span>Combined with ${escapeHtml(name)}</span>
        <button type="button" class="shop-link" data-shop-split="${escapeHtml(partKey)}" title="List it separately again">split</button></div>`).join('');
    // The amount is a box you can type over — or empty, for something you
    // don't need a figure for. Either way it stays as you left it; the
    // calculated amount can be brought back from the ⋯ panel.
    const qty = removed
      ? (amount ? `<span class="shop-qty">${escapeHtml(amount)}</span>` : '')
      : `<input type="text" class="shop-qty shop-qty-input${edited ? ' edited' : ''}" data-shop-amount="${key}" value="${escapeHtml(amount)}" size="${Math.max(5, amount.length + 1)}" autocomplete="off" aria-label="Amount of ${escapeHtml(itemLabel(item))}" title="${edited ? AMOUNT_EDITED_TIP : AMOUNT_TIP}">`;
    // Open: both choosers. Shut, an item with no place yet still shows where
    // to put it, so sorting a new list out is one click a line.
    let panel = '';
    if (!removed && combining === item.key) {
      panel = `<div class="shop-panel">${sectionPicker(item, section)}${others.length ? combinePicker(item, others) : ''}${parts}
        <label class="shop-panel-line shop-staple-line"><input type="checkbox" data-shop-staple-box="${key}"${staple ? ' checked' : ''}>
          <span>A staple — always starts under “Already have”</span></label>
        ${edited && calculated ? `<button type="button" class="shop-link" data-shop-amount-reset="${key}">use the calculated amount (${escapeHtml(calculated)})</button>` : ''}
        <button type="button" class="shop-link" data-shop-combine-cancel="1">close</button></div>`;
    } else if (!removed && section === UNSORTED) {
      panel = `<div class="shop-panel">${sectionPicker(item, section)}</div>`;
    }
    return `<li class="shop-item${removed ? ' removed' : ''}${staple ? ' staple' : ''}">
      ${heading ? `<div class="toc-chapter shop-section">${escapeHtml(heading)}</div>` : ''}
      <div class="shop-main"><span class="shop-name">${escapeHtml(itemLabel(item))}</span>${qty}</div>
      <div class="shop-buttons">
        ${removed
    ? `<button type="button" class="shop-toggle shop-star${staple ? ' on' : ''}" data-shop-staple="${key}" title="${staple ? 'A staple — click if it no longer is' : 'Make it a staple: it will always start here'}">★</button>`
    : `<button type="button" class="shop-toggle" data-shop-combine="${key}" title="Move it, combine it, or make it a staple">⋯</button>`}
        <button type="button" class="shop-toggle" data-shop-key="${key}" title="${label}">${removed ? '↺' : '✕'}</button>
      </div>
      ${panel}
    </li>`;
  }

  function renderShoppingList() {
    const ids = shoppingRecipeIds();
    const items = currentShoppingItems();
    const keep = items.filter(i => !isOffList(i.key));
    const gone = items.filter(i => isOffList(i.key));

    const factors = shoppingFactors(ids);
    const names = ids.map(id => recipes.find(r => r.id === id)).filter(Boolean)
      .map(r => r.title + scaleNote(r, factors.get(r.id) || 1));
    $('#shopping-for').textContent = names.length ? `For ${names.join(', ')}.` : '';
    $('#shopping-count').textContent = `${keep.length} thing${keep.length === 1 ? '' : 's'} to buy`;
    $('#shopping-items').innerHTML = keep.length
      ? groupBySection(keep).map(group => group.items.map((i, n) =>
        shopRow(i, false, keep.filter(o => o !== i), group.id, n === 0 ? group.name : null)).join('')).join('')
      : `<li class="empty-msg">${items.length ? 'Everything is crossed off — nothing left to buy.' : 'Nothing on the list yet. Add an item above, or choose some recipes.'}</li>`;
    $('#shopping-removed').innerHTML = gone.map(i => shopRow(i, true, [], null)).join('');
    $('#shopping-removed-wrap').hidden = !gone.length;
    const staples = gone.filter(i => isStaple(i.key)).length;
    $('#shopping-removed-summary').textContent = `Already have (${gone.length})`
      + (staples ? ` · ${staples} staple${staples === 1 ? '' : 's'}` : '');
  }

  function showShoppingView(view) {
    combining = null;
    shopping.view = view;
    saveShopping();
    $('#shopping-pick').hidden = view !== 'pick';
    $('#shopping-result').hidden = view !== 'list';
    $('#shop-actions').hidden = view !== 'list';
    // The list spreads across the window in columns; choosing recipes keeps
    // the ordinary narrow sheet.
    $('#page-shopping .form-sheet').classList.toggle('wide', view === 'list');
    if (view === 'pick') renderShoppingPicker(); else renderShoppingList();
  }

  function openShopping() {
    // Forget recipes that have since been deleted.
    const exists = new Set(recipes.map(r => r.id));
    shopping.chosen = shopping.chosen.filter(id => exists.has(id));
    shopping.skipped = shopping.skipped.filter(id => exists.has(id));
    showPage('page-shopping');
    showShoppingView(shopping.view === 'list' && (shopping.chosen.length || shopping.extras.length) ? 'list' : 'pick');
  }

  function shoppingLines() {
    return currentShoppingItems().filter(i => !isOffList(i.key));
  }

  function shoppingText() {
    const line = (i) => {
      const amount = shownAmount(i);
      return `- ${itemLabel(i)}${amount ? ': ' + amount : ''}`;
    };
    const blocks = groupBySection(shoppingLines())
      .map(group => [group.name.toUpperCase(), ...group.items.map(line)].join('\n'));
    return ['Shopping list', ...blocks].join('\n\n');
  }

  // ---- QR code ----
  // A QR code drawn by the book itself, so the shopping list can be picked up
  // by a phone's camera with nothing sent anywhere. This is the standard QR
  // scheme (ISO 18004): the text as bytes, error correction at the lowest
  // level (a screen isn't a scuffed label, and that leaves the most room),
  // and whichever of the forty sizes is the smallest that fits.

  // For each size 1-40: check bytes per block, and how many blocks (level L).
  const QR_ECC = [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30];
  const QR_BLOCKS = [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25];

  // How many squares of a size-`ver` code are free to carry data.
  function qrRawBits(ver) {
    let bits = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      const aligns = Math.floor(ver / 7) + 2;
      bits -= (25 * aligns - 10) * aligns - 55;
      if (ver >= 7) bits -= 36;
    }
    return bits;
  }
  const qrDataBytes = (ver) => Math.floor(qrRawBits(ver) / 8) - QR_ECC[ver] * QR_BLOCKS[ver];

  // Arithmetic in the field the check bytes are worked out in.
  function qrMul(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11D);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }
  function qrDivisor(degree) {
    const result = new Array(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < degree; j++) {
        result[j] = qrMul(result[j], root);
        if (j + 1 < degree) result[j] ^= result[j + 1];
      }
      root = qrMul(root, 2);
    }
    return result;
  }
  function qrCheckBytes(data, divisor) {
    const result = divisor.map(() => 0);
    data.forEach(b => {
      const factor = b ^ result.shift();
      result.push(0);
      divisor.forEach((coef, i) => { result[i] ^= qrMul(coef, factor); });
    });
    return result;
  }

  // The code for `text`, as { size, dark(x, y) } — or null if it's more than
  // the largest code holds (just under 3,000 characters).
  function makeQr(text) {
    const bytes = Array.from(new TextEncoder().encode(text));
    let ver = 1;
    while (ver <= 40 && 4 + (ver < 10 ? 8 : 16) + bytes.length * 8 > qrDataBytes(ver) * 8) ver++;
    if (ver > 40) return null;

    // The message: "this is bytes", how many, the bytes, then padding.
    const bits = [];
    const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
    put(4, 4);
    put(bytes.length, ver < 10 ? 8 : 16);
    bytes.forEach(b => put(b, 8));
    const room = qrDataBytes(ver) * 8;
    put(0, Math.min(4, room - bits.length));
    put(0, (8 - bits.length % 8) % 8);
    for (let pad = 0xEC; bits.length < room; pad ^= 0xEC ^ 0x11) put(pad, 8);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((n, bit) => (n << 1) | bit, 0));

    // Split into blocks, give each its check bytes, and deal them out in turn.
    const blockCount = QR_BLOCKS[ver];
    const eccLen = QR_ECC[ver];
    const total = Math.floor(qrRawBits(ver) / 8);
    const shortBlocks = blockCount - total % blockCount;
    const shortLen = Math.floor(total / blockCount);
    const divisor = qrDivisor(eccLen);
    const blocks = [];
    for (let i = 0, at = 0; i < blockCount; i++) {
      const part = data.slice(at, at + shortLen - eccLen + (i < shortBlocks ? 0 : 1));
      at += part.length;
      const ecc = qrCheckBytes(part, divisor);
      if (i < shortBlocks) part.push(0);   // a gap, skipped below, so all blocks line up
      blocks.push(part.concat(ecc));
    }
    const stream = [];
    for (let i = 0; i < blocks[0].length; i++) {
      blocks.forEach((block, j) => { if (i !== shortLen - eccLen || j >= shortBlocks) stream.push(block[i]); });
    }

    // The grid: fixed patterns first, then the data threaded round them.
    const size = ver * 4 + 17;
    const grid = Array.from({ length: size }, () => new Array(size).fill(false));
    const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
    const fix = (x, y, dark) => { grid[y][x] = dark; fixed[y][x] = true; };

    for (let i = 0; i < size; i++) { fix(6, i, i % 2 === 0); fix(i, 6, i % 2 === 0); }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(([cx, cy]) => {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const x = cx + dx, y = cy + dy;
          const ring = Math.max(Math.abs(dx), Math.abs(dy));
          if (x >= 0 && x < size && y >= 0 && y < size) fix(x, y, ring !== 2 && ring !== 4);
        }
      }
    });
    if (ver >= 2) {
      const aligns = Math.floor(ver / 7) + 2;
      const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (aligns * 2 - 2)) * 2;
      const at = [6];
      for (let pos = size - 7; at.length < aligns; pos -= step) at.splice(1, 0, pos);
      at.forEach((cy, i) => at.forEach((cx, j) => {
        if ((i === 0 && j === 0) || (i === 0 && j === aligns - 1) || (i === aligns - 1 && j === 0)) return;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) fix(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }));
    }
    // Which mask is in use and the error level, written twice round the corners.
    const drawFormat = (mask) => {
      const info = (1 << 3) | mask;   // level L
      let rem = info;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      const word = ((info << 10) | rem) ^ 0x5412;
      const bit = (i) => ((word >>> i) & 1) !== 0;
      for (let i = 0; i <= 5; i++) fix(8, i, bit(i));
      fix(8, 7, bit(6));
      fix(8, 8, bit(7));
      fix(7, 8, bit(8));
      for (let i = 9; i < 15; i++) fix(14 - i, 8, bit(i));
      for (let i = 0; i < 8; i++) fix(size - 1 - i, 8, bit(i));
      for (let i = 8; i < 15; i++) fix(8, size - 15 + i, bit(i));
      fix(8, size - 8, true);
    };
    drawFormat(0);
    if (ver >= 7) {
      let rem = ver;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
      const word = (ver << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const dark = ((word >>> i) & 1) !== 0;
        const a = size - 11 + i % 3, b = Math.floor(i / 3);
        fix(a, b, dark);
        fix(b, a, dark);
      }
    }
    let n = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
          if (!fixed[y][x] && n < stream.length * 8) {
            grid[y][x] = ((stream[n >>> 3] >>> (7 - (n & 7))) & 1) !== 0;
            n++;
          }
        }
      }
    }

    // A mask flips squares in a regular pattern so the code has no large
    // blank or striped areas, which cameras find hard. Try all eight and
    // keep the one that leaves the fewest.
    const MASKS = [
      (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
      (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
      (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0
    ];
    const applyMask = (m) => {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) if (!fixed[y][x] && MASKS[m](x, y)) grid[y][x] = !grid[y][x];
      }
    };
    const penalty = () => {
      let score = 0, darkCount = 0;
      for (let y = 0; y < size; y++) {
        let runX = 1, runY = 1;
        for (let x = 0; x < size; x++) {
          if (grid[y][x]) darkCount++;
          if (x > 0) {
            if (grid[y][x] === grid[y][x - 1]) { runX++; if (runX === 5) score += 3; else if (runX > 5) score++; } else runX = 1;
            if (grid[x][y] === grid[x - 1][y]) { runY++; if (runY === 5) score += 3; else if (runY > 5) score++; } else runY = 1;
            if (y > 0 && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y - 1][x - 1]) score += 3;
          }
        }
      }
      return score + Math.floor(Math.abs(darkCount * 20 - size * size * 10) / (size * size)) * 10;
    };
    let best = 0, bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(m);
      drawFormat(m);
      const score = penalty();
      if (score < bestScore) { bestScore = score; best = m; }
      applyMask(m);   // the same flip again undoes it
    }
    applyMask(best);
    drawFormat(best);
    return { size, version: ver, dark: (x, y) => grid[y][x] };
  }

  // The list as it goes into the code, kept as short as it can be, since
  // every character makes the code finer: one line for each thing ("Lemon -
  // 2"), in shop order, with an empty line where one part of the shop ends
  // and the next begins in place of the headings. Plain characters only,
  // since phones differ over how they read anything else, so fractions are
  // spelled out.
  function shoppingTextForQr() {
    const plain = { '½': '1/2', '¼': '1/4', '¾': '3/4', '⅓': '1/3', '⅔': '2/3', '⅛': '1/8', '–': '-', '—': '-', '’': "'", '‘': "'", '“': '"', '”': '"', '…': '...', '×': 'x' };
    const line = (i) => {
      const amount = shownAmount(i);
      return `${itemLabel(i)}${amount ? ' - ' + amount : ''}`;
    };
    return groupBySection(shoppingLines()).map(group => group.items.map(line).join('\n')).join('\n\n')
      .replace(/[½¼¾⅓⅔⅛–—’‘“”…×]/g, c => plain[c]).replace(/(\d)(1\/[2348]|3\/4|2\/3)/g, '$1 $2');
  }

  // What the code tells the phone to do with the list. The codes are made
  // for an iPhone: it opens a new message with the list written in, or runs
  // a shortcut that puts it in a note. (A code of plain text only makes an
  // iPhone offer to search the web for it.) The choice is kept on this device.
  const QR_KIND_KEY = 'cookbook_qr_kind';
  // Notes can't be handed text by a code, but the iPhone's Shortcuts app
  // can: the code runs a shortcut of this name, made once on the phone,
  // which starts a note and adds each line it's given as a thing to tick.
  const QR_SHORTCUT = 'Shopping list';
  const QR_KINDS = {
    message: 'It opens a new message with the list written in it.',
    note: `It runs the "${QR_SHORTCUT}" shortcut, which puts the list in a new note to tick off.`
  };
  function qrKind() {
    let kind = null;
    try { kind = localStorage.getItem(QR_KIND_KEY); } catch (e) { /* the default will do */ }
    return QR_KINDS[kind] ? kind : 'message';
  }
  // Who the message is for: your own number, so the list lands on your
  // phone. An iPhone treats a message with nobody to send it to as a contact
  // to add instead. Kept on this device, like the choice.
  const QR_TO = {
    message: { key: 'cookbook_qr_to_message', ask: 'Mobile number to send it to', clean: v => v.replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '') }
  };
  function qrTo(kind) {
    if (!QR_TO[kind]) return '';
    try { return QR_TO[kind].clean(localStorage.getItem(QR_TO[kind].key) || ''); } catch (e) { return ''; }
  }
  function qrPayload(kind) {
    const body = shoppingTextForQr();
    // For a note the list runs straight on, still in shop order: the shortcut
    // turns every line into a thing to tick, and an empty one trips it up.
    if (kind === 'note') return `shortcuts://run-shortcut?name=${encodeURIComponent(QR_SHORTCUT)}&input=text&text=${encodeURIComponent(body.replace(/\n{2,}/g, '\n'))}`;
    const to = qrTo(kind);
    // With a number, the form made for these codes: number, then the words.
    return to ? `SMSTO:${to}:${body}` : `sms:?&body=${encodeURIComponent(body)}`;
  }

  function showShoppingQr() {
    const count = shoppingLines().length;
    if (!count) { toast('There\'s nothing on the list to send.'); return; }
    const kind = qrKind();
    const qr = makeQr(qrPayload(kind));
    if (!qr) { tellUser('This list is too long to fit in one QR code. Cross off what you already have, or use Copy list.'); return; }
    // Four blank squares all round, which the standard asks for. Each square
    // is a whole number of the screen's own pixels, so the edges stay sharp
    // for the camera: as many as the window allows, up to a sensible size.
    const quiet = 4;
    const cells = qr.size + quiet * 2;
    const dpr = window.devicePixelRatio || 1;
    const room = Math.min(window.innerHeight - 300, window.innerWidth - 100, 720);
    const scale = Math.max(2, Math.min(Math.round(9 * dpr), Math.floor(room * dpr / cells)));
    const canvas = $('#qr-canvas');
    canvas.width = canvas.height = cells * scale;
    canvas.style.width = canvas.style.height = `${cells * scale / dpr}px`;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) if (qr.dark(x, y)) ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
    }
    $('#qr-note').textContent = `${count} thing${count === 1 ? '' : 's'} to buy. Point your iPhone's camera at the code. ${QR_KINDS[kind]}`;
    $$('#qr-kinds [data-qr-kind]').forEach(b => {
      b.classList.toggle('active', b.dataset.qrKind === kind);
      b.setAttribute('aria-pressed', b.dataset.qrKind === kind);
    });
    const to = $('#qr-to');
    $('#qr-to-row').hidden = !QR_TO[kind];
    $('#qr-note-setup').hidden = kind !== 'note';
    if (QR_TO[kind]) {
      to.value = qrTo(kind);
      to.placeholder = QR_TO[kind].ask;
      to.setAttribute('aria-label', QR_TO[kind].ask);
      to.inputMode = 'tel';
    }
    $('#qr-box').hidden = false;
  }

  // Where the shopping page was scrolled to when Help was opened from the
  // QR box, or null when Help was opened from Settings.
  let helpFromQr = null;

  function showHelpBack(show) {
    if (!show) helpFromQr = null;
    document.querySelectorAll('.help-back').forEach(b => { b.hidden = !show; });
  }

  function backToQr() {
    const y = helpFromQr || 0;
    showHelpBack(false);
    showPage('page-shopping');
    window.scrollTo({ top: y });
    showShoppingQr();
    if (!$('#qr-box').hidden) $('#qr-close').focus();
  }

  function wireQr() {
    const close = () => { $('#qr-box').hidden = true; };
    $('#btn-shop-qr').onclick = () => { showShoppingQr(); if (!$('#qr-box').hidden) $('#qr-close').focus(); };
    $('#qr-close').onclick = close;
    // The code is sized to the window, so redraw it when the window changes,
    // keeping whichever button had focus. Not while a number is being typed,
    // as redrawing puts back the one saved.
    let resizing = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizing);
      resizing = setTimeout(() => {
        if ($('#qr-box').hidden || document.activeElement === $('#qr-to')) return;
        const had = document.activeElement;
        showShoppingQr();
        if (had && had !== document.body && document.contains(had)) had.focus();
      }, 150);
    });
    // "Note" works through a shortcut made once on the iPhone; the steps are
    // in Help, which then offers a way back to the code.
    $('#qr-note-setup').onclick = () => {
      helpFromQr = window.scrollY;
      close();
      showHelpBack(true);
      showPage('page-help');
      setTimeout(() => $('#help-shortcut').scrollIntoView({ block: 'start' }), 50);
    };
    $('#qr-kinds').addEventListener('click', (e) => {
      const pick = e.target.closest('[data-qr-kind]');
      if (!pick) return;
      try { localStorage.setItem(QR_KIND_KEY, pick.dataset.qrKind); } catch (err) { /* it just won't be remembered */ }
      close();
      showShoppingQr();   // if this kind doesn't fit, the box stays shut and says why
    });
    // Enter, or clicking away, takes what's typed and redraws the code.
    $('#qr-to').addEventListener('change', (e) => {
      const kind = qrKind();
      if (!QR_TO[kind]) return;
      try { localStorage.setItem(QR_TO[kind].key, QR_TO[kind].clean(e.target.value)); } catch (err) { /* it just won't be remembered */ }
      close();
      showShoppingQr();
    });
    $('#qr-box').addEventListener('click', (e) => { if (e.target.id === 'qr-box') close(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#qr-box').hidden) { e.stopPropagation(); close(); }
    }, true);
  }

  // The cookbook lives on this computer, but the shopping happens elsewhere,
  // so the list has to be able to leave: copied into a message or a note on
  // a phone, or printed with boxes to tick off.
  async function copyShoppingList() {
    if (!shoppingLines().length) { toast('There\'s nothing on the list to copy.'); return; }
    const text = shoppingText();
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Copied — paste it into a message or a note on your phone.');
  }

  function printShoppingList() {
    if (!shoppingLines().length) { toast('There\'s nothing on the list to print.'); return; }
    const row = (i) => {
      const amount = shownAmount(i);
      return `<li><span class="print-box"></span>${escapeHtml(itemLabel(i))}${amount ? ` <span class="print-qty">— ${escapeHtml(amount)}</span>` : ''}</li>`;
    };
    const groups = groupBySection(shoppingLines()).map(group =>
      `<div class="print-shop-group"><h3>${escapeHtml(group.name)}</h3><ul>${group.items.map(row).join('')}</ul></div>`).join('');
    $('#print-area').innerHTML = `<h2 class="page-heading">Shopping list</h2><div class="print-shop">${groups}</div>`;
    window.print();
  }

  // ---- The week planner ----
  // Recipes set against the days you'll cook them, Monday to Sunday, for
  // this week and as many weeks after it as you add. Each week is sent to
  // the shopping list on its own. Like the shopping list it's a working
  // note rather than part of the cookbook, so it's kept on this device only
  // and isn't written into the backup file.
  const PLAN_KEY = 'cookbook_plan_v1';
  const PLAN_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  // A week is seven days; a day is a list of { id, servings }, where servings
  // is how many you're making it for that day, or null for the recipe as
  // written. A day can also hold plain notes — { note: 'Leftovers' } — which
  // sit in the list like a recipe but never reach the shopping list. Weeks aren't dated: the first is this week, and when it's done
  // with you remove it and the next moves up.
  const emptyWeek = () => PLAN_DAYS.map(() => []);
  let plan = { weeks: [emptyWeek()] };

  const weekName = (w) => ['This week', 'Next week'][w] || `Week ${w + 1}`;

  function loadPlan() {
    try {
      const saved = JSON.parse(localStorage.getItem(PLAN_KEY) || 'null');
      if (!saved) return;
      // Before there were several weeks, the plan was a single one ("days").
      const weeks = Array.isArray(saved.weeks) ? saved.weeks : (Array.isArray(saved.days) ? [saved.days] : null);
      if (!weeks || !weeks.length) return;
      plan = {
        weeks: weeks.map(week => PLAN_DAYS.map((_, d) => (Array.isArray(week) && Array.isArray(week[d]) ? week[d] : [])
          .filter(e => e && (typeof e.id === 'string' || (typeof e.note === 'string' && e.note.trim())))
          .map(e => (typeof e.id === 'string'
            ? { id: e.id, servings: typeof e.servings === 'number' && e.servings > 0 ? e.servings : null }
            : { note: e.note.trim() }))))
      };
    } catch (e) { /* an empty week is fine */ }
  }

  function savePlan() {
    try { localStorage.setItem(PLAN_KEY, JSON.stringify(plan)); } catch (e) { /* not fatal */ }
  }

  // How much of a recipe one line of the plan is, as a multiple of the
  // recipe as written.
  function planFactor(recipe, entry) {
    if (!(entry.servings > 0)) return 1;
    const base = servingsBase(recipe);
    return base ? entry.servings / base.count : entry.servings;
  }

  // "1:2" → Wednesday of next week.
  function planDayAt(ref) {
    const [w, d] = String(ref).split(':').map(Number);
    return (plan.weeks[w] && plan.weeks[w][d]) || null;
  }

  // "1:2:0" → the first recipe on Wednesday of next week.
  function planEntryAt(ref) {
    const i = Number(String(ref).split(':')[2]);
    const day = planDayAt(ref);
    return day && day[i] ? { day, i, entry: day[i] } : null;
  }

  const weekCount = (week) => week.reduce((n, day) => n + day.filter(e => recipes.some(r => r.id === e.id)).length, 0);
  // Recipes and notes alike: is there anything in the week at all?
  const weekHasAnything = (week) => week.some(day => day.some(e => e.note || recipes.some(r => r.id === e.id)));

  // The planner is two panes: your recipes on the left, the weeks on the
  // right. Pick a recipe, then the day it's for — or drag it across.
  let planPicked = null;   // the recipe waiting for a day, if any
  let planNoting = null;   // "w:d" of the day whose note box is open, if any

  // Left: every recipe, by chapter, narrowed by the search box. Beside each,
  // the days it's already down for.
  function renderPlanRecipes() {
    const q = $('#plan-search').value.trim();
    const days = new Map();
    plan.weeks.forEach((week, w) => week.forEach((day, d) => day.forEach(entry => {
      if (!entry.id) return;   // a note
      if (!days.has(entry.id)) days.set(entry.id, []);
      days.get(entry.id).push(PLAN_DAYS[d].slice(0, 3) + (w ? ` wk${w + 1}` : ''));
    })));
    let html = '';
    getCategories().forEach(([cat], chapterIndex) => {
      const list = recipes.filter(r => (r.category || 'Uncategorized') === cat)
        .filter(r => matchesSearch(r, q))
        .sort((a, b) => a.title.localeCompare(b.title));
      if (!list.length) return;
      html += `<h3 class="toc-chapter"><span class="toc-swatch" style="background:${chapterColor(chapterIndex)}"></span>${escapeHtml(cat)}</h3>`;
      list.forEach(r => {
        const on = days.get(r.id);
        html += `<button type="button" class="plan-pick${r.id === planPicked ? ' picked' : ''}" draggable="true" data-plan-pick="${escapeHtml(r.id)}" aria-pressed="${r.id === planPicked}">
          <span class="plan-pick-title">${escapeHtml(r.title)}</span>${on ? `<span class="plan-pick-days">${escapeHtml(on.join(' · '))}</span>` : ''}</button>`;
      });
    });
    $('#plan-recipes').innerHTML = html
      || `<p class="empty-msg">${q ? `No recipes match "${escapeHtml(q)}".` : 'No recipes yet.'}</p>`;
  }

  // Right: the weeks, each with its seven days. With a recipe picked, every
  // day becomes somewhere to put it.
  function renderPlanWeeks() {
    const picked = recipes.find(r => r.id === planPicked);
    const several = plan.weeks.length > 1;
    $('#plan-days').innerHTML = plan.weeks.map((week, w) => {
      const dayCards = PLAN_DAYS.map((day, d) => {
        const rows = week[d].map((entry, i) => {
          if (entry.note) {
            return `<li class="plan-entry plan-note" draggable="true" data-plan-entry="${w}:${d}:${i}">
              <span class="plan-note-text">${escapeHtml(entry.note)}</span>
              <button type="button" class="shop-toggle" data-plan-remove="${w}:${d}:${i}" title="Take this note off ${day}">✕</button>
            </li>`;
          }
          const r = recipes.find(x => x.id === entry.id);
          if (!r) return '';
          return `<li class="plan-entry" draggable="true" data-plan-entry="${w}:${d}:${i}">
            <button type="button" class="shop-link plan-title" data-plan-open="${escapeHtml(r.id)}" title="Open this recipe in the book">${escapeHtml(r.title)}</button>
            ${servingsControl(r, planFactor(r, entry), 'plan', `${w}:${d}:${i}`)}
            <button type="button" class="shop-toggle" data-plan-remove="${w}:${d}:${i}" title="Take it off ${day}">✕</button>
          </li>`;
        }).join('');
        // With nothing held, a day can take a note; the box for typing one
        // replaces the link while it's open.
        const noting = planNoting === `${w}:${d}`;
        const foot = picked
          ? `<p class="plan-place">＋ Put it here</p>`
          : (noting
            ? `<form class="plan-note-form" data-plan-note-form="${w}:${d}"><input type="text" class="field-input" maxlength="60" placeholder="Leftovers, eating out…" autocomplete="off" aria-label="A note for ${day}"></form>`
            : `${rows ? '' : '<p class="plan-empty">Nothing planned</p>'}<button type="button" class="shop-link plan-note-add" data-plan-note="${w}:${d}">＋ note</button>`);
        return `<section class="plan-day${picked ? ' can-place' : ''}" data-plan-day="${w}:${d}">
          <h3 class="toc-chapter">${day}</h3>
          <ul class="plan-list">${rows}</ul>
          ${foot}
        </section>`;
      }).join('');
      const empty = !weekCount(week);
      const bare = !weekHasAnything(week);
      return `<section class="plan-week">
        <div class="plan-week-head">
          <h3 class="plan-week-title">${weekName(w)}</h3>
          <div class="plan-week-actions">
            <button type="button" class="tb-btn primary" data-plan-shop="${w}"${empty ? ' disabled' : ''}>🛒 Shopping list</button>
            <button type="button" class="tb-btn" data-plan-print="${w}"${bare ? ' disabled' : ''} title="Print this week, for the fridge">🖨 Print</button>
            <button type="button" class="tb-btn" data-plan-calendar="${w}"${bare ? ' disabled' : ''} title="Put this week's meals in Google Calendar">📅 Calendar</button>
            <button type="button" class="tb-btn" data-plan-clear="${w}"${bare ? ' disabled' : ''}>Clear</button>
            ${several ? `<button type="button" class="tb-btn" data-plan-drop="${w}" title="Take this week away; the ones after it move up">Remove week</button>` : ''}
          </div>
        </div>
        <div class="plan-days">${dayCards}</div>
      </section>`;
    }).join('');
    $('#plan-hint').innerHTML = picked
      ? `Choose a day for <strong>${escapeHtml(picked.title)}</strong>, or press Esc to put it back.`
      : 'Pick a recipe on the left, then the day it’s for. Or drag it across.';
    settlePlanPanes();
    const typing = $('#plan-days .plan-note-form input');
    if (typing) typing.focus();
  }

  // One side stays to hand while the other scrolls. With a week or two the
  // days fit the window, so they stay put while a long list of recipes goes
  // past. With several weeks it's the recipes that stay, scrolling within
  // their own column if there are more than fit.
  function settlePlanPanes() {
    const list = $('#page-plan .plan-recipes-pane');
    const weeks = $('#page-plan .plan-days-pane');
    list.classList.remove('pane-sticky', 'pane-scroll');
    weeks.classList.remove('pane-sticky');
    if (weeks.offsetHeight <= window.innerHeight - 28) weeks.classList.add('pane-sticky');
    else list.classList.add('pane-sticky', 'pane-scroll');
  }

  function renderPlan() {
    if (planPicked && !recipes.some(r => r.id === planPicked)) planPicked = null;
    renderPlanRecipes();
    renderPlanWeeks();
  }

  function openPlan() {
    // Forget recipes that have since been deleted.
    const exists = new Set(recipes.map(r => r.id));
    plan.weeks = plan.weeks.map(week => week.map(day => day.filter(e => e.note || exists.has(e.id))));
    planNoting = null;
    savePlan();
    showPage('page-plan');
    renderPlan();
  }

  // Everything planned in one week goes on the shopping list. A recipe down
  // for two days is being made twice, so its amounts are added together.
  // What a fresh shopping list for one week would be: its recipes, each at
  // the number it's planned for. Null if the week has no recipes.
  function shoppingForWeek(week) {
    const totals = new Map();
    week.forEach(day => day.forEach(entry => {
      const r = recipes.find(x => x.id === entry.id);
      if (r) totals.set(r.id, (totals.get(r.id) || 0) + planFactor(r, entry));
    }));
    if (!totals.size) return null;
    const list = Object.assign(freshShopping('list'), { chosen: [...totals.keys()] });
    totals.forEach((factor, id) => {
      // As written is left unset, so a recipe another one calls for still
      // follows it up or down.
      if (Math.abs(factor - 1) < 1e-9) return;
      const base = servingsBase(recipes.find(r => r.id === id));
      list.servings[id] = Math.round((base ? base.count * factor : factor) * 100) / 100;
    });
    return list;
  }

  async function sendPlanToShopping(w) {
    const week = plan.weeks[w];
    const list = week && shoppingForWeek(week);
    if (!list) return;
    if ((shopping.chosen.length || shopping.extras.length)
        && !await askUser(`Replace the shopping list you already have with the recipes for ${weekName(w).toLowerCase()}?`,
          { yes: 'Replace it' })) return;
    shopping = list;
    saveShopping();
    showPage('page-shopping');
    showShoppingView('list');
  }

  // A sheet for the fridge: the week's meals day by day, and if wanted the
  // shopping for them alongside. The shopping is worked out from the week
  // itself, not taken from the list on the shopping page, so printing never
  // disturbs a list you're in the middle of.
  async function printWeek(w) {
    const week = plan.weeks[w];
    if (!week) return;
    const list = shoppingForWeek(week);
    const withList = list
      ? await showDialog(`Print ${weekName(w).toLowerCase()} with its shopping list alongside, or just the meals?`, [
        { label: 'Cancel', value: null },
        { label: 'Just the meals', value: false },
        { label: 'Meals and shopping list', value: true, kind: 'primary', focus: true }
      ], null)
      : false;
    if (withList === null) return;

    const days = PLAN_DAYS.map((day, d) => {
      const lines = week[d].map(entry => {
        if (entry.note) return `<div class="print-week-note">${escapeHtml(entry.note)}</div>`;
        const r = recipes.find(x => x.id === entry.id);
        return r ? `<div>${escapeHtml(r.title)}<span class="print-qty">${escapeHtml(scaleNote(r, planFactor(r, entry)))}</span></div>` : '';
      }).join('');
      return `<tr><th>${day}</th><td>${lines}</td></tr>`;
    }).join('');

    let shop = '';
    if (withList) {
      const mine = shopping;
      shopping = list;   // borrowed for the working-out, then put straight back
      try {
        shop = groupBySection(shoppingLines()).map(group =>
          `<div class="print-shop-group"><h3>${escapeHtml(group.name)}</h3><ul>${group.items.map(i => {
            const amount = itemAmount(i);
            return `<li><span class="print-box"></span>${escapeHtml(itemLabel(i))}${amount ? ` <span class="print-qty">— ${escapeHtml(amount)}</span>` : ''}</li>`;
          }).join('')}</ul></div>`).join('');
      } finally {
        shopping = mine;
      }
    }
    $('#print-area').innerHTML = `<h2 class="page-heading">${weekName(w)}</h2>
      <div class="print-week${withList ? ' with-list' : ''}">
        <table class="print-week-days"><tbody>${days}</tbody></table>
        ${withList ? `<div class="print-week-list"><h3 class="print-week-list-title">Shopping</h3><div class="print-shop">${shop}</div></div>` : ''}
      </div>`;
    window.print();
  }

  // ---- A week in the calendar ----
  // A week's meals as a calendar file (.ics) to import into Google Calendar,
  // or any other calendar: one all-day event for each recipe or note. Weeks
  // aren't dated, so this week is taken to be the one we're in now, and the
  // dates are shown before anything is made, in case the plan is older.
  const atDay = (date, n) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
  const icsDate = (date) => `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  const shortDate = (date) => date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  function weekMonday(w) {
    const now = new Date();
    return atDay(now, 7 * w - (now.getDay() + 6) % 7);
  }
  const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  // The format wants lines of at most 75 bytes; longer ones carry on in the
  // next line, which starts with a space.
  function icsFold(line) {
    const bytes = new TextEncoder();
    const parts = [];
    let part = '', size = 0;
    for (const ch of line) {
      const n = bytes.encode(ch).length;
      if (size + n > (parts.length ? 74 : 75)) { parts.push(part); part = ''; size = 0; }
      part += ch;
      size += n;
    }
    parts.push(part);
    return parts.join('\r\n ');
  }
  // Each event keeps the same name (UID) every time the week is put in the
  // calendar, so the calendar can tell it's one it already has.
  const shortHash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7).toString(36);
  function weekCalendar(w, monday) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const used = new Map();
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//My Cookbook//Week planner//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
    plan.weeks[w].forEach((day, d) => day.forEach(entry => {
      const r = entry.note ? null : recipes.find(x => x.id === entry.id);
      if (!entry.note && !r) return;
      const title = r ? r.title + scaleNote(r, planFactor(r, entry)) : entry.note;
      const date = atDay(monday, d);
      const key = `${icsDate(date)}-${r ? 'recipe-' + shortHash(r.id) : 'note-' + shortHash(entry.note)}`;
      used.set(key, (used.get(key) || 0) + 1);
      lines.push('BEGIN:VEVENT', `UID:${key}-${used.get(key)}@my-cookbook`, `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${icsDate(date)}`, `DTEND;VALUE=DATE:${icsDate(atDay(date, 1))}`,
        `SUMMARY:${icsText(title)}`, 'TRANSP:TRANSPARENT', 'END:VEVENT');
    }));
    lines.push('END:VCALENDAR');
    return lines.map(icsFold).join('\r\n') + '\r\n';
  }
  // Google Calendar's own Import & export page. A web page can't fill in
  // another site or pick a file for it, so the file is downloaded and that
  // page opened beside it, leaving three clicks there.
  const GOOGLE_IMPORT = 'https://calendar.google.com/calendar/r/settings/export';
  const isoDay = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const mondayOf = (date) => atDay(date, -((date.getDay() + 6) % 7));
  function dayFromBox(value) {
    const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value || '');
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  }
  // Weeks in the planner aren't dated, so it asks which week this is,
  // starting from the Monday of the week it would be counting from today.
  // Any day picked stands for the Monday of its week.
  async function calendarWeek(w) {
    const week = plan.weeks[w];
    if (!week || !weekHasAnything(week)) return;
    const fileFor = (monday) => `meals-${isoDay(monday)}.ics`;
    const spanFor = (monday) => `${shortDate(monday)} to ${shortDate(atDay(monday, 6))}`;
    const suggested = weekMonday(w);
    const show = () => {
      const day = dayFromBox($('#cal-week').value);
      $('#cal-week-span').textContent = day ? spanFor(mondayOf(day)) : 'Choose a date';
      $('#cal-week-file').textContent = day ? fileFor(mondayOf(day)) : 'the meals file';
    };
    const live = (e) => { if (e.target.id === 'cal-week') show(); };
    document.addEventListener('input', live);
    document.addEventListener('change', live);
    let chosen;
    try {
      chosen = await showDialog(`Add ${weekName(w).toLowerCase()} to Google Calendar?`, [
        { label: 'Cancel', value: null },
        { label: 'Add to Google Calendar', kind: 'primary', focus: true, value: (box) => box.querySelector('#cal-week').value }
      ], null, `<label class="cal-week">Which week is it? Week starting
          <input type="date" id="cal-week" class="field-input" value="${isoDay(suggested)}" min="2020-01-06" step="7"></label>
        <p class="cal-week-span" id="cal-week-span">${escapeHtml(spanFor(suggested))}</p>
        <p>Google Calendar will open. There:<br>1. Click “Select file from your computer”.<br>
          2. Choose <b id="cal-week-file">${escapeHtml(fileFor(suggested))}</b>. It will be at the top of your Downloads.<br>3. Click Import.</p>`);
    } finally {
      document.removeEventListener('input', live);
      document.removeEventListener('change', live);
    }
    if (chosen === null) return;
    const picked = dayFromBox(chosen);
    if (!picked) { toast('Choose the week first, then press Add to Google Calendar.'); return; }
    const monday = mondayOf(picked);
    const file = fileFor(monday);
    if (plan.weeks[w] !== week) return;   // the plan changed while the question was up
    const blob = new Blob([weekCalendar(w, monday)], { type: 'text/calendar' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const tab = window.open(GOOGLE_IMPORT, '_blank');
    if (tab) tab.opener = null;
    else toast(`${file} is in your Downloads. Open Google Calendar and import it from Settings.`);
  }

  function wirePlan() {
    loadPlan();
    const days = $('#plan-days');
    const list = $('#plan-recipes');
    $('#btn-plan').onclick = () => { planPicked = null; $('#plan-search').value = ''; openPlan(); };
    $('#btn-plan-close').onclick = () => showPage('page-book');
    $('#btn-plan-add-week').onclick = () => {
      plan.weeks.push(emptyWeek());
      savePlan();
      renderPlan();
      const added = $$('#plan-days .plan-week').pop();
      if (added) added.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };
    $('#plan-search').addEventListener('input', () => { renderPlanRecipes(); settlePlanPanes(); });
    window.addEventListener('resize', debounce(() => {
      if ($('#page-plan').classList.contains('active')) settlePlanPanes();
    }, 150));

    // Picking: click a recipe to hold it, click it again to let it go.
    list.addEventListener('click', (e) => {
      const pick = e.target.closest('[data-plan-pick]');
      if (!pick) return;
      planPicked = planPicked === pick.dataset.planPick ? null : pick.dataset.planPick;
      renderPlan();
    });

    days.addEventListener('change', (e) => {
      // A servings box left empty goes back to the recipe as written.
      const serves = e.target.closest('[data-plan-serves]');
      const at = serves && planEntryAt(serves.dataset.planServes);
      if (at && !(Number(serves.value) > 0)) { at.entry.servings = null; savePlan(); renderPlanWeeks(); }
    });
    days.addEventListener('input', (e) => {
      const serves = e.target.closest('[data-plan-serves]');
      const at = serves && planEntryAt(serves.dataset.planServes);
      if (at && Number(serves.value) > 0) { at.entry.servings = Number(serves.value); savePlan(); }
    });
    // Clearing or removing a week waits for an answer first. The week is
    // held on to itself, not its position, in case the plan changed while
    // the question was up.
    const clearWeek = async (w) => {
      const week = plan.weeks[w];
      if (!await askUser(`Clear everything planned for ${weekName(w).toLowerCase()}?`, { yes: 'Clear week', danger: true })) return;
      const at = plan.weeks.indexOf(week);
      if (at < 0) return;
      plan.weeks[at] = emptyWeek();
      savePlan();
      renderPlan();
    };
    const removeWeek = async (w) => {
      const week = plan.weeks[w];
      if (weekHasAnything(week)
          && !await askUser(`Remove ${weekName(w).toLowerCase()} and what's planned in it? The weeks after it move up.`,
            { yes: 'Remove week', danger: true })) return;
      const at = plan.weeks.indexOf(week);
      if (at < 0) return;
      plan.weeks.splice(at, 1);
      if (!plan.weeks.length) plan.weeks.push(emptyWeek());
      savePlan();
      renderPlan();
    };

    days.addEventListener('click', (e) => {
      // A week's own buttons.
      const shop = e.target.closest('[data-plan-shop]');
      if (shop) { sendPlanToShopping(Number(shop.dataset.planShop)); return; }
      const print = e.target.closest('[data-plan-print]');
      if (print) { printWeek(Number(print.dataset.planPrint)); return; }
      const calendar = e.target.closest('[data-plan-calendar]');
      if (calendar) { calendarWeek(Number(calendar.dataset.planCalendar)); return; }
      const clear = e.target.closest('[data-plan-clear]');
      if (clear) { clearWeek(Number(clear.dataset.planClear)); return; }
      const noteLink = e.target.closest('[data-plan-note]');
      if (noteLink) { planNoting = noteLink.dataset.planNote; renderPlanWeeks(); return; }
      const drop = e.target.closest('[data-plan-drop]');
      if (drop) { removeWeek(Number(drop.dataset.planDrop)); return; }
      const step = e.target.closest('[data-plan-step]');
      if (step) {
        const at = planEntryAt(step.dataset.planFor);
        const input = step.parentElement.querySelector('[data-plan-serves]');
        if (!at || !input) return;
        const size = Number(input.step) || 1;
        const next = Math.max(size, (Number(input.value) || size) + Number(step.dataset.planStep) * size);
        at.entry.servings = Math.round(next * 100) / 100;
        input.value = at.entry.servings;
        savePlan();
        return;
      }
      const remove = e.target.closest('[data-plan-remove]');
      if (remove) {
        const at = planEntryAt(remove.dataset.planRemove);
        if (at) { at.day.splice(at.i, 1); savePlan(); renderPlan(); }
        return;
      }
      if (e.target.closest('input')) return;
      // Placing: with a recipe held, a click anywhere on a day puts it there.
      const day = e.target.closest('.plan-day');
      const target = day && planDayAt(day.dataset.planDay);
      if (target && planPicked) {
        target.push({ id: planPicked, servings: null });
        savePlan();
        planPicked = null;
        renderPlan();
        return;
      }
      const open = e.target.closest('[data-plan-open]');
      if (open) { clearXrefTrail(); openRecipe(open.dataset.planOpen); }
    });

    // A day's note: Enter adds it, Esc or clicking away gives up on it.
    days.addEventListener('submit', (e) => {
      const form = e.target.closest('[data-plan-note-form]');
      if (!form) return;
      e.preventDefault();
      const text = form.querySelector('input').value.trim();
      const day = planDayAt(form.dataset.planNoteForm);
      if (text && day) { day.push({ note: text }); savePlan(); }
      planNoting = null;
      renderPlan();
    });
    let pressing = false;
    document.addEventListener('pointerdown', () => { pressing = true; }, true);
    ['pointerup', 'pointercancel'].forEach(type =>
      document.addEventListener(type, () => { pressing = false; }, true));
    days.addEventListener('focusout', (e) => {
      if (!e.target.closest('[data-plan-note-form]') || planNoting == null) return;
      const text = e.target.value.trim();
      const day = planDayAt(planNoting);
      if (text && day) { day.push({ note: text }); savePlan(); }
      planNoting = null;
      // If a click took the focus, redraw once that click has landed, so
      // whatever was clicked is still there to be clicked.
      const redraw = () => setTimeout(renderPlan, 0);
      if (pressing) document.addEventListener('pointerup', redraw, { once: true, capture: true });
      else redraw();
    });

    // Dragging: a recipe from the list onto a day, or a planned one from day
    // to day (in any week, or to another place in its own day).
    let dragging = null;   // { pick: recipeId } or { entry: "w:d:i" }
    const dayUnder = (e) => e.target.closest && e.target.closest('.plan-day');
    const clearTargets = () => $$('#plan-days .drop-target').forEach(el => el.classList.remove('drop-target'));
    const start = (e, what, el) => {
      dragging = what;
      el.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', what.pick || what.entry);
      }
    };
    list.addEventListener('dragstart', (e) => {
      const pick = e.target.closest('[data-plan-pick]');
      if (pick) start(e, { pick: pick.dataset.planPick }, pick);
    });
    days.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.plan-entry');
      if (row) start(e, { entry: row.dataset.planEntry }, row);
    });
    days.addEventListener('dragover', (e) => {
      const day = dragging && dayUnder(e);
      if (!day) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      if (!day.classList.contains('drop-target')) { clearTargets(); day.classList.add('drop-target'); }
    });
    days.addEventListener('drop', (e) => {
      const day = dragging && dayUnder(e);
      const target = day && planDayAt(day.dataset.planDay);
      if (!target) return;
      e.preventDefault();
      if (dragging.pick) {
        target.push({ id: dragging.pick, servings: null });
      } else {
        const from = planEntryAt(dragging.entry);
        if (!from) return;
        // Lands above whichever line the pointer is in the top half of.
        const rows = [...day.querySelectorAll('.plan-entry')];
        const before = rows.find(el => {
          const box = el.getBoundingClientRect();
          return e.clientY < box.top + box.height / 2;
        });
        let index = before ? Number(before.dataset.planEntry.split(':')[2]) : target.length;
        from.day.splice(from.i, 1);
        if (target === from.day && from.i < index) index--;
        target.splice(index, 0, from.entry);
      }
      savePlan();
    });
    const finish = () => { dragging = null; planPicked = null; renderPlan(); };
    list.addEventListener('dragend', finish);
    days.addEventListener('dragend', finish);
  }

  function wireShopping() {
    loadShopping();
    $('#btn-shopping').onclick = openShopping;
    $('#shopping-recipes').addEventListener('change', (e) => {
      const box = e.target.closest('[data-shop-id]');
      if (box) return toggleShoppingRecipe(box.dataset.shopId);
      // A servings box left empty goes back to the recipe as written.
      const serves = e.target.closest('[data-shop-serves]');
      if (serves && !(Number(serves.value) > 0)) setShoppingServings(serves.dataset.shopServes, 0);
    });
    $('#shopping-recipes').addEventListener('input', (e) => {
      const serves = e.target.closest('[data-shop-serves]');
      if (serves && Number(serves.value) > 0) setShoppingServings(serves.dataset.shopServes, Number(serves.value), serves);
    });
    $('#shopping-recipes').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-shop-step]');
      if (btn) stepShoppingServings(btn.dataset.shopFor, Number(btn.dataset.shopStep));
    });
    // What you've crossed off is kept when you go back to add a recipe;
    // only "Start over" clears it.
    $('#btn-shop-make').onclick = () => showShoppingView('list');
    $('#btn-shop-back').onclick = () => showPage('page-book');
    $('#btn-shop-change').onclick = () => showShoppingView('pick');
    $('#btn-shop-copy').onclick = copyShoppingList;
    $('#btn-shop-print').onclick = printShoppingList;
    $('#btn-shop-clear').onclick = async () => {
      if (!await askUser('Clear this shopping list and start again?', { yes: 'Start over', danger: true })) return;
      shopping = freshShopping();
      saveShopping();
      showShoppingView('pick');
    };
    $('#shop-add').addEventListener('submit', (e) => {
      e.preventDefault();
      const box = $('#shop-add-input');
      const text = box.value.trim();
      if (!text) return;
      shopping.extras.push(text);
      const index = shopping.extras.length - 1;
      const landed = currentShoppingItems().find(i => i.added.includes(index));
      // You asked for it, so it goes on the list even if it's a staple or
      // was crossed off earlier.
      if (landed) setOnList(landed.key, true);
      saveShopping();
      box.value = '';
      renderShoppingList();
      box.focus();
      // Say where it went — on a long list it may be well below the box.
      const group = landed && [[UNSORTED, 'Not sorted yet'], ...SHOP_SECTIONS].find(([id]) => id === sectionOf(landed));
      toast(landed ? `Added ${itemLabel(landed)} under ${group[1]}.` : 'Added.');
    });
    // Enter in an amount box finishes the edit rather than doing nothing.
    $('#shopping-result').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.closest('[data-shop-amount]')) { e.preventDefault(); e.target.blur(); }
    });
    $('#shopping-result').addEventListener('change', (e) => {
      const amountBox = e.target.closest('[data-shop-amount]');
      if (amountBox) {
        // Updated in place, not redrawn: tabbing to the next box must not
        // have that box swapped out from under the cursor.
        const key = amountBox.dataset.shopAmount;
        const item = currentShoppingItems().find(i => i.key === key);
        const calculated = item ? itemAmount(item) : '';
        const typed = amountBox.value.trim();
        // Cleared means "no amount", and stays that way.
        if (typed === calculated) delete shopping.amounts[key]; else shopping.amounts[key] = typed;
        saveShopping();
        const edited = Object.prototype.hasOwnProperty.call(shopping.amounts, key);
        amountBox.value = typed;
        amountBox.size = Math.max(5, amountBox.value.length + 1);
        amountBox.classList.toggle('edited', edited);
        amountBox.title = edited ? AMOUNT_EDITED_TIP : AMOUNT_TIP;
        return;
      }
      const stapleBox = e.target.closest('[data-shop-staple-box]');
      if (stapleBox) {
        const item = currentShoppingItems().find(i => i.key === stapleBox.dataset.shopStapleBox);
        if (!item) return;
        setStaple(item.key, item.name, stapleBox.checked);
        combining = null;
        renderShoppingList();
        if (stapleBox.checked) toast(`${itemLabel(item)} is now a staple — it starts under “Already have”.`);
        return;
      }
      const place = e.target.closest('[data-shop-section-for]');
      if (place) {
        if (!place.value) return;
        setItemSection(place.dataset.shopSectionFor, place.value);
        combining = null;
        renderShoppingList();
        return;
      }
      const select = e.target.closest('[data-shop-combine-into]');
      if (!select || !select.value) return;
      const into = currentShoppingItems().find(i => i.key === select.value);
      if (!into) return;
      combineShoppingItems(select.dataset.shopCombineInto, into);
      combining = null;
      renderShoppingList();
      toast(`Combined with ${itemLabel(into)} — remembered for future lists.`);
    });
    $('#shopping-result').addEventListener('click', (e) => {
      const combine = e.target.closest('[data-shop-combine]');
      if (combine) {
        combining = combining === combine.dataset.shopCombine ? null : combine.dataset.shopCombine;
        renderShoppingList();
        const select = combining && $('#shopping-items .shop-panel [data-shop-combine-cancel]');
        if (select) select.closest('.shop-panel').querySelector('select').focus();
        return;
      }
      if (e.target.closest('[data-shop-combine-cancel]')) { combining = null; renderShoppingList(); return; }
      const split = e.target.closest('[data-shop-split]');
      if (split) { splitShoppingItem(split.dataset.shopSplit); renderShoppingList(); return; }
      const reset = e.target.closest('[data-shop-amount-reset]');
      if (reset) {
        delete shopping.amounts[reset.dataset.shopAmountReset];
        saveShopping();
        renderShoppingList();
        return;
      }
      const star = e.target.closest('[data-shop-staple]');
      if (star) {
        const item = currentShoppingItems().find(i => i.key === star.dataset.shopStaple);
        if (item) { setStaple(item.key, item.name, !isStaple(item.key)); renderShoppingList(); }
        return;
      }
      if (e.target.closest('#btn-shop-staples')) { openStaples(); return; }
      const btn = e.target.closest('[data-shop-key]');
      if (!btn) return;
      const key = btn.dataset.shopKey;
      const own = currentShoppingItems().find(i => i.key === key && isOwnItem(i) && !isOffList(key));
      if (own) {
        // Yours alone: take what you typed back off (last first, so the
        // earlier positions still point at the right lines).
        own.added.slice().sort((a, b) => b - a).forEach(index => shopping.extras.splice(index, 1));
        delete shopping.amounts[key];
        shopping.removed = shopping.removed.filter(k => k !== key);
        shopping.wanted = shopping.wanted.filter(k => k !== key);
      } else {
        setOnList(key, isOffList(key));
      }
      saveShopping();
      renderShoppingList();
    });
  }

  // ---- Staples page ----
  // The whole list of staples in one place, including ones that aren't on
  // the shopping list in front of you, to add to or prune.
  let staplesCameFrom = 'book';

  function renderStaples() {
    const entries = Object.entries(shoppingStaples)
      .sort((a, b) => a[1].localeCompare(b[1], undefined, { sensitivity: 'base' }));
    $('#staples-list').innerHTML = entries.length
      ? entries.map(([key, name]) => `<li class="shop-item">
          <div class="shop-main"><span class="shop-name">${escapeHtml(name.charAt(0).toUpperCase() + name.slice(1))}</span></div>
          <div class="shop-buttons"><button type="button" class="shop-toggle" data-staple-remove="${escapeHtml(key)}" title="No longer a staple">✕</button></div>
        </li>`).join('')
      : '<li class="empty-msg">No staples yet. Add one above, or use the ★ beside anything under “Already have” on a shopping list.</li>';
  }

  function openStaples() {
    staplesCameFrom = $('#page-shopping').classList.contains('active') ? 'shopping' : 'book';
    showPage('page-staples');
    renderStaples();
  }

  function closeStaples() {
    if (staplesCameFrom === 'shopping') openShopping(); else showPage('page-book');
  }

  function wireStaples() {
    $('#btn-staples').onclick = openStaples;
    $('#btn-staples-done').onclick = closeStaples;
    $('#staple-add').addEventListener('submit', (e) => {
      e.preventDefault();
      const box = $('#staple-add-input');
      const text = box.value.trim();
      if (!text) return;
      // Read the way a shopping line is, so it's filed under the same name
      // the list will use ("fresh coriander" → coriander), and follows any
      // pairing you've made.
      const read = parseIngredient(text);
      const entries = read.length ? read : [{ key: nameKey(text), name: text }];
      entries.forEach(entry => {
        const merged = resolveMerge(entry.key);
        shoppingStaples[merged ? merged.key : entry.key] = merged ? merged.name : entry.name;
      });
      saveShoppingMemory();
      box.value = '';
      renderStaples();
      box.focus();
    });
    $('#staples-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-staple-remove]');
      if (!btn) return;
      delete shoppingStaples[btn.dataset.stapleRemove];
      saveShoppingMemory();
      renderStaples();
    });
  }

  // ---- Chapter order ----
  // The book groups recipes by category; this page decides which category
  // comes first. Arrows are the primary control (they work on a touchscreen
  // and from the keyboard); dragging is the same operation by hand.

  function renderCategoriesPage() {
    const list = $('#category-order-list');
    const cats = getCategories();
    list.innerHTML = '';

    if (!cats.length) {
      list.innerHTML = `<li class="cat-empty">No categories yet — they appear here once your recipes have some.</li>`;
      return;
    }

    cats.forEach(([cat, count], i) => {
      const row = document.createElement('li');
      row.className = 'cat-row';
      row.draggable = true;
      row.dataset.category = cat;
      row.innerHTML = `
        <span class="cat-grip" aria-hidden="true">⠿</span>
        <span class="cat-name">${escapeHtml(cat)}</span>
        <span class="cat-count">${count} recipe${count === 1 ? '' : 's'}</span>
        <span class="cat-moves">
          <button type="button" class="cat-move" data-dir="-1" title="Move up"${i === 0 ? ' disabled' : ''}>▲</button>
          <button type="button" class="cat-move" data-dir="1" title="Move down"${i === cats.length - 1 ? ' disabled' : ''}>▼</button>
        </span>`;
      list.appendChild(row);
    });
  }

  function moveCategory(cat, dir) {
    const order = getCategories().map(([c]) => c);
    const from = order.indexOf(cat);
    const to = from + dir;
    if (from === -1 || to < 0 || to >= order.length) return;
    order[from] = order[to];
    order[to] = cat;
    setCategoryOrder(order);
    renderCategoriesPage();
  }

  function commitDraggedOrder() {
    const order = $$('#category-order-list .cat-row').map(el => el.dataset.category);
    if (order.length) setCategoryOrder(order);
    renderCategoriesPage();
  }

  function openCategoriesPage() {
    renderCategoriesPage();
    showPage('page-categories');
  }

  function wireCategoriesPage() {
    const list = $('#category-order-list');

    list.addEventListener('click', (e) => {
      const btn = e.target.closest('.cat-move');
      if (!btn) return;
      const row = btn.closest('.cat-row');
      moveCategory(row.dataset.category, Number(btn.dataset.dir));
    });

    // Drag-and-drop: the row is moved in the DOM as you go so the list
    // shows where it will land, then the resulting order is saved on drop.
    let dragging = null;
    list.addEventListener('dragstart', (e) => {
      dragging = e.target.closest('.cat-row');
      if (!dragging) return;
      dragging.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragging.dataset.category);
    });
    list.addEventListener('dragover', (e) => {
      if (!dragging) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const others = $$('#category-order-list .cat-row').filter(el => el !== dragging);
      const before = others.find(el => {
        const box = el.getBoundingClientRect();
        return e.clientY < box.top + box.height / 2;
      });
      if (before) list.insertBefore(dragging, before);
      else list.appendChild(dragging);
    });
    list.addEventListener('drop', (e) => e.preventDefault());
    list.addEventListener('dragend', () => {
      if (!dragging) return;
      dragging.classList.remove('dragging');
      dragging = null;
      commitDraggedOrder();
    });

    $('#btn-cat-alpha').onclick = () => {
      setCategoryOrder(getCategories().map(([c]) => c).sort((a, b) => a.localeCompare(b)));
      renderCategoriesPage();
      toast('Chapters sorted A–Z.');
    };
    $('#btn-cat-done').onclick = rebuildAndShowContents;
  }

  // ---- Recipe photos ----
  // Held while the form is open: the src to preview, plus the JPEG bytes if
  // a new file was picked (not yet stored anywhere).
  let formPhotoSrc = null;
  let formPhotoBase64 = null;
  const PHOTO_MAX_EDGE = 1400;

  // Re-encode in the browser before storing: phone photos are several MB,
  // which is far too much for localStorage in the file:// fallback and
  // wasteful even as a file.
  function processPhoto(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('could not read file'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('not an image'));
        img.onload = () => {
          const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          // The size comes back with it: the album frames each photograph to
          // its own proportions, and pagination has to know the height before
          // anything has loaded.
          resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.82), w: canvas.width, h: canvas.height });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // With the server running a photo becomes a real file in images/ and the
  // recipe just stores its path; opened straight off disk there's nowhere to
  // put it, so the recipe carries the image inline instead.
  async function storePhoto(dataUrl) {
    const base64 = dataUrl.split(',')[1];
    if (serverBackup) {
      try {
        const res = await fetch('image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: base64 })
        });
        if (res.ok) {
          const out = await res.json();
          if (out && out.path) return out.path;
        }
      } catch (e) {
        console.error('Photo upload failed, keeping it in the recipe instead', e);
      }
    }
    return dataUrl;
  }

  function forgetPhoto(src) {
    if (!serverBackup || !src || !src.startsWith('images/')) return;
    fetch('image/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: src })
    }).catch(() => {});
  }

  function renderPhotoField() {
    const preview = $('#photo-preview');
    const remove = $('#btn-remove-photo');
    if (formPhotoSrc) {
      preview.src = formPhotoSrc;
      preview.hidden = false;
      remove.hidden = false;
      $('#btn-choose-photo').textContent = '🖼 Choose a different photo…';
    } else {
      preview.removeAttribute('src');
      preview.hidden = true;
      remove.hidden = true;
      $('#btn-choose-photo').textContent = '🖼 Choose a photo…';
    }
  }

  // ---- Inserting a cross-reference from the form ----
  // Typing [[Title]] by hand means remembering the exact title, so the picker
  // drops one in for you. It goes into whichever of the free-text fields you
  // were last typing in, at the cursor, which keeps it to one control instead
  // of an insert button beside every field.
  let lastTextField = null;

  function fillXrefPicker(currentId) {
    const sel = $('#f-xref');
    if (!sel) return;
    const others = recipes
      .filter(r => r.id !== currentId)
      .sort((a, b) => a.title.localeCompare(b.title));
    sel.innerHTML = others.length
      ? others.map(r => `<option value="${escapeHtml(r.title)}">${escapeHtml(r.title)}</option>`).join('')
      : '<option value="">No other recipes yet</option>';
    sel.disabled = !others.length;
    $('#btn-insert-xref').disabled = !others.length;
  }

  function insertXrefIntoField() {
    const sel = $('#f-xref');
    const title = sel && sel.value;
    if (!title) return;
    const el = lastTextField || $('#f-ingredients');
    const token = `[[${title}]]`;
    const start = el.selectionStart != null ? el.selectionStart : el.value.length;
    const end = el.selectionEnd != null ? el.selectionEnd : start;
    el.value = el.value.slice(0, start) + token + el.value.slice(end);
    const caret = start + token.length;
    el.focus();
    el.setSelectionRange(caret, caret);
    autoGrow(el);
    lastTextField = el;
  }

  // Grow to fit, so the form has no inner scrollbars competing with the page.
  function autoGrow(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }

  // ---- Pasting a recipe ----
  // "📋 Paste a recipe" on the form fills it in from what's been copied: a
  // recipe the Copy to Cookbook bookmark (recipe-grabber.js) took from a
  // website, or plain text copied from anywhere. Nothing is saved until Save
  // is pressed, so a paste that goes wrong costs nothing. All of it came from
  // another website, so it only ever goes into the form's boxes as text.
  const PASTE_MARK = 'myCookbookRecipe';

  // Text from a website, as plain words: tags dropped, entities read, and
  // line breaks kept where the page had them.
  function plainWords(value) {
    if (value == null || typeof value === 'object') return '';
    const html = String(value).replace(/<br\s*\/?>|<\/(p|li|div|h\d)>/gi, '\n');
    const text = /[<&]/.test(html) ? new DOMParser().parseFromString(html, 'text/html').body.textContent : html;
    return text.replace(/\r/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ')
      .split('\n').map(s => s.trim()).filter(Boolean).join('\n');
  }
  const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const linesOf = (v) => asList(v).flatMap(x => plainWords(x).split('\n')).filter(Boolean);

  // Steps come as text, lists of text, steps ({ text }) or sections of steps
  // ({ name, itemListElement }). A section's name becomes a line of its own.
  function stepLines(v, out = []) {
    for (const s of asList(v)) {
      if (typeof s === 'string') out.push(...linesOf(s));
      else if (s && typeof s === 'object') {
        if (s.itemListElement) {
          if (s.name) out.push(plainWords(s.name).replace(/:?$/, ':'));
          stepLines(s.itemListElement, out);
        } else out.push(...linesOf(s.text || s.name || ''));
      }
    }
    return out.map(tidyStep).filter(Boolean);
  }
  // "Step 2", "2." and the like are the book's job, not the text's.
  const tidyStep = (s) => (/^(step\s*)?\d+[.):]?$/i.test(s) ? '' : s.replace(/^(step\s*\d+[.):]?|\d+[.)])\s+/i, '').trim());
  const tidyIngredient = (s) => s.replace(/^[•\-–*▢□☐·●◦]\s*/, '').trim();

  // "PT1H30M" → "1 hr 30 min". Anything else is kept as it was written.
  function readDuration(v) {
    const s = plainWords(asList(v)[0]);
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:[\d.]+S)?)?$/i.exec(s);
    if (!m) return s.slice(0, 40);
    const mins = (Number(m[1]) || 0) * 1440 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
    if (!mins) return '';
    const h = Math.floor(mins / 60), min = mins % 60;
    return [h ? `${h} hr` : '', min ? `${min} min` : ''].filter(Boolean).join(' ');
  }

  // "Serves 4", "4 servings", "2 or 4 servings" → "4", "4", "2"; "Makes 12
  // cookies" → "12 cookies". A plain number is what lets the shopping list
  // and planner scale it.
  function readServings(v) {
    const all = asList(v).map(plainWords).filter(Boolean);
    const s = all.find(x => /\d/.test(x)) || all[0] || '';
    const n = s.match(/\d+(?:\.\d+)?/);
    if (!n) return s.slice(0, 40);
    if (/^(serves|servings?|yield|portions?)?[:\s]*\d+(\.\d+)?(\s*(-|–|to|or)\s*\d+)?\s*(servings?|people|persons|portions?)?$/i.test(s)) return n[0];
    const makes = s.match(/^(?:makes|yield)?[:\s]*(\d+(?:\.\d+)?\s*[a-z][a-z ]*)$/i);
    return makes ? makes[1].trim().slice(0, 40) : n[0];
  }

  // A chapter the site names is only used if the book has one by that name,
  // so pasting never starts new chapters by itself.
  function matchingChapter(v) {
    const names = getCategories().map(([cat]) => cat);
    for (const c of asList(v).map(plainWords)) {
      const hit = names.find(n => n.toLowerCase() === c.toLowerCase());
      if (hit) return hit;
    }
    return '';
  }

  // Plain text, copied from anywhere: a title, then ingredients and a method,
  // found by their headings if it has them, or by which lines start with an
  // amount if it hasn't.
  function readPlainRecipe(text) {
    const lines = plainWords(text).split('\n').filter(Boolean);
    if (!lines.length) return null;
    const ING = /^(ingredients?|(?:what )?you(?:'|’)?ll need|(?:what )?you will need|what you need)\b[^.]{0,25}$/i;
    const STEP = /^(method|instructions?|directions?|steps|preparation|how to (?:make|cook)(?: it)?|cooking instructions)\b[^.]{0,20}$/i;
    const meta = { servings: /^(?:serves|servings|makes|yield)\b[:\s]*(.+)$/i, prep: /^prep(?:aration)?(?: time)?\b[:\s]+(.+)$/i, cook: /^cook(?:ing)?(?: time)?\b[:\s]+(.+)$/i };
    const out = { title: '', servings: '', prep: '', cook: '', ingredients: [], instructions: [] };
    const isMeta = (line) => Object.entries(meta).some(([key, re]) => {
      const m = re.exec(line);
      if (!m || out[key]) return !!m;
      out[key] = key === 'servings' ? readServings(line) : m[1].trim().slice(0, 40);
      return true;
    });
    const iIng = lines.findIndex(l => l.length < 40 && ING.test(l));
    const iStep = lines.findIndex(l => l.length < 40 && STEP.test(l));
    const firstHead = Math.min(...[iIng, iStep].filter(i => i >= 0), lines.length);
    lines.slice(0, firstHead).forEach(line => { if (!isMeta(line) && !out.title && line.length <= 120) out.title = line; });
    const section = (from, other) => lines.slice(from + 1, other > from ? other : lines.length);
    if (iIng >= 0 || iStep >= 0) {
      if (iIng >= 0) out.ingredients = section(iIng, iStep).filter(l => !isMeta(l)).map(tidyIngredient).filter(Boolean);
      if (iStep >= 0) out.instructions = section(iStep, iIng).filter(l => !isMeta(l)).map(tidyStep).filter(Boolean);
    } else {
      // No headings: lines that start with an amount and read like a list are
      // ingredients; the rest is method.
      const AMOUNT = /^([•\-–*·]\s*)?(\d|[½¼¾⅓⅔⅛]|(a|an|one|two|three|four|half|a few|some)\s|(pinch|handful|splash|dash|knob|bunch|sprig|clove|can|tin|jar)s?\b)/i;
      lines.slice(firstHead === lines.length ? 1 : firstHead).forEach(line => {
        if (isMeta(line)) return;
        if (AMOUNT.test(line) && line.length < 90 && !/[.!]$/.test(line) && !out.instructions.length) out.ingredients.push(tidyIngredient(line));
        else out.instructions.push(tidyStep(line));
      });
      out.instructions = out.instructions.filter(Boolean);
    }
    return out.title || out.ingredients.length || out.instructions.length ? out : null;
  }

  // What was copied, as the form's fields; null if it isn't a recipe at all.
  function readPastedRecipe(text) {
    let got = null;
    try { got = JSON.parse(text); } catch (e) { /* plain text */ }
    if (!got || typeof got !== 'object' || !got[PASTE_MARK]) return readPlainRecipe(text);
    const fromText = got.text ? readPlainRecipe(got.text) : null;
    const total = readDuration(got.totalTime);
    const r = fromText || {
      title: plainWords(got.name).replace(/\n/g, ' ').slice(0, 150),
      servings: readServings(got.recipeYield),
      prep: readDuration(got.prepTime),
      cook: readDuration(got.cookTime) || (total && !readDuration(got.prepTime) ? `${total} in all` : ''),
      ingredients: linesOf(got.recipeIngredient).map(tidyIngredient).filter(Boolean),
      instructions: stepLines(got.recipeInstructions)
    };
    r.category = fromText ? '' : matchingChapter(got.recipeCategory);
    r.source = plainWords(got.source).replace(/\n/g, ' ').slice(0, 300);
    // The photo, already made small by the bookmark, or else where to find it.
    r.image = typeof got.image === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(got.image) ? got.image : '';
    r.imageUrl = typeof got.imageUrl === 'string' && /^https?:\/\//i.test(got.imageUrl) ? got.imageUrl : '';
    return r;
  }

  // The photo goes through the same shrinking as one picked by hand. Many
  // sites won't let another page fetch their photos; then there's just no
  // photo, and one can be added as usual.
  async function pastedPhoto(r) {
    let blob = null;
    try {
      if (r.image) blob = await (await fetch(r.image)).blob();
      else if (r.imageUrl) {
        const got = await fetch(r.imageUrl, { mode: 'cors', credentials: 'omit' });
        if (got.ok) blob = await got.blob();
      }
    } catch (e) { blob = null; }
    if (!blob || !/^image\//.test(blob.type)) return null;
    try { return (await processPhoto(blob)).dataUrl; } catch (e) { return null; }
  }

  async function pasteRecipe() {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch (e) { text = ''; }
    let r = text ? readPastedRecipe(text) : null;
    const fromBookmark = !!r && /"myCookbookRecipe"\s*:/.test(text);
    // Plain text is shown first, to check or trim; and if the browser won't
    // hand over what was copied, it can be pasted into the box by hand.
    if (!fromBookmark) {
      const typed = await showDialog(text
        ? 'Is this the recipe? Change anything that isn’t part of it, then press Fill in the form.'
        : 'Paste the recipe here: click in the box and press Ctrl+V.\n\nOn a recipe website, the Copy to Cookbook bookmark copies it for you. See Help › Recipes to set it up.', [
        { label: 'Cancel', value: null },
        { label: 'Fill in the form', kind: 'primary', value: (box) => box.querySelector('#paste-box').value }
      ], null, `<textarea id="paste-box" class="field-textarea paste-box" rows="10" aria-label="The recipe" placeholder="Garlic risotto&#10;&#10;Ingredients&#10;160g arborio rice&#10;…&#10;&#10;Method&#10;…">${escapeHtml(text)}</textarea>`);
      if (typed == null) return;
      r = readPastedRecipe(typed);
      if (!r) { toast('That doesn’t look like a recipe. Nothing was changed.'); return; }
    }
    const busy = ['#f-title', '#f-ingredients', '#f-instructions'].some(id => $(id).value.trim());
    if (busy && !await askUser('Replace what’s in the form with the pasted recipe?', { yes: 'Replace it' })) return;
    $('#f-title').value = r.title || '';
    $('#f-servings').value = r.servings || '';
    $('#f-prep').value = r.prep || '';
    $('#f-cook').value = r.cook || '';
    $('#f-ingredients').value = r.ingredients.join('\n');
    $('#f-instructions').value = r.instructions.join('\n');
    if (r.source) $('#f-source').value = r.source;
    if (r.category && !$('#f-category').value.trim()) $('#f-category').value = r.category;
    $$('.field-textarea').forEach(autoGrow);
    const missing = [!r.title && 'a title', !r.ingredients.length && 'ingredients', !r.instructions.length && 'a method'].filter(Boolean);
    toast(missing.length
      ? `Filled in, but it had no ${missing.join(' or ')}. Check the form before saving.`
      : 'Filled in. Check it, choose a chapter, then Save.');
    if (r.image || r.imageUrl) {
      const photo = await pastedPhoto(r);
      if (photo && $('#page-form').classList.contains('active')) {
        formPhotoBase64 = photo;
        formPhotoSrc = photo;
        renderPhotoField();
      }
    }
    $('#f-category').focus();
  }

  function openForm(existing) {
    editingId = existing ? existing.id : null;
    $('#form-heading').textContent = existing ? 'Edit Recipe' : 'New Recipe';
    $('#btn-delete').hidden = !existing;   // only a recipe that's already in the book can be deleted
    $('#f-title').value = existing ? existing.title : '';
    $('#f-category').value = existing ? (existing.category || '') : '';
    $('#f-tags').value = existing ? (existing.tags || []).join(', ') : '';
    $('#f-prep').value = existing ? (existing.prep || '') : '';
    $('#f-cook').value = existing ? (existing.cook || '') : '';
    $('#f-servings').value = existing ? (existing.servings || '') : '';
    $('#f-ingredients').value = existing ? (existing.ingredients || []).join('\n') : '';
    $('#f-instructions').value = existing ? (existing.instructions || []).join('\n') : '';
    $('#f-notes').value = existing ? (existing.notes || '') : '';
    $('#f-source').value = existing ? (existing.source || '') : '';

    fillXrefPicker(existing ? existing.id : null);
    lastTextField = null;

    formPhotoSrc = existing ? (existing.image || null) : null;
    formPhotoBase64 = null;
    $('#f-photo').value = '';
    renderPhotoField();

    showPage('page-form');
    $$('.field-textarea').forEach(autoGrow); // sized to the loaded content
    $('#f-title').focus();
  }

  async function saveForm() {
    const title = $('#f-title').value.trim();
    if (!title) {
      toast('Please give the recipe a title.');
      $('#f-title').focus();
      return;
    }

    const previous = editingId ? recipes.find(r => r.id === editingId) : null;
    const hadImage = previous ? previous.image : null;
    let image = formPhotoSrc;
    if (formPhotoBase64) {
      $('#btn-save').disabled = true;
      image = await storePhoto(formPhotoBase64);
      $('#btn-save').disabled = false;
    }
    // Don't leave the old file orphaned in images/ once it's been replaced.
    if (hadImage && hadImage !== image) forgetPhoto(hadImage);

    const data = {
      title,
      category: $('#f-category').value.trim() || 'Uncategorized',
      tags: $('#f-tags').value.split(',').map(s => s.trim()).filter(Boolean),
      prep: $('#f-prep').value.trim(),
      cook: $('#f-cook').value.trim(),
      servings: $('#f-servings').value.trim(),
      ingredients: $('#f-ingredients').value.split('\n').map(s => s.trim()).filter(Boolean),
      instructions: $('#f-instructions').value.split('\n').map(s => s.trim()).filter(Boolean),
      notes: $('#f-notes').value.trim(),
      source: $('#f-source').value.trim(),
      image: image || ''
    };

    if (editingId) {
      const idx = recipes.findIndex(r => r.id === editingId);
      if (idx !== -1) {
        const wasTitled = recipes[idx].title;
        recipes[idx] = { ...recipes[idx], ...data };
        const moved = retitleXrefs(wasTitled, title);
        save();
        toast(moved
          ? `Recipe updated, and ${moved} reference${moved === 1 ? '' : 's'} to it.`
          : 'Recipe updated.');
        openRecipe(editingId);
        return;
      }
    }

    const newRecipe = { id: uid(), dateAdded: new Date().toISOString(), ...data };
    recipes.push(newRecipe);
    save();
    toast('Recipe added to your cookbook.');
    openRecipe(newRecipe.id);
  }

  // From the edit form: the recipe being edited.
  async function deleteCurrent() {
    const r = editingId && recipes.find(x => x.id === editingId);
    if (!r) return;
    if (!await askUser(`Remove "${r.title}" from your cookbook? This cannot be undone.`, { yes: 'Delete recipe', danger: true })) return;
    if (r.image) forgetPhoto(r.image); // don't leave its photo behind in images/
    // By the recipe itself, not "whichever is showing": that could have
    // changed while the question was up.
    recipes = recipes.filter(x => x.id !== r.id);
    editingId = null;
    save();
    toast('Recipe removed.');
    rebuildAndShowContents();
  }

  function exportData() {
    const blob = new Blob([JSON.stringify(snapshot(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `cookbook-backup-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast('Backup file downloaded.');
  }

  function importData(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const incoming = normalizeBackup(JSON.parse(reader.result));
        if (!incoming) throw new Error('not a cookbook backup');
        const imported = incoming.recipes;
        const n = `${imported.length} recipe${imported.length === 1 ? '' : 's'}`;
        const how = recipes.length > 0
          ? await showDialog(`That file has ${n}.\n\nAdd ${imported.length === 1 ? 'it' : 'them'} to the recipes you already have, or replace everything in the book with ${imported.length === 1 ? 'it' : 'them'}?`, [
            { label: 'Cancel', value: null, focus: true },
            { label: 'Replace everything', value: 'replace', kind: 'danger' },
            { label: 'Add to my recipes', value: 'merge', kind: 'primary' }
          ], null)
          : 'merge';
        if (!how) return;
        const merge = how === 'merge';
        if (merge) {
          const existingIds = new Set(recipes.map(r => r.id));
          imported.forEach(r => {
            if (!r.id || existingIds.has(r.id)) r.id = uid();
            recipes.push(r);
          });
          // Keep your own chapter order and hang theirs off the end, so a
          // merge never rearranges the book you already had.
          const merged = categoryOrder.slice();
          incoming.categoryOrder.forEach(c => { if (!merged.includes(c)) merged.push(c); });
          setCategoryOrder(merged);
        } else {
          keepCopyOnNextSave = true;
          recipes = imported;
          setCategoryOrder(incoming.categoryOrder);
        }
        save();
        toast(`Imported ${imported.length} recipe(s).`);
        rebuildAndShowContents();
      } catch (e) {
        tellUser('Could not read that file. Make sure it\'s a cookbook backup file.');
      }
    };
    reader.readAsText(file);
  }

  // ---- Earlier versions ----
  // The server keeps the backup as it stood the last time the book was used
  // before each day's first change (see put_aside in serve.py), for the last
  // 30 such days. This page lists them and puts one back. Going back can be
  // undone too: the version being replaced joins the same list.

  function formatVersionDate(saved) {
    const d = new Date(saved);
    if (isNaN(d.getTime())) return saved;
    return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
      + ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  async function openHistory() {
    let versions = null;
    try {
      const res = await fetch('history', { cache: 'no-store' });
      if (res.ok) versions = (await res.json()).versions;
    } catch (e) { /* handled below */ }
    if (!Array.isArray(versions)) {
      toast("Couldn't read the earlier versions. Close the book for a few minutes, then open it again.");
      return;
    }
    const plural = (n, word, many) => `${n} ${n === 1 ? word : many}`;
    $('#history-list').innerHTML = versions.map(v => `<li class="cat-row history-row">
        <span class="cat-name">${escapeHtml(formatVersionDate(v.saved))}</span>
        <span class="cat-count">${plural(v.recipes, 'recipe', 'recipes')} · ${plural(v.photos, 'album entry', 'album entries')}</span>
        <button type="button" class="tb-btn" data-restore="${escapeHtml(v.name)}" data-label="${escapeHtml(formatVersionDate(v.saved))}">Restore</button>
      </li>`).join('')
      || '<li class="cat-empty">Nothing here yet. The first copy is kept the next day you change something in the book.</li>';
    showPage('page-history');
  }

  async function restoreVersion(name, label) {
    if (!await askUser(`Put the whole book back to how it was on ${label}?\n\nThe book as it is now will be added to this list, so you can come back to it.`,
      { yes: 'Restore' })) return;
    let saved = null;
    try {
      const res = await fetch('backups/' + encodeURIComponent(name), { cache: 'no-store' });
      if (res.ok) saved = normalizeBackup(await res.json());
    } catch (e) { /* handled below */ }
    if (!saved) { toast("Couldn't read that version."); return; }
    keepCopyOnNextSave = true;
    recipes = saved.recipes;
    album = normalizeAlbumEntries(saved.album);
    shoppingMerges = saved.shoppingMerges;
    shoppingSections = saved.shoppingSections;
    shoppingStaples = saved.shoppingStaples;
    cover = saved.cover;
    applyCoverTitle();
    setCategoryOrder(saved.categoryOrder);
    save();
    toast(`The book is back to how it was on ${label}.`);
    rebuildAndShowContents();
  }

  function wireHistory() {
    $('#btn-history').onclick = openHistory;
    $('#btn-history-close').onclick = () => showPage('page-book');
    $('#history-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-restore]');
      if (btn) restoreVersion(btn.dataset.restore, btn.dataset.label);
    });
  }

  // ---- Cooking view ----
  // The recipe again, laid out for standing at the hob: one step at a time
  // in large print, the ingredients to tick off, and a timer ready for every
  // time the step mentions. It's a page of its own so that the book's pages
  // stay as they are — something to read, not something to press.

  // Times as recipes write them: "10 minutes", "25-30 min", "1½ hours",
  // "1 hour 30 minutes", "half an hour".
  const TIME_NUM = '(\\d+\\s\\d/\\d|\\d/\\d|\\d+(?:\\.\\d+)?\\s?[½¼¾]?|[½¼¾]|half\\s+an?|an?|one|two|three|four|five|six|seven|eight|nine|ten)';
  const TIME_UNIT = '(seconds?|secs?|minutes?|mins?|hours?|hrs?)';
  const TIME_RE = new RegExp(`(?<![\\w./])${TIME_NUM}(?:\\s?(?:-|–|—|to)\\s?${TIME_NUM})?\\s?${TIME_UNIT}\\b(?:,?\\s(?:and\\s)?${TIME_NUM}\\s?${TIME_UNIT}\\b)?`, 'gi');
  const TIME_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const unitSeconds = (unit) => (/^s/i.test(unit) ? 1 : (/^m/i.test(unit) ? 60 : 3600));
  const unitName = (unit) => (/^s/i.test(unit) ? 'sec' : (/^m/i.test(unit) ? 'min' : 'hr'));

  function timeNumber(text) {
    const t = String(text).toLowerCase().trim();
    if (t.startsWith('half')) return 0.5;
    if (TIME_WORDS[t]) return TIME_WORDS[t];
    let m = t.match(/^(\d+)\s(\d)\/(\d)$/);
    if (m) return Number(m[1]) + Number(m[2]) / Number(m[3]);
    m = t.match(/^(\d)\/(\d)$/);
    if (m) return Number(m[1]) / Number(m[2]);
    m = t.match(/^(\d+(?:\.\d+)?)?\s?([½¼¾])?$/);
    return m ? Number(m[1] || 0) + ({ '½': 0.5, '¼': 0.25, '¾': 0.75 }[m[2]] || 0) : NaN;
  }

  // The timers a step calls for, in the order it mentions them. A range
  // ("25-30 min") gives one timer set to the middle of it; it can be nudged
  // either way before it's started.
  function stepTimers(text) {
    const found = [];
    let end = 0;   // where in the step the time being read finishes
    const add = (secs, label) => {
      secs = Math.round(secs);
      if (secs >= 5 && secs <= 86400) found.push({ secs, label, end });
    };
    String(text).replace(TIME_RE, (whole, a, b, unit, a2, unit2, offset) => {
      end = offset + whole.length;
      // "A second" is nearly always the one after the first, not a length of time.
      if (/^[a-z]/i.test(a) && /^s/i.test(unit)) return whole;
      const from = timeNumber(a);
      const to = b ? timeNumber(b) : NaN;
      const ranged = to > from;
      const per = unitSeconds(unit);
      let secs = (ranged ? (from + to) / 2 : from) * per;
      let label = `${niceNumber(from)}${ranged ? '–' + niceNumber(to) : ''} ${unitName(unit)}`;
      if (a2) {
        const more = timeNumber(a2);
        const moreLabel = `${niceNumber(more)} ${unitName(unit2)}`;
        if (!ranged && unitSeconds(unit2) < per) {   // "1 hour 30 minutes"
          secs += more * unitSeconds(unit2);
          label += ' ' + moreLabel;
        } else {                                      // two times that happen to sit together
          add(secs, label);
          secs = more * unitSeconds(unit2);
          label = moreLabel;
        }
      }
      add(secs, label);
      return whole;
    });
    return found;
  }

  function clock(secs) {
    const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60);
    return (h ? `${h}:${String(m).padStart(2, '0')}` : m) + ':' + String(secs % 60).padStart(2, '0');
  }

  // Words for the cooking view: links to other recipes become just the
  // recipe's name, since nothing here is for clicking through.
  function cookText(text) {
    return escapeHtml(String(text).replace(XREF_RE, (m, title) => {
      const target = findRecipeByTitle(title);
      return target ? target.title : title.trim();
    })).replace(/\n/g, '<br>');
  }

  // Which ingredients each step uses, worked out from the words: the step
  // has to name the ingredient in full ("double cream") or, failing that, by
  // its main word ("the chicken"). Anything looser is left alone, so a few
  // ingredients are never matched ("blend the ingredients", "the spices")
  // and stay yours to tick. Used to mark what the step in front of you
  // needs, and to tick those off as you move on.
  const ING_UNITS = /^(?:g|kg|ml|l|tbsp|tsp|cups?|cm|oz|lb|pinch(?:es)?|handfuls?|cloves?|slices?|cans?|tins?|bunch(?:es)?|sprigs?|pieces?|heads?|sticks?|rashers?|fillets?|sheets?|packs?|packets?|jars?|bottles?|knobs?|dash(?:es)?|drops?|x)\b\.?\s*/i;
  const ING_FILLER = new Set(('a an the of and or to for in on with your plus extra small large medium big fresh freshly dried ground whole '
    + 'finely roughly thinly thickly chopped diced sliced minced grated crushed peeled cut into optional taste serve serving '
    + 'good quality ripe cold hot warm cooled cooked raw boneless skinless skin virgin favourite about each more if you like it '
    + 'stronger dissolved instant low heat piece pieces').split(' '));

  // Lower-case words with plurals trimmed, so "onions" in a step meets "onion" in the list.
  function cookWords(text) {
    return (String(text).toLowerCase().match(/[a-zéèêîïñç']+/g) || []).map(w => {
      if (w.length > 3 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
      if (w.length > 3 && w.endsWith('oes')) return w.slice(0, -2);
      if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
      return w;
    });
  }

  // What an ingredient line is of: no amount, no unit, nothing after the
  // first comma or bracket, no "finely chopped", and only the first of
  // "butter or margarine".
  function ingredientWords(line, bothSides) {
    let t = String(line).replace(XREF_RE, '$1').split(bothSides ? /,|\(|;| – | - | in | for /i : /,|\(|;| – | - | or | in | for /i)[0];
    for (let pass = 0; pass < 2; pass++) t = t.replace(/^[\d\s½¼¾⅓⅔./×-]+/, '').replace(ING_UNITS, '');
    return cookWords(t).filter(w => w.length > 1 && !ING_FILLER.has(w));
  }

  // Words for the shape something comes in, which a step usually leaves
  // off: "2 garlic cloves" in the list is "the garlic" in the method.
  const ING_FORMS = new Set('clove head breast thigh sheet cube nut seed leaf leave sprig stalk stick floret fillet'.split(' '));

  // { inStep: for each step, the ingredients it uses; first: for each
  // ingredient, the step that first uses it (-1 if none does) }
  function ingredientUse(r) {
    const steps = (r.instructions || []).map(text => ' ' + cookWords(String(text).replace(XREF_RE, '$1')).join(' ') + ' ');
    const cores = (r.ingredients || []).map(line => ingredientWords(line));
    const names = cores.map(words => words.join(' '));
    // Looked for by its full name if any step has that, otherwise by its main word.
    const terms = cores.map((words, i) => {
      if (!words.length) return null;
      if (steps.some(step => step.includes(` ${names[i]} `))) return names[i];
      const mainWord = (list) => {
        const plain = list.filter(w => !ING_FORMS.has(w));
        return plain.length ? plain[plain.length - 1] : list[list.length - 1];
      };
      const main = mainWord(words);
      if (steps.some(step => step.includes(` ${main} `))) return main;
      // "Plain natural or Greek yoghurt": the thing itself comes after the "or".
      const whole = ingredientWords(r.ingredients[i], true);
      return whole.length ? mainWord(whole) : main;
    });
    const fullNames = names.filter((name, i) => terms[i] === name && cores[i].length > 1);
    const inStep = steps.map(step => {
      const used = new Set();
      terms.forEach((term, i) => {
        if (!term) return;
        // A single word doesn't count where it's part of another ingredient's
        // full name: "sugar" isn't the caster sugar where the step says "icing sugar".
        let text = step;
        if (!term.includes(' ')) fullNames.forEach(name => { if (name !== names[i]) text = text.split(` ${name} `).join(' | '); });
        if (text.includes(` ${term} `)) used.add(i);
      });
      return used;
    });
    // Two lines that come down to the same word (butter for the cake, butter
    // for the icing) are taken in the order they're listed: the first goes
    // with the first step that mentions it, the second with the next.
    const sharing = new Map();
    terms.forEach((term, i) => { if (term) sharing.set(term, [...(sharing.get(term) || []), i]); });
    sharing.forEach(lines => {
      if (lines.length < 2) return;
      const mentions = inStep.map((used, step) => (used.has(lines[0]) ? step : -1)).filter(step => step >= 0);
      if (!mentions.length) return;
      lines.forEach((i, nth) => {
        const mine = mentions[Math.min(nth, mentions.length - 1)];
        inStep.forEach((used, step) => { if (step !== mine) used.delete(i); });
      });
    });
    return { inStep, first: terms.map((term, i) => inStep.findIndex(used => used.has(i))) };
  }

  // Where you've got to in each recipe (the step, and what's ticked) and
  // every timer in play, kept for as long as the book stays open. Timers
  // carry on, and chime, after you've gone back to the book or on to another
  // recipe.
  let cooking = null;                 // id of the recipe in the cooking view
  const cookProgress = new Map();     // recipe id -> { at, got }
  let cookTimers = [];                // { id, recipeId, step, n, label, set, left, endsAt, on, done, custom }
  let cookTimerSeq = 0;
  let cookTicker = null;
  let cookPicked = null;              // the tile the keyboard is on: a timer's id, 'add', or nothing
  let cookUse = null;                 // which ingredients each step of this recipe uses (see ingredientUse)
  let wakeLock = null;

  const timerLeft = (t) => (t.on ? Math.max(0, Math.ceil((t.endsAt - Date.now()) / 1000)) : t.left);
  const timerTouched = (t) => t.on || t.done || t.left !== t.set;

  // The screen is kept from dimming while the cooking view is up. Browsers
  // let go of this themselves when the window is hidden, so it's asked for
  // again on coming back.
  async function holdScreenAwake() {
    const showing = () => $('#page-cook').classList.contains('active');
    if (!wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
      try {
        const lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; $('#cook-awake').hidden = !wakeLock; });
        wakeLock = lock;
      } catch (e) { /* not allowed just now: the view works without it */ }
    }
    if (!showing()) releaseScreen();
    $('#cook-awake').hidden = !wakeLock;
  }
  function releaseScreen() {
    const lock = wakeLock;
    wakeLock = null;
    if (lock) lock.release().catch(() => {});
    const note = $('#cook-awake');
    if (note) note.hidden = true;
  }

  // ---- Making sure a timer is heard ----
  // A timer that doesn't ring is worse than none, and the likeliest time
  // for one to finish is while you're looking at something else. So it's
  // belt and braces:
  //  - The chime is booked with the sound system the moment the timer
  //    starts, to play at the right second by itself. Nothing on the page
  //    needs to be awake for that.
  //  - A helper outside the page (a worker) wakes the page at that second
  //    too. Browsers slow a hidden page's own clock to once a minute, but
  //    not a worker's. The page then checks the chime really is sounding
  //    and, if anything stopped it, sounds it there and then.
  //  - While any timer is running the page holds a lock, which browsers
  //    take as a sign not to freeze it to save power.
  //  - The window's title changes to say a timer is done, for a glance at
  //    the tab.
  // What none of this can survive is the tab being closed or reloaded.
  const CHIME_ROUNDS = 5;   // two rising notes, this many times: about six seconds

  // The sound system, awake. Null if the browser has none.
  function soundClock() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!soundCtx) soundCtx = new Ctx();
    if (soundCtx.state !== 'running') {
      const waking = soundCtx.resume();
      if (waking && waking.catch) waking.catch(() => {});
    }
    return soundCtx;
  }

  // The chime, written onto a sound clock to start at `due` (in that clock's
  // seconds). `level` is 0 to 1.
  function buildChime(ctx, due, level, rounds) {
    const out = ctx.createGain();
    out.gain.value = 0.6 * level;
    out.connect(ctx.destination);
    const notes = [];
    for (let round = 0; round < rounds; round++) {
      [880, 1174.66].forEach((pitch, n) => {
        const start = due + round * 1.15 + n * 0.24;
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = pitch;
        env.gain.setValueAtTime(0.0001, start);
        env.gain.exponentialRampToValueAtTime(1, start + 0.015);
        env.gain.exponentialRampToValueAtTime(0.0001, start + 0.85);
        osc.connect(env);
        env.connect(out);
        osc.start(start);
        osc.stop(start + 0.9);
        notes.push(osc);
      });
    }
    return { out, notes, due };
  }
  function silenceChime(chime) {
    try { chime.out.disconnect(); } catch (e) { /* already gone */ }
    chime.notes.forEach(osc => { try { osc.stop(); } catch (e) { /* already stopped */ } });
  }

  // Books a running timer's chime for the moment it ends, at the loudness
  // the timer slider is at now. Called again whenever that slider moves, so
  // a timer already going picks up the change.
  function scheduleChime(t) {
    cancelChime(t);
    const level = timerSoundLevel() / 100;
    if (level <= 0) return;
    try {
      const ctx = soundClock();
      if (ctx) t.chime = buildChime(ctx, ctx.currentTime + Math.max(0, (t.endsAt - Date.now()) / 1000), level, CHIME_ROUNDS);
    } catch (e) { /* the check when it finishes will try again */ }
  }
  function cancelChime(t) {
    if (t.chime) silenceChime(t.chime);
    t.chime = null;
  }

  // The moment a timer is seen to have finished: its booked chime should be
  // sounding. If it isn't (none was booked, or the sound system had been
  // put to sleep and is running behind), it's sounded now instead.
  function makeSureItRings(t) {
    const booked = t.chime;
    t.chime = null;
    const level = timerSoundLevel() / 100;
    if (level <= 0) { if (booked) silenceChime(booked); return; }
    try {
      const ctx = soundClock();
      if (!ctx) return;
      if (booked && ctx.state === 'running' && ctx.currentTime >= booked.due - 0.3) return;   // it's playing
      if (booked) silenceChime(booked);
      buildChime(ctx, ctx.currentTime + 0.05, level, CHIME_ROUNDS);
    } catch (e) { /* nothing more to try */ }
  }

  // One round of it, now: what letting go of the slider plays.
  function previewChime() {
    const level = timerSoundLevel() / 100;
    if (level <= 0) return;
    try {
      const ctx = soundClock();
      if (ctx) buildChime(ctx, ctx.currentTime + 0.05, level, 1);
    } catch (e) { /* no sound to preview */ }
  }

  // The worker that wakes the page when a timer is due.
  let timerWaker = null;
  let timerWakerBroken = false;
  function wakeAt(when) {
    if (timerWakerBroken) return;
    try {
      if (!timerWaker) {
        const code = 'onmessage = (e) => setTimeout(() => postMessage(0), Math.max(0, e.data - Date.now()));';
        timerWaker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
        timerWaker.onmessage = () => cookTick();
        timerWaker.onerror = () => { timerWakerBroken = true; };
      }
      timerWaker.postMessage(when + 30);
    } catch (e) { timerWakerBroken = true; /* the page's own clock will have to do */ }
  }

  // The lock held while timers run.
  let timerLockWanted = false;
  let releaseTimerLock = null;
  function holdTimerLock() {
    if (timerLockWanted || !navigator.locks) return;
    timerLockWanted = true;
    try {
      const held = navigator.locks.request('cookbook-timers', { mode: 'shared' }, () => (timerLockWanted
        ? new Promise(resolve => { releaseTimerLock = resolve; })
        : undefined));
      if (held && held.catch) held.catch(() => {});
    } catch (e) { timerLockWanted = false; }
  }
  function dropTimerLock() {
    timerLockWanted = false;
    if (releaseTimerLock) { releaseTimerLock(); releaseTimerLock = null; }
  }

  // "Timer done" in the window's title, until you're back looking at it.
  let titleBeforeTimer = null;
  function flagTitle() {
    if (titleBeforeTimer !== null) return;
    titleBeforeTimer = document.title;
    document.title = `⏰ Timer done — ${titleBeforeTimer}`;
  }
  function unflagTitle() {
    if (titleBeforeTimer === null) return;
    document.title = titleBeforeTimer;
    titleBeforeTimer = null;
  }

  function startTimer(t) {
    t.on = true;
    t.done = false;
    t.endsAt = Date.now() + t.left * 1000;
    scheduleChime(t);
    wakeAt(t.endsAt);
    holdTimerLock();
    if (!cookTicker) cookTicker = setInterval(cookTick, 250);
  }

  function timerName(t) {
    if (t.custom) return `your ${t.label} timer`;
    const r = recipes.find(x => x.id === t.recipeId);
    return `${r ? r.title : 'a recipe'}, step ${t.step + 1} (${t.label})`;
  }

  function cookTick() {
    let finished = false;
    cookTimers.forEach(t => {
      if (!t.on || timerLeft(t) > 0) return;
      t.on = false;
      t.left = 0;
      t.done = true;
      makeSureItRings(t);
      if (document.hidden || !document.hasFocus()) flagTitle();
      finished = true;
      toast(`⏰ Timer done: ${timerName(t)}`);
    });
    if (!cookTimers.some(t => t.on)) { clearInterval(cookTicker); cookTicker = null; dropTimerLock(); }
    if (!cooking || !$('#page-cook').classList.contains('active')) return;
    if (finished) { renderCookTimers(); return; }
    // Only the figures change from one tick to the next. Redrawing the
    // tiles each time would pull a button out from under a click.
    cookTimers.forEach(t => {
      if (!t.on) return;
      const figure = $(`#cook-timers [data-cook-tile="${t.id}"] strong`);
      if (figure) figure.textContent = clock(timerLeft(t));
    });
  }

  // The tiles under a step: its own timers first, then any started elsewhere
  // (another step, another recipe) that are still going or have rung, then
  // the ones you added yourself.
  function cookTimersShown() {
    const state = cookProgress.get(cooking);
    const here = cookTimers.filter(t => !t.custom && t.recipeId === cooking && t.step === state.at).sort((a, b) => a.n - b.n);
    const elsewhere = cookTimers.filter(t => !t.custom && !here.includes(t) && timerTouched(t));
    return [...here, ...elsewhere, ...cookTimers.filter(t => t.custom)];
  }

  function renderCookTimers() {
    if (!cooking || !cookProgress.has(cooking)) return;
    const key = (act, t, sign, label, quiet) =>
      `<button type="button" class="cook-key${quiet ? ' quiet' : ''}" data-cook-act="${act}" data-cook-timer="${t.id}" title="${label}" aria-label="${label}">${sign}</button>`;
    const shown = cookTimersShown();
    // A timer the keyboard was on that has gone (removed, or left behind on another step).
    if (cookPicked !== null && cookPicked !== 'add' && !shown.some(t => t.id === cookPicked)) cookPicked = null;
    $('#btn-cook-add').classList.toggle('picked', cookPicked === 'add');
    $('#cook-add-form').classList.toggle('picked', cookPicked === 'add');
    $('#cook-timers').innerHTML = shown.map(t => {
      let keys;
      if (t.done) {
        keys = key('replay', t, '↻', 'Run this timer again') + key('reset', t, '✓', 'Clear it, back to ready', true);
      } else if (!timerTouched(t)) {
        keys = key('less', t, '−', 'Less time', true) + key('play', t, '▶', 'Start this timer') + key('more', t, '＋', 'More time', true);
      } else {
        keys = key('play', t, t.on ? '❙❙' : '▶', t.on ? 'Pause this timer' : 'Carry on') + key('reset', t, '↺', 'Back to the start', true);
      }
      // One of your own can be thrown away; its ✕ sits in the corner, clear of the other buttons.
      const remove = t.custom && !t.on
        ? `<button type="button" class="cook-remove" data-cook-act="remove" data-cook-timer="${t.id}" title="Remove this timer" aria-label="Remove this timer">✕</button>`
        : '';
      const from = recipes.find(r => r.id === t.recipeId);
      const top = t.custom ? 'Your timer' : (t.recipeId === cooking ? `Step ${t.step + 1}` : (from ? from.title : 'Another recipe'));
      return `<div class="cook-timer${t.done ? ' rung' : (t.on ? ' running' : '')}${t.id === cookPicked ? ' picked' : ''}" data-cook-tile="${t.id}">
        <small><span>${!t.custom && t.of > 1 ? `<i class="cook-mark">${t.n + 1}</i>` : ''}${escapeHtml(top)}</span><span>${t.done ? 'done' : escapeHtml(t.label)}</span></small>
        <strong>${clock(t.done ? t.set : timerLeft(t))}</strong>
        <div class="cook-keys">${keys}</div>${remove}
      </div>`;
    }).join('');
  }

  function cookTimerAct(act, t) {
    // Short timers are nudged by half a minute, longer ones by a minute.
    const by = t.set <= 300 ? 30 : 60;
    if (act === 'play') {
      if (t.on) { t.left = timerLeft(t); t.on = false; cancelChime(t); } else startTimer(t);
    } else if (act === 'reset') {
      cancelChime(t);
      t.on = false; t.done = false; t.left = t.set;
    } else if (act === 'replay') {
      t.left = t.set;
      startTimer(t);
    } else if (act === 'less') {
      t.set = Math.max(by, t.set - by); t.left = t.set;
    } else if (act === 'more') {
      t.set = Math.min(86400, t.set + by); t.left = t.set;
    } else if (act === 'remove') {
      cancelChime(t);
      cookTimers = cookTimers.filter(x => x !== t);
    }
    renderCookTimers();
  }

  // A step with more than one time in it has each numbered where it's
  // written, and its timers carry the same numbers, so there's no doubt
  // which tile is "cook for 10 minutes" and which is "another 10 minutes".
  // A step with one time, or none, is left as plain words.
  function cookStepHtml(text) {
    const times = stepTimers(text);
    if (times.length < 2) return cookText(text);
    let html = '';
    let from = 0;
    times.forEach((time, n) => {
      html += cookText(text.slice(from, time.end)) + `<i class="cook-mark">${n + 1}</i>`;
      from = time.end;
    });
    return html + cookText(text.slice(from));
  }

  // The step is set as large as will fit the space it has, so the view never
  // needs scrolling: a long step comes out smaller, a short one stays big.
  function fitCookText() {
    const box = $('#cook-text');
    if (!box || !$('#page-cook').classList.contains('active')) return;
    box.style.fontSize = '';
    box.classList.remove('scrolls');
    let size = parseFloat(getComputedStyle(box).fontSize);
    while (box.scrollHeight > box.clientHeight + 1 && size > 13) {
      size -= 1;
      box.style.fontSize = size + 'px';
    }
    // Only if it's still too much at the smallest size does the step itself scroll.
    box.classList.toggle('scrolls', box.scrollHeight > box.clientHeight + 1);
  }

  // Ticks, and the mark on whatever the step in front of you uses, put onto
  // the list as it stands. The list isn't rebuilt, so it stays scrolled
  // where you left it, moving only if this step's ingredients are out of sight.
  function paintCookIngredients() {
    const state = cookProgress.get(cooking);
    if (!state) return;
    const now = (cookUse && cookUse.inStep[state.at]) || new Set();
    const marked = [];
    $$('#cook-ings [data-cook-ing]').forEach(line => {
      const i = Number(line.dataset.cookIng);
      line.classList.toggle('got', state.got.has(i));
      line.classList.toggle('now', now.has(i));
      line.querySelector('.cook-box').textContent = state.got.has(i) ? '✓' : '';
      if (now.has(i)) marked.push(line);
    });
    // As many of this step's ingredients in sight as will fit, the first of them for certain.
    const list = $('#cook-ings');
    if (marked.length && list.scrollHeight > list.clientHeight + 1) {
      const edge = list.getBoundingClientRect().top - list.scrollTop;
      const top = marked[0].getBoundingClientRect().top - edge;
      const bottom = marked[marked.length - 1].getBoundingClientRect().bottom - edge;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = Math.min(top, bottom - list.clientHeight);
    }
  }

  // `whole` is for opening the view. Moving between steps redraws only the
  // step, so the ingredients stay scrolled to wherever you left them.
  // Keys in the cooking view. Left and right move between steps, as they
  // turn pages in the book. Up moves right along the timers (and on to
  // "Add a timer" at the end), down moves back left; Space or Enter starts and pauses the one
  // you're on, + and - change its length before it starts, R puts it back
  // to the start, and Delete throws away one of your own.
  function moveCookPick(dir) {
    const stops = [...cookTimersShown().map(t => t.id), 'add'];
    const at = stops.indexOf(cookPicked);
    cookPicked = stops[at < 0 ? 0 : Math.max(0, Math.min(stops.length - 1, at + dir))];
    renderCookTimers();
    const tile = cookPicked === 'add' ? $('#btn-cook-add') : $(`#cook-timers [data-cook-tile="${cookPicked}"]`);
    if (tile && tile.scrollIntoView) tile.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function cookKey(e) {
    if (e.key === 'Escape') {
      // Shuts the box for adding a timer if it's open, otherwise the view.
      if (!$('#cook-add-form').hidden) showCookAdd(false); else closeCook();
      return;
    }
    // The minutes box takes its own keys; and Ctrl+R and the like are the browser's.
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
    const picked = cookPicked === 'add' ? null : cookTimersShown().find(t => t.id === cookPicked);
    if (e.key === 'ArrowRight') stepCook(1);
    else if (e.key === 'ArrowLeft') stepCook(-1);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveCookPick(e.key === 'ArrowUp' ? 1 : -1);
    } else if ((e.key === ' ' || e.key === 'Enter') && (picked || cookPicked === 'add')) {
      e.preventDefault();
      // Otherwise the same press would also work whichever button was last clicked.
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      if (picked) cookTimerAct(picked.done ? 'replay' : 'play', picked);
      else showCookAdd(true);
    } else if (!picked) {
      return;
    } else if ((e.key === '+' || e.key === '=') && !timerTouched(picked)) cookTimerAct('more', picked);
    else if ((e.key === '-' || e.key === '_') && !timerTouched(picked)) cookTimerAct('less', picked);
    else if (e.key.toLowerCase() === 'r' && timerTouched(picked)) cookTimerAct('reset', picked);
    else if ((e.key === 'Delete' || e.key === 'Backspace') && picked.custom && !picked.on) cookTimerAct('remove', picked);
  }

  function renderCook(whole) {
    const r = recipes.find(x => x.id === cooking);
    if (!r) { closeCook(); return; }
    const state = cookProgress.get(cooking);
    const steps = r.instructions || [];
    const last = state.at >= steps.length - 1;
    if (whole) {
      $('#cook-title').textContent = r.title;
      const serves = String(r.servings || '').trim();
      $('#cook-serves').textContent = 'Ingredients' + (serves ? ' · ' + (/^\d+$/.test(serves) ? 'serves ' + serves : serves) : '');
      $('#cook-ings').innerHTML = (r.ingredients || []).map((line, i) =>
        `<li class="cook-ing" data-cook-ing="${i}"><span class="cook-box"></span><span>${cookText(line)}</span></li>`).join('');
      $('#cook-ings').scrollTop = 0;
    }
    paintCookIngredients();
    // Notes are read before starting, so they sit above the first step and nowhere else.
    const notes = $('#cook-notes');
    notes.hidden = !(steps.length && state.at === 0 && r.notes);
    notes.innerHTML = notes.hidden ? '' : `<span>Notes</span>${cookText(r.notes)}`;
    $('#cook-count').textContent = steps.length ? `Step ${state.at + 1} of ${steps.length}` : '';
    const text = steps.length ? String(steps[state.at]) : '';
    $('#cook-text').innerHTML = steps.length
      ? `<p>${cookStepHtml(text)}</p>`
      : '<p class="cook-notes">This recipe has no method written down yet.</p>';
    $('#cook-dots').innerHTML = steps.map((step, i) => `<i${i <= state.at ? ' class="on"' : ''}></i>`).join('');
    $('#btn-cook-prev').style.visibility = state.at > 0 ? 'visible' : 'hidden';
    $('#btn-cook-next').textContent = last ? '✓ Finished' : 'Next step ›';
    renderCookTimers();
    fitCookText();
  }

  function openCook(id) {
    const r = recipes.find(x => x.id === id);
    if (!r) return;
    const steps = r.instructions || [];
    cooking = id;
    cookPicked = null;
    cookUse = ingredientUse(r);
    if (!cookProgress.has(id)) cookProgress.set(id, { at: 0, got: new Set() });
    const state = cookProgress.get(id);
    state.at = Math.max(0, Math.min(steps.length - 1, state.at));
    // This recipe's timers are read afresh from its steps as they're written
    // now. Any already started (or rung) are left exactly as they are.
    cookTimers = cookTimers.filter(t => t.custom || t.recipeId !== id || timerTouched(t));
    steps.forEach((text, step) => {
      const times = stepTimers(text);
      times.forEach((found, n) => {
        const already = cookTimers.find(t => !t.custom && t.recipeId === id && t.step === step && t.n === n);
        // `of` is how many timers the step has: with more than one, each carries its number.
        if (already) already.of = times.length;
        else cookTimers.push({ id: ++cookTimerSeq, recipeId: id, step, n, of: times.length, label: found.label, set: found.secs, left: found.secs, on: false, done: false });
      });
    });
    showCookAdd(false);
    showPage('page-cook');
    renderCook(true);
    holdScreenAwake();
  }

  function closeCook() {
    cooking = null;
    showPage('page-book');   // which also lets the screen sleep again
  }

  // `finish` is the button on the last step: it closes the view and forgets
  // your place in the recipe, so next time starts from the top. The arrow
  // keys stop at the last step instead.
  function stepCook(dir, finish) {
    const r = recipes.find(x => x.id === cooking);
    const state = cookProgress.get(cooking);
    if (!r || !state) return;
    const count = (r.instructions || []).length;
    if (dir > 0 && state.at >= count - 1) {
      if (finish) { cookProgress.delete(cooking); closeCook(); }
      return;
    }
    // Moving on from a step ticks off what it used, where that's the first
    // step to use it; going back to a step unticks them again, since it's
    // once more the step in front of you. Anything else you've ticked or
    // unticked by hand is left as it is.
    const from = state.at;
    if (dir > 0 && cookUse) cookUse.first.forEach((step, i) => { if (step === from) state.got.add(i); });
    state.at = Math.max(0, state.at + dir);
    if (state.at < from && cookUse) cookUse.first.forEach((step, i) => { if (step === state.at) state.got.delete(i); });
    renderCook();
  }

  function showCookAdd(open) {
    $('#cook-add-form').hidden = !open;
    $('#btn-cook-add').hidden = open;
    $('#cook-add-error').textContent = '';
    if (open) { $('#cook-add-mins').value = ''; $('#cook-add-mins').focus(); }
    else $('#cook-add-mins').blur();   // or the keys go on being taken as typing in a box that's gone
  }

  function wireCook() {
    $('#btn-cook-close').onclick = closeCook;
    window.addEventListener('resize', debounce(fitCookText, 120));
    $('#btn-cook-prev').onclick = () => stepCook(-1);
    $('#btn-cook-next').onclick = () => stepCook(1, true);
    $('#cook-ings').addEventListener('click', (e) => {
      const line = e.target.closest('[data-cook-ing]');
      const state = cookProgress.get(cooking);
      if (!line || !state) return;
      const i = Number(line.dataset.cookIng);
      if (state.got.has(i)) state.got.delete(i); else state.got.add(i);
      line.classList.toggle('got', state.got.has(i));
      line.querySelector('.cook-box').textContent = state.got.has(i) ? '✓' : '';
    });
    $('#cook-timers').addEventListener('click', (e) => {
      const key = e.target.closest('[data-cook-act]');
      const t = key && cookTimers.find(x => x.id === Number(key.dataset.cookTimer));
      if (t) cookTimerAct(key.dataset.cookAct, t);
    });
    $('#btn-cook-add').onclick = () => showCookAdd(true);
    $('#btn-cook-add-cancel').onclick = () => showCookAdd(false);
    $('#cook-add-mins').addEventListener('input', () => { $('#cook-add-error').textContent = ''; });
    $('#cook-add-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const mins = Number($('#cook-add-mins').value);
      if (!(mins > 0) || mins > 1440) {
        $('#cook-add-error').textContent = 'Type how many minutes, from a fraction of one up to 1,440 (a day).';
        return;
      }
      const secs = Math.max(5, Math.round(mins * 60));
      cookTimers.push({ id: ++cookTimerSeq, custom: true, label: `${Math.round(mins * 100) / 100} min`, set: secs, left: secs, on: false, done: false });
      // If the keyboard was on "Add a timer", it moves to the one just made, ready for Space.
      if (cookPicked === 'add') cookPicked = cookTimerSeq;
      showCookAdd(false);
      renderCookTimers();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && $('#page-cook').classList.contains('active')) holdScreenAwake();
      if (document.visibilityState === 'visible') { unflagTitle(); cookTick(); }
    });
    window.addEventListener('focus', unflagTitle);

    // Settings → Sounds: a slider each for the timers and the page turns.
    const closeSounds = () => { $('#sound-box').hidden = true; };
    $('#btn-sounds').onclick = () => { renderSoundSlider(); $('#sound-box').hidden = false; $('#sound-close').focus(); };
    $('#sound-close').onclick = closeSounds;
    $('#sound-box').addEventListener('click', (e) => { if (e.target.id === 'sound-box') closeSounds(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#sound-box').hidden) { e.stopPropagation(); closeSounds(); }
    }, true);
    $('#timer-volume').addEventListener('input', (e) => {
      try { localStorage.setItem(TIMER_VOLUME_KEY, String(Number(e.target.value))); } catch (err) { /* only a preference */ }
      renderSoundSlider();
    });
    // Letting go plays the chime at that level, and any timer already
    // running is rebooked at it, so turning the sound up mid-timer counts.
    $('#timer-volume').addEventListener('change', () => {
      previewChime();
      cookTimers.forEach(t => { if (t.on) scheduleChime(t); });
    });
  }

  // ---- Choosers ----
  // Wherever there's a list to pick one thing from, the browser would draw
  // its own grey drop-down. Each is dressed as one of the book's instead: a
  // button showing the choice, and a list in the same paper and gold as the
  // category box. The <select> itself stays where it was, out of sight, so
  // everything that reads its value or waits for it to change goes on
  // working without knowing anything happened.
  let chooser = null;   // the one that's open: { select, button, at }

  function chooserLabel(select) {
    const option = select.options[select.selectedIndex] || select.options[0];
    return option ? option.textContent.trim() : '';
  }

  function dressSelect(select) {
    if (select.dataset.dressed) return;
    select.dataset.dressed = '1';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chooser' + (select.classList.contains('field-input') ? ' chooser-field' : '');
    button.setAttribute('aria-haspopup', 'listbox');
    const refresh = () => { button.textContent = chooserLabel(select); };
    // Told about every way the choice can change: someone picking, the list
    // being refilled, and the code setting it directly.
    const native = HTMLSelectElement.prototype;
    ['value', 'selectedIndex'].forEach(prop => {
      const own = Object.getOwnPropertyDescriptor(native, prop);
      Object.defineProperty(select, prop, {
        configurable: true,
        get() { return own.get.call(this); },
        set(v) { own.set.call(this, v); refresh(); }
      });
    });
    new MutationObserver(refresh).observe(select, { childList: true, subtree: true, characterData: true });
    select.addEventListener('change', refresh);
    select.classList.add('chooser-native');
    select.insertAdjacentElement('afterend', button);
    refresh();

    button.addEventListener('click', () => { if (chooser && chooser.select === select) closeChooser(); else openChooser(select, button); });
    button.addEventListener('keydown', (e) => {
      const open = chooser && chooser.select === select;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!open) openChooser(select, button);
        else moveChooser(e.key === 'ArrowDown' ? 1 : -1);
      } else if (open && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        chooseFromChooser(chooser.at);
      } else if (open && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();   // shuts the list, not the page behind it
        closeChooser();
      } else if (open && e.key === 'Tab') {
        closeChooser();
      } else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // A letter jumps to the next choice that starts with it.
        if (!open) openChooser(select, button);
        const options = [...select.options];
        const from = chooser.at;
        const hit = [...options.slice(from + 1), ...options.slice(0, from + 1)]
          .find(o => !o.disabled && o.textContent.trim().toLowerCase().startsWith(e.key.toLowerCase()));
        if (hit) { chooser.at = hit.index; paintChooser(); }
      }
    });
  }

  function openChooser(select, button) {
    closeChooser();
    const list = $('#chooser-list');
    const option = (o) => `<div class="suggest-option${o.selected ? ' chosen' : ''}" role="option" data-chooser-option="${o.index}">${escapeHtml(o.textContent.trim())}</div>`;
    list.innerHTML = [...select.children].map(child => (child.tagName === 'OPTGROUP'
      ? `<div class="chooser-group">${escapeHtml(child.label)}</div>${[...child.children].map(option).join('')}`
      : option(child))).join('');
    list.hidden = false;
    // Under the button if there's room, above it if there's more room there.
    const box = button.getBoundingClientRect();
    const below = window.innerHeight - box.bottom - 12;
    const above = box.top - 12;
    const upward = below < Math.min(200, list.scrollHeight) && above > below;
    list.style.maxHeight = `${Math.max(120, Math.min(300, upward ? above : below))}px`;
    list.style.minWidth = `${box.width}px`;
    list.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - list.offsetWidth - 8))}px`;
    list.style.top = upward ? `${box.top - 3 - list.offsetHeight}px` : `${box.bottom + 3}px`;
    button.setAttribute('aria-expanded', 'true');
    chooser = { select, button, at: Math.max(0, select.selectedIndex) };
    paintChooser();
  }

  function paintChooser() {
    const list = $('#chooser-list');
    list.querySelectorAll('[data-chooser-option]').forEach(el => {
      const here = Number(el.dataset.chooserOption) === chooser.at;
      el.classList.toggle('active', here);
      if (here && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    });
  }

  function moveChooser(dir) {
    const count = chooser.select.options.length;
    chooser.at = Math.max(0, Math.min(count - 1, chooser.at + dir));
    paintChooser();
  }

  function chooseFromChooser(index) {
    const { select, button } = chooser;
    closeChooser();
    if (select.selectedIndex !== index) {
      select.selectedIndex = index;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (document.contains(button)) button.focus();
  }

  function closeChooser() {
    if (!chooser) return;
    chooser.button.setAttribute('aria-expanded', 'false');
    chooser = null;
    $('#chooser-list').hidden = true;
  }

  function wireChoosers() {
    const list = $('#chooser-list');
    const dressAll = (root) => root.querySelectorAll('select:not([data-dressed])').forEach(dressSelect);
    dressAll(document);
    // Lists drawn later (each line of the shopping list has its own) are dressed as they appear.
    new MutationObserver(changes => changes.forEach(change => change.addedNodes.forEach(node => {
      if (node.nodeType !== 1) return;
      if (node.tagName === 'SELECT') dressSelect(node); else dressAll(node);
    }))).observe($('#book'), { childList: true, subtree: true });
    list.addEventListener('mousedown', (e) => e.preventDefault());   // the button keeps the keyboard
    list.addEventListener('click', (e) => {
      const picked = e.target.closest('[data-chooser-option]');
      if (picked && chooser) chooseFromChooser(Number(picked.dataset.chooserOption));
    });
    list.addEventListener('mousemove', (e) => {
      const over = e.target.closest('[data-chooser-option]');
      if (over && chooser && chooser.at !== Number(over.dataset.chooserOption)) { chooser.at = Number(over.dataset.chooserOption); paintChooser(); }
    });
    // Clicking anywhere else, or the page moving under it, puts the list away.
    document.addEventListener('mousedown', (e) => {
      if (chooser && !list.contains(e.target) && e.target !== chooser.button) closeChooser();
    }, true);
    window.addEventListener('scroll', (e) => { if (chooser && e.target !== list) closeChooser(); }, true);
    window.addEventListener('resize', closeChooser);
  }

  function printRecipe(id) {
    const r = recipes.find(x => x.id === id);
    if (!r) return;
    $('#print-area').innerHTML = buildRecipeBlocks(r).map(b => b.html).join('');
    window.print();
  }

  function wireEvents() {
    $('#btn-toolbar-toggle').onclick = () => setToolbarCollapsed(false);
    $('#btn-toolbar-close').onclick = () => setToolbarCollapsed(true);
    setToolbarCollapsed(true);
    window.addEventListener('resize', debounce(placeCornerButton, 150));   // the bar wraps onto more rows in a narrow window
    // Choosing somewhere to go puts the bar away: it has done its job. The
    // things that stay put (search, the sliders, saving a copy) leave it be.
    const PLACES = '#btn-toc, #btn-add, #btn-plan, #btn-shopping, #btn-staples, #btn-conversions, #btn-album, #btn-cover, #btn-chapters, #btn-history, #btn-help';
    $('#toolbar').addEventListener('click', (e) => {
      if (e.target.closest(PLACES)) setToolbarCollapsed(true, true);
    });

    // F11 is the browser's own chrome-level shortcut (hides tabs/address
    // bar) — a page can't intercept or redefine it. This button uses the
    // page's own Fullscreen API instead, which combined with F11 gets rid
    // of everything but the book.
    $('#btn-fullscreen').onclick = () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen().catch(() => {});
    };
    document.addEventListener('fullscreenchange', () => {
      $('#btn-fullscreen').title = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
      if ($('#page-book').classList.contains('active')) layoutBookPages();
    });
    $('#btn-toc').onclick = showContents;
    $('#btn-conversions').onclick = () => { clearXrefTrail(); openConversions(); };
    // Moving the slider sets the level; letting go plays a turn at it.
    $('#sound-volume').addEventListener('input', (e) => {
      try { localStorage.setItem(SOUND_VOLUME_KEY, String(Number(e.target.value))); } catch (err) { /* only a preference */ }
      renderSoundSlider();
    });
    $('#sound-volume').addEventListener('change', playPageTurn);
    renderSoundSlider();
    $('#btn-chapters').onclick = openCategoriesPage;

    // Dropdowns: Extras and Settings in the toolbar, Share and Change
    // recipes on the shopping list. One open at a time; a click anywhere
    // else, or Escape, closes whichever is open.
    const menus = [['#btn-extras', '#extras-menu'], ['#btn-settings', '#settings-menu'],
      ['#btn-shop-share', '#shop-share-menu'], ['#btn-shop-recipes', '#shop-recipes-menu']];
    const setMenuOpen = (button, menu, open) => {
      $(menu).hidden = !open;
      $(button).setAttribute('aria-expanded', String(open));
    };
    const closeMenus = () => menus.forEach(([button, menu]) => setMenuOpen(button, menu, false));
    menus.forEach(([button, menu]) => {
      $(button).onclick = (e) => {
        e.stopPropagation();
        const open = $(menu).hidden;
        closeMenus();
        setMenuOpen(button, menu, open);
      };
    });
    // Choosing anything in a menu closes it: those clicks are left to reach
    // the document handler below. Only a click on Settings' own status text,
    // which isn't a choice, leaves it open.
    $('#settings-menu').addEventListener('click', (e) => {
      if (!e.target.closest('button')) e.stopPropagation();
    });
    document.addEventListener('click', closeMenus);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeMenus();
    });

    // Text size
    const scale = $('#font-scale');
    scale.value = String(Math.round(getFontScale() * 100));
    // Resize the text immediately so the slider feels live, but hold the
    // repagination until it stops moving — every step of a drag would
    // otherwise lay the whole book out again at a size you're passing through.
    const repaginateSoon = debounce(() => {
      const leafIdx = viewToLeftLeaf(book.currentView);
      if (rebuildBook()) jumpToLeaf(leafIdx);
    }, 180);
    scale.addEventListener('input', () => {
      applyFontScale(Number(scale.value) / 100, false);
      repaginateSoon();
    });
    $('#btn-add').onclick = () => openForm(null);
    $('#btn-delete').onclick = deleteCurrent;
    $('#btn-xref-back').onclick = goBackFromXref;
    // Browser Back lands where the button does, for as far as the trail goes;
    // past that it does what it always did and leaves the page.
    window.addEventListener('popstate', () => { if (xrefTrail.length) stepBackAlongTrail(); });
    $('#recipe-prev-page').onclick = () => goToBookView(book.currentView - 1);
    $('#recipe-next-page').onclick = () => goToBookView(book.currentView + 1);

    // Contents' category chips and recipe rows are rendered as leaf HTML
    // strings (they're pages in the book, not a static DOM section), so
    // they're wired up via one delegated listener instead of per-element
    // onclick handlers.
    $('#recipe-viewport').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const xref = e.target.closest && e.target.closest('[data-xref]');
      if (xref) { e.preventDefault(); followXref(xref.dataset.xref); }
    });
    $('#recipe-viewport').addEventListener('click', (e) => {
      const xref = e.target.closest('[data-xref]');
      if (xref) { followXref(xref.dataset.xref); return; }
      const cookBtn = e.target.closest('[data-cook]');
      if (cookBtn) { openCook(cookBtn.dataset.cook); return; }
      const printBtn = e.target.closest('[data-print]');
      if (printBtn) { printRecipe(printBtn.dataset.print); return; }
      if (e.target.closest('[data-add-photo]')) { openPhotoForm(null); return; }
      if (e.target.closest('[data-new-recipe]')) { openForm(null); return; }
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) {
        const r = recipes.find(x => x.id === editBtn.dataset.edit);
        if (r) openForm(r);
        return;
      }
      const timeBtn = e.target.closest('[data-max-minutes]');
      if (timeBtn) {
        const mins = Number(timeBtn.dataset.maxMinutes) || null;
        currentMaxMinutes = mins === currentMaxMinutes ? null : mins;   // pressing it again turns it off
        showContents();
        return;
      }
      const catBtn = e.target.closest('[data-category]');
      if (catBtn) {
        currentCategory = catBtn.dataset.category === '' ? null : catBtn.dataset.category;
        showContents();
        return;
      }
      const tile = e.target.closest('[data-lightbox]');
      if (tile) {
        const entry = album.find(p => p.id === tile.dataset.lightbox);
        if (entry) openLightbox(entry.images.map(im => im.src), Number(tile.dataset.index), entry.caption || '');
        return;
      }
      const chapterShot = e.target.closest('[data-chapter-photo]');
      if (chapterShot) {
        const page = chapterShot.closest('.chapter-page');
        const shots = [...page.querySelectorAll('[data-chapter-photo]')].map(im => im.getAttribute('src'));
        openLightbox(shots, Number(chapterShot.dataset.chapterPhoto), page.querySelector('.chapter-page-title').textContent);
        return;
      }
      const chapterLink = e.target.closest('[data-goto-chapter]');
      if (chapterLink && book.chapterStart[chapterLink.dataset.gotoChapter] != null) {
        clearXrefTrail();
        jumpToLeaf(book.chapterStart[chapterLink.dataset.gotoChapter]);
        return;
      }
      const recipeShot = e.target.closest('.recipe-photo');
      if (recipeShot) {
        // Named after the recipe the photo belongs to, not whichever recipe
        // the spread counts as current: two can share a spread.
        const r = recipes.find(x => x.id === recipeShot.dataset.photoOf);
        openLightbox([recipeShot.getAttribute('src')], 0, r ? r.title : '');
        return;
      }
      const editPhoto = e.target.closest('[data-edit-photo]');
      if (editPhoto) {
        const entry = album.find(p => p.id === editPhoto.dataset.editPhoto);
        if (entry) openPhotoForm(entry);
        return;
      }
      if (e.target.closest('[data-goto-album]')) { clearXrefTrail(); openAlbum(); return; }
      if (e.target.closest('[data-goto-reference]')) { clearXrefTrail(); openConversions(); return; }
      if (e.target.closest('[data-goto-meat]')) { clearXrefTrail(); openMeatTemperatures(); return; }
      const row = e.target.closest('[data-recipe-id]');
      if (row) { clearXrefTrail(); openRecipe(row.dataset.recipeId); }
    });

    window.addEventListener('resize', debounce(() => {
      if ($('#page-book').classList.contains('active')) layoutBookPages();
    }, 150));
    $('#btn-save').onclick = saveForm;
    wireCategoriesPage();
    wirePhotoForm();
    wireLightbox();
    wireShopping();
    wireQr();
    wireChoosers();
    // Settings → Help: one page saying what everything does, with a row of
    // topics at the top that jump down to each.
    $('#btn-help').onclick = () => { showHelpBack(false); showPage('page-help'); window.scrollTo({ top: 0 }); };
    $('#btn-help-close').onclick = () => { showHelpBack(false); showPage('page-book'); };
    $('#page-help').addEventListener('click', (e) => {
      if (e.target.closest('.help-back')) { backToQr(); return; }
      const jump = e.target.closest('[data-help-jump]');
      const to = jump && document.getElementById(jump.dataset.helpJump);
      if (to) to.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    wireCook();
    wireStaples();
    wireCoverForm();
    wireCategorySuggest();
    wirePlan();
    wireHistory();
    wireCrossWindowSync();

    $('#btn-paste-recipe').onclick = pasteRecipe;

    // Photo picker
    $('#btn-choose-photo').onclick = () => $('#f-photo').click();
    $('#btn-remove-photo').onclick = () => {
      formPhotoSrc = null;
      formPhotoBase64 = null;
      $('#f-photo').value = '';
      renderPhotoField();
    };
    $('#f-photo').onchange = async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const shot = await processPhoto(file);
        formPhotoBase64 = shot.dataUrl;
        formPhotoSrc = shot.dataUrl;
        renderPhotoField();
      } catch (err) {
        console.error('Could not read that photo', err);
        toast("Couldn't read that image file.");
      }
    };

    // Textareas grow instead of scrolling, so the page is the only scroller.
    $$('.field-textarea').forEach(el => el.addEventListener('input', () => autoGrow(el)));
    $$('.field-textarea').forEach(el => {
      el.addEventListener('focus', () => { lastTextField = el; });
      el.addEventListener('click', () => { lastTextField = el; });
      el.addEventListener('keyup', () => { lastTextField = el; });
    });
    $('#btn-insert-xref').onclick = insertXrefIntoField;
    $('#btn-cancel').onclick = () => {
      showPage('page-book');
      if (editingId) openRecipe(editingId);
      else showContents(); // nothing was saved, so the book is unchanged
    };
    $('#btn-export').onclick = exportData;
    $('#btn-backup').onclick = () => {
      if (serverBackup) {
        toast('Auto-backup is on — cookbook-backup.json updates itself.');
      } else if (backupStatus === 'unsupported') {
        tellUser('Auto-backup to a file needs Chrome or Edge. You can still use "Save a copy…" to keep a backup yourself.');
      } else if (backupStatus === 'connected') {
        toast(`Auto-backup is already on (${backupHandle.name}).`);
      } else if (backupStatus === 'needs-permission') {
        reconnectBackup();
      } else {
        connectBackup();
      }
    };
    $('#btn-import').onclick = () => $('#import-file').click();
    $('#import-file').onchange = (e) => {
      const file = e.target.files[0];
      if (file) importData(file);
      e.target.value = '';
    };
    // Debounced: searching rescans every recipe's text, so do it once when
    // typing pauses rather than on each letter.
    $('#search-input').addEventListener('input', debounce(showContents, 120));
    document.addEventListener('keydown', (e) => {
      // While a photograph is open it owns the arrows, so stepping through a
      // set doesn't also turn the pages of the book underneath.
      if (lightboxIsOpen()) {
        if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
        if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); }
        return;
      }
      if (e.key === 'Escape' && $('#page-form').classList.contains('active')) {
        $('#btn-cancel').click();
      }
      if (e.key === 'Escape' && $('#page-shopping').classList.contains('active')) {
        showPage('page-book');
      }
      if (e.key === 'Escape' && $('#page-history').classList.contains('active')) {
        showPage('page-book');
      }
      if (e.key === 'Escape' && $('#page-plan').classList.contains('active')) {
        // First Esc puts back a recipe you're holding, or shuts a note
        // you were typing; the next closes.
        if (planNoting != null) { $('#plan-days .plan-note-form input').value = ''; planNoting = null; renderPlan(); }
        else if (planPicked) { planPicked = null; renderPlan(); } else showPage('page-book');
      }
      if (e.key === 'Escape' && $('#page-staples').classList.contains('active')) {
        closeStaples();
      }
      if (e.key === 'Escape' && $('#page-cover').classList.contains('active')) {
        showPage('page-book');
      }
      if (e.key === 'Escape' && $('#page-photo').classList.contains('active')) {
        openAlbum();
      }
      if (e.key === 'Escape' && $('#page-help').classList.contains('active')) {
        if (helpFromQr !== null) backToQr();
        else { showHelpBack(false); showPage('page-book'); }
      }
      if (e.key === 'Escape' && $('#page-categories').classList.contains('active')) {
        rebuildAndShowContents();
      }
      if ($('#page-cook').classList.contains('active')) cookKey(e);
      if ($('#page-book').classList.contains('active') && document.activeElement.tagName !== 'INPUT') {
        if (e.key === 'ArrowRight') goToBookView(book.currentView + 1);
        if (e.key === 'ArrowLeft') goToBookView(book.currentView - 1);
      }
      // "/" brings the bar out with the search box ready to type in, and
      // puts it away again — from the search box too, so a slash can't be
      // searched for, which nobody wants to do in a cookbook.
      const typingIn = document.activeElement;
      const elsewhere = /^(INPUT|TEXTAREA|SELECT)$/.test(typingIn.tagName) && typingIn.id !== 'search-input';
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !elsewhere
          && $('#page-book').classList.contains('active') && !document.fullscreenElement) {
        e.preventDefault();   // or the slash lands in the box
        if ($('#toolbar').classList.contains('collapsed')) {
          setToolbarCollapsed(false);
          $('#search-input').focus();
        } else {
          $('#search-input').blur();
          setToolbarCollapsed(true);
        }
      }
    });
  }

  function init() {
    load();
    loadPageSound();
    applyFontScale(getFontScale(), false); // before first layout, so it paginates at the right size
    wireEvents();
    rebuildBook();
    jumpToLeaf(0);
    // Prefer the server-side backup when it's there; only fall back to the
    // browser file-permission route when it isn't.
    initServerBackup().then(ok => {
      if (!ok) initBackup();
      startServerHeartbeat();
      backfillPhotoSizes();
    });
  }

  // The web version (web-app/setup.js) adds this script after the page has loaded.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
