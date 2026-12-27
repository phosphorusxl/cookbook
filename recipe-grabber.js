/* "Copy to Cookbook": a bookmark that runs on a recipe website and copies the
   recipe, ready for "Paste a recipe" in the cookbook. add-bookmark.html turns
   this file into the bookmark.

   It only gathers what the page says; the cookbook (app.js, readPastedRecipe)
   does the tidying, so a better tidy never means making the bookmark again.

   Where it looks, in order:
   1. The recipe a site describes for search engines (schema.org Recipe, in
      JSON-LD). Most big recipe sites have one, and it's exact.
   2. The same, written into the page's own markup (microdata).
   3. Whatever text is selected on the page.
   Only comments in this style, as the bookmark is one long line. */
(async () => {
  const MARK = 'myCookbookRecipe';
  const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const isRecipe = (o) => o && typeof o === 'object'
    && list(o['@type']).some(t => /(^|[:/])Recipe$/i.test(String(t)));
  const absolute = (u) => { try { return new URL(String(u), location.href).href; } catch (e) { return ''; } };
  /* Sites often list several sizes of the photo, smallest first: take the
     widest one the list says, going by its width or a size in its address. */
  const imageOf = (v) => {
    let best = '', bestSize = -1;
    for (const i of list(v)) {
      const u = typeof i === 'string' ? i : i && (i.url || i.contentUrl || i['@id']);
      if (!u) continue;
      const sized = String(u).match(/(\d{2,4})x(\d{2,4})/);
      const size = Number(i && i.width && (i.width.value || i.width)) || (sized ? Number(sized[1]) : 0);
      if (size > bestSize) { best = absolute(u); bestSize = size; }
    }
    return best;
  };

  /* 1. JSON-LD, which may hold the recipe inside a list, a @graph or another item. */
  function findRecipe(node, seen) {
    if (!node || typeof node !== 'object' || seen.has(node)) return null;
    seen.add(node);
    if (isRecipe(node)) return node;
    for (const v of Array.isArray(node) ? node : Object.values(node)) {
      const found = findRecipe(v, seen);
      if (found) return found;
    }
    return null;
  }
  function fromJsonLd() {
    for (const s of document.querySelectorAll('script[type*="ld+json" i]')) {
      try {
        const found = findRecipe(JSON.parse(s.textContent), new Set());
        if (found) return found;
      } catch (e) { /* a broken block: try the next */ }
    }
    return null;
  }

  /* 2. Microdata: itemprop attributes inside an itemtype of Recipe. */
  function fromMicrodata() {
    const root = [...document.querySelectorAll('[itemscope][itemtype]')]
      .find(el => /schema\.org\/Recipe$/i.test(el.getAttribute('itemtype').trim()));
    if (!root) return null;
    const own = (name) => [...root.querySelectorAll(`[itemprop~="${name}"]`)];
    const value = (el) => el.getAttribute('content') || el.getAttribute('datetime')
      || (el.tagName === 'IMG' ? el.currentSrc || el.src : '') || (el.tagName === 'META' ? '' : el.innerText);
    const first = (name) => { const el = own(name)[0]; return el ? value(el) : ''; };
    return {
      name: first('name'),
      recipeIngredient: own('recipeIngredient').concat(own('ingredients')).map(value),
      recipeInstructions: own('recipeInstructions').map(el => el.innerText || value(el)),
      recipeYield: first('recipeYield'),
      prepTime: first('prepTime'),
      cookTime: first('cookTime'),
      totalTime: first('totalTime'),
      recipeCategory: first('recipeCategory'),
      image: first('image')
    };
  }

  const site = (r) => {
    const meta = document.querySelector('meta[property="og:site_name"]');
    const pub = r && list(r.publisher)[0];
    return (meta && meta.content) || (pub && pub.name) || location.hostname.replace(/^www\./, '');
  };
  const recipe = fromJsonLd() || fromMicrodata();
  const selected = String(getSelection() || '').trim();
  let found = null;
  if (recipe) {
    found = {
      [MARK]: 1,
      name: recipe.name, recipeIngredient: recipe.recipeIngredient || recipe.ingredients,
      recipeInstructions: recipe.recipeInstructions, recipeYield: recipe.recipeYield,
      prepTime: recipe.prepTime, cookTime: recipe.cookTime, totalTime: recipe.totalTime,
      recipeCategory: recipe.recipeCategory, imageUrl: imageOf(recipe.image)
    };
  } else if (selected.length > 20) {
    found = { [MARK]: 1, text: selected };
  }

  /* A note on the page saying what happened, kept apart from the site's own styles. */
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    .box{font:15px/1.45 Georgia,serif;color:#2a2420;background:#fbf6ec;border:1px solid #c9b48a;border-radius:8px;
      box-shadow:0 6px 24px rgba(0,0,0,.25);padding:14px 16px;max-width:320px}
    b{color:#6b1f2a} p{margin:0 0 8px} p:last-child{margin:0}
    button{font:inherit;cursor:pointer;border-radius:5px;border:1px solid #8a6a3e;background:#5a3e26;color:#f3e6c8;padding:5px 12px;margin:4px 8px 0 0}
    .x{float:right;background:none;border:none;color:#6b5c47;margin:-6px -8px 0 6px;font-size:18px}</style>
    <div class="box"><button class="x" title="Close">✕</button><div class="msg"></div></div>`;
  const say = (html) => { shadow.querySelector('.msg').innerHTML = html; };
  const close = () => host.remove();
  shadow.querySelector('.x').onclick = close;
  (document.body || document.documentElement).appendChild(host);
  const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  /* Sites often write names with &amp; and the like; a textarea reads them without running anything. */
  const words = (s) => { const t = document.createElement('textarea'); t.innerHTML = String(s); return t.value.replace(/<[^>]*>/g, '').trim(); };

  if (!found) {
    say('<p><b>No recipe found on this page.</b></p><p>Select the recipe’s words with the mouse, then click <b>Copy to Cookbook</b> again.</p>');
    return;
  }
  const page = location.origin + location.pathname;
  found.source = `${site(recipe)}: ${page}`;

  const copy = async (text) => {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* try the older way */ }
    const box = document.createElement('textarea');
    box.value = text;
    box.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    document.body.appendChild(box);
    box.select();
    let done = false;
    try { done = document.execCommand('copy'); } catch (e) { done = false; }
    box.remove();
    return done;
  };
  const what = found.name ? `<b>${esc(words(found.name))}</b>` : 'The recipe you selected';
  const copied = () => {
    say(`<p>✓ ${what} is copied.</p><p>In your cookbook, click <b>＋ New recipe</b>, then <b>📋 Paste a recipe</b>.</p>`);
    setTimeout(close, 12000);
  };
  const offerButton = (text) => {
    say(`<p>${what} is ready.</p><button class="go">Copy it</button>`);
    shadow.querySelector('.go').onclick = async () => { if (await copy(text)) copied(); };
  };

  /* Copy straight away, while the click still counts. Then try again with the
     photo, if the site lets it be fetched; if that's refused, the cookbook
     can still try the photo's address itself. */
  const plain = JSON.stringify(found);
  if (!await copy(plain)) { offerButton(plain); return; }
  copied();
  if (!found.imageUrl) return;
  try {
    const got = await Promise.race([fetch(found.imageUrl, { mode: 'cors', credentials: 'omit' }),
      new Promise((_, no) => setTimeout(() => no(new Error('slow')), 4000))]);
    if (!got.ok) return;
    const bitmap = await createImageBitmap(await got.blob());
    const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    await copy(JSON.stringify({ ...found, image: canvas.toDataURL('image/jpeg', 0.82) }));
  } catch (e) { /* no photo from here: the copy without it stands */ }
})();
