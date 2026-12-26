// The web version's way in. Makes sure the app is installed, a folder has been
// chosen and Chrome still allows saving to it, and only then opens the book
// (app.js) — so the book never opens without somewhere to save.
(() => {
  'use strict';

  document.documentElement.classList.add('web-version');   // lets the book fill the window

  const installed = matchMedia('(display-mode: standalone)').matches;
  let installPrompt = null;
  let inBrowser = false;   // chose to carry on without installing
  let opened = false;
  let checks = 0;
  let isReady = false;     // the service worker is answering for this page

  const panel = document.createElement('div');
  panel.id = 'web-setup';
  panel.className = 'dialog-backdrop';
  panel.style.background = '#2a2420';
  panel.hidden = true;
  document.body.appendChild(panel);

  function show(title, lines, buttons) {
    panel.innerHTML = `<div class="dialog-card" role="dialog" aria-modal="true" aria-labelledby="web-setup-title">
      <h2 class="page-heading" id="web-setup-title"></h2>
      <div class="dialog-message"></div>
      <div class="dialog-buttons"></div></div>`;
    panel.querySelector('h2').textContent = title;
    lines.forEach(line => {
      const p = document.createElement('p');
      p.textContent = line;
      panel.querySelector('.dialog-message').appendChild(p);
    });
    buttons.forEach(([label, press, main]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tb-btn' + (main ? ' primary' : '');
      b.textContent = label;
      b.onclick = press;
      panel.querySelector('.dialog-buttons').appendChild(b);
    });
    panel.hidden = false;
  }

  async function howThingsStand() {
    const kept = await keptFolder();
    if (!kept) return installed || inBrowser ? 'choose' : 'install';
    if (await kept.root.queryPermission({ mode: 'readwrite' }) !== 'granted') return 'allow';
    try {
      const dir = await openFolder(kept);
      await dir.keys().next();   // fails if the folder has been moved or deleted
    } catch (e) {
      return 'missing';
    }
    return (await fetch('ping', { cache: 'no-store' })).ok ? 'ready' : 'unreadable';
  }

  const SCREENS = {
    install() {
      if (installPrompt) {
        show('My Cookbook', ['Install the cookbook to give it its own icon. It then works without the internet.'],
          [['Not now', () => { inBrowser = true; refresh(); }], ['Install', install, true]]);
      } else {
        show('My Cookbook', ['To install the cookbook, click the install icon at the right-hand end of the address bar.',
          'Already installed it? Close this and open My Cookbook from your apps.'],
          [['Use it here instead', () => { inBrowser = true; refresh(); }]]);
      }
    },
    choose() {
      show('Where should your recipes be kept?',
        ['Choose a folder on this computer. A new, empty one called “Cookbook” is best.',
          'Your recipes and photos are saved there as you go. They are never sent over the internet.'],
        [['Choose a folder…', choose, true]]);
    },
    allow() {
      show('Welcome back', ['Chrome needs your permission to open your recipes folder.',
        'If it offers “Allow on every visit”, choose that and it won’t ask again.'],
        [['Open my cookbook', allow, true]]);
    },
    missing() {
      show('Your recipes folder isn’t there', ['It may have been moved, renamed or deleted. Put it back and try again, or show the cookbook where it is now.'],
        [['Try again', refresh], ['Choose the folder…', choose, true]]);
    },
    unreadable() {
      show('Your recipes couldn’t be read', [`The file ${BACKUP_FILE} in your recipes folder can’t be opened. Nothing has been changed.`,
        'Earlier copies of it are in the “backups” folder beside it.'],
        [['Choose a different folder…', choose], ['Try again', refresh, true]]);
    }
  };

  async function refresh() {
    const check = ++checks;
    const state = await howThingsStand();
    if (check !== checks) return;   // a later check has a newer answer
    if (state !== 'ready') { SCREENS[state](); return; }
    panel.hidden = true;
    if (opened) return;
    opened = true;
    const app = document.createElement('script');
    app.src = 'app.js';
    document.body.appendChild(app);
  }

  async function install() {
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    installPrompt = null;
    if (outcome === 'accepted') {
      show('Installed', ['Open My Cookbook from your apps to carry on. You can close this page.'], []);
    } else refresh();
  }

  async function choose() {
    let root;
    try {
      root = await window.showDirectoryPicker({ id: 'cookbook', mode: 'readwrite', startIn: 'documents' });
    } catch (e) {
      if (e.name !== 'AbortError') console.error('Could not open that folder', e);
      return;
    }
    const names = [];
    for await (const name of root.keys()) names.push(name);
    // A folder with other things in it gets a Cookbook folder of its own,
    // rather than having the book's files mixed in with them.
    const inside = !names.includes(BACKUP_FILE) && names.some(name => !name.startsWith('.'));
    if (inside) await root.getDirectoryHandle('Cookbook', { create: true });
    await keepFolder({ root, inside });
    refresh();
  }

  async function allow() {
    const kept = await keptFolder();
    await kept.root.requestPermission({ mode: 'readwrite' });
    refresh();
  }

  // Resolves once the service worker is handling this page's requests.
  async function ready() {
    await navigator.serviceWorker.register('sw.js');
    const { active } = await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return;
    await new Promise(resolve => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
      active.postMessage('claim');
    });
  }

  async function start() {
    if (!navigator.serviceWorker || !window.showDirectoryPicker) {
      show('This needs Chrome', ['Open this page in Chrome on a computer or Chromebook. Phones, tablets and some other browsers can’t save to a folder.'], []);
      return;
    }
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      installPrompt = e;
      if (isReady && !opened) refresh();
    });
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data === 'folder-trouble') refresh();
    });
    await ready();
    isReady = true;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    await refresh();
  }

  start().catch((e) => {
    console.error('Could not start', e);
    show('The cookbook couldn’t open', ['Check you’re connected to the internet, then try again.'],
      [['Try again', () => location.reload(), true]]);
  });
})();
