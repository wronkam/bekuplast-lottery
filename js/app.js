/* Application flow: data loading, lottery state machine, UI rendering. */
(function () {
  'use strict';
  const L = window.Lottery;
  const cfg = window.LOTTERY_CONFIG;
  const T = L.i18n.T;   // T.key -> text in the current language
  const t = L.i18n.t;   // t('key', ...args)
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const prefs = Object.assign(
    {
      sound: cfg.sound, drawOrder: cfg.drawOrder, lang: cfg.language,
      showList: !!cfg.showPrizeList, topbarHidden: false,
      redrawDiscard: cfg.redrawRemovesWinner !== false,
      introOnly: cfg.startScreenImageOnly !== false,
    },
    L.store.loadPrefs(),
  );
  // older versions stored a winner sound only -> map it to the matching sound set
  if (prefs.winSound && !prefs.soundSet) {
    prefs.soundSet = { fanfare: 'classic', tada: 'gameshow', applause: 'gameshow' }[prefs.winSound] || prefs.winSound;
  }
  delete prefs.winSound;
  delete prefs.style; // the classic pie wheel was removed

  let data = null;       // { names[], prizes[], byId, key, source, warnings[], namesText, prizesText, images[] }
  let state = null;      // { key, order[], current, results{prizeId: {nameIndex, name}}, showSummary }
  let wheel = null;
  let wheelPool = [];    // name indices currently on the wheel (same order as wheel items)
  let spinningPrizeId = null;
  let busy = false;
  let loadFailure = null; // error from loading the data files (shown in the UI)
  let customStart = null; // { url, name } – start-screen image chosen in Settings (IndexedDB 'file:startImage')
  const customSound = { spin: null, win: null }; // own sound Files from Settings (IndexedDB 'file:spinSound' / 'file:winSound')

  /* =====================================================================
   * Data
   * ===================================================================== */
  function hash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36);
  }

  function encodingWarning(labelKey, decoded) {
    return decoded.encoding === 'utf-8' ? [] : [t('encodingWarning', t(labelKey), decoded.encoding)];
  }

  async function loadData() {
    const upload = await L.store.getUpload();
    let namesText, prizesText, images = [], source, warnings = [];
    if (upload) {
      source = 'upload';
      ({ namesText, prizesText } = upload);
      images = upload.images || [];
      warnings = upload.warnings || [];
    } else {
      source = 'demo';
      const [n, p] = await Promise.all([L.csv.fetchText(cfg.data.namesUrl), L.csv.fetchText(cfg.data.prizesUrl)]);
      namesText = n.text;
      prizesText = p.text;
      warnings.push(...encodingWarning('namesFile', n), ...encodingWarning('prizesFile', p));
    }
    const N = L.csv.parseNames(namesText, cfg);
    const P = L.csv.parsePrizes(prizesText, cfg);
    const imageUrls = new Map(images.map((f) => [f.name.toLowerCase(), URL.createObjectURL(f)]));
    const resolveImage = (path) => {
      if (!path) return '';
      const base = path.split(/[\\/]/).pop().toLowerCase();
      return imageUrls.get(base) || path;
    };
    P.prizes.forEach((p) => { p.imageUrl = resolveImage(p.image); });
    return {
      names: N.names,
      prizes: P.prizes,
      byId: Object.fromEntries(P.prizes.map((p) => [p.id, p])),
      key: hash(N.names.join('\n') + '|' + P.prizes.map((p) => `${p.rank}:${p.name}`).join('|')),
      source,
      warnings: [...warnings, ...N.warnings, ...P.warnings],
      namesText, prizesText, images,
    };
  }

  /* =====================================================================
   * State
   * ===================================================================== */
  function createState() {
    const dir = prefs.drawOrder === 'desc' ? -1 : 1;
    const order = data.prizes
      .map((p, i) => ({ p, i }))
      .sort((a, b) => dir * (a.p.rank - b.p.rank) || a.i - b.i)
      .map((x) => x.p.id);
    // current = -1 is the start screen (only when a start image is configured)
    state = {
      key: data.key, order, current: startImageUrl() ? -1 : 0, results: {}, showSummary: false,
      discarded: [], // name indices removed by a redraw (↻) (out of the whole draw)
      skipped: {},   // prizeId -> name indices skipped for that prize only (redraw with "remove" off)
      redraws: [],   // history: { prizeId, nameIndex, name, discarded }
    };
    save();
  }
  function restoreOrCreateState() {
    const saved = L.store.loadState();
    if (saved && saved.key === data.key && Array.isArray(saved.order)) state = saved;
    else createState();
  }
  const save = () => L.store.saveState(state);
  const inIntro = () => state.current < 0;
  const currentPrize = () => (inIntro() ? null : data.byId[state.order[state.current]]);
  /** Start-screen image of the active theme (theme.startImage, else config.startImage). */
  function startImageUrl() {
    if (customStart) return customStart.url; // own image from Settings wins
    const th = cfg.themes[document.documentElement.dataset.theme] || {};
    return ('startImage' in th ? th.startImage : cfg.startImage) || '';
  }
  const resultOf = (id) => (id === spinningPrizeId ? undefined : state.results[id]);
  const isLast = () => state.current >= state.order.length - 1;
  const anyResults = () => Object.keys(state.results).length > 0;
  /** Name indices that can still be drawn for the current prize. */
  function eligible() {
    const out = new Set(Object.values(state.results).map((r) => r.nameIndex));
    (state.discarded || []).forEach((i) => out.add(i));
    const cur = currentPrize();
    if (cur) ((state.skipped || {})[cur.id] || []).forEach((i) => out.add(i));
    return data.names.map((_, i) => i).filter((i) => !out.has(i));
  }
  /** The redraw button (↻) is offered once the current prize has a real winner and someone else is left to draw. */
  function canRedraw() {
    if (busy || !data || !state || inIntro() || spinningPrizeId) return false;
    const res = state.results[currentPrize().id];
    return !!(res && res.nameIndex != null) && eligible().length > 0;
  }
  /** Draw the current prize again, e.g. because the drawn person is absent. */
  async function redraw() {
    if (!canRedraw()) return;
    const prize = currentPrize();
    const res = state.results[prize.id];
    const discard = !!prefs.redrawDiscard;
    if (!(await confirmDialog(T.redrawQuestion(res.name, discard), T.redrawOk))) return;
    if (!canRedraw() || state.results[prize.id] !== res) return; // something changed meanwhile
    (state.redraws = state.redraws || []).push({ prizeId: prize.id, nameIndex: res.nameIndex, name: res.name, discarded: discard });
    if (discard) (state.discarded = state.discarded || []).push(res.nameIndex);
    else {
      state.skipped = state.skipped || {};
      (state.skipped[prize.id] = state.skipped[prize.id] || []).push(res.nameIndex);
    }
    delete state.results[prize.id];
    save();
    prepareWheel();
    render();
    spin();
  }

  /* =====================================================================
   * Wheel preparation & drawing
   * ===================================================================== */
  function prepareWheel() {
    const res = inIntro() ? null : state.results[currentPrize().id];
    let pool = eligible();
    if (res && res.nameIndex != null) pool.push(res.nameIndex); // keep the winner visible after a reload
    pool = L.fx.shuffle(pool);
    wheelPool = pool;
    wheel.setItems(pool.map((i) => data.names[i]));
    if (res && res.nameIndex != null) {
      wheel.p = pool.indexOf(res.nameIndex);
      wheel.highlight = 1;
    }
  }

  async function spin() {
    if (busy || inIntro()) return;
    const prize = currentPrize();
    if (state.results[prize.id]) return;
    if (!wheelPool.length) {
      state.results[prize.id] = { nameIndex: null, name: null };
      save();
      render();
      return;
    }
    busy = true;
    L.fx.sound.ensure();
    const pos = L.fx.randomInt(wheelPool.length);
    const nameIndex = wheelPool[pos];
    // Commit BEFORE the animation, so refreshing the page mid-spin cannot re-roll the result.
    state.results[prize.id] = { nameIndex, name: data.names[nameIndex] };
    spinningPrizeId = prize.id;
    save();
    document.body.classList.add('is-spinning');
    render();

    const stopped = wheel.spinTo(pos);
    L.fx.sound.spinStart(effectiveSoundSet(), wheel.lastSpinMs / 1000); // drum roll / own file, timed to the spin
    await stopped;

    wheel.highlight = 0.01;
    document.body.classList.remove('is-spinning');
    L.fx.sound.win(effectiveSoundSet());
    const wrap = $('wheel-wrap').getBoundingClientRect();
    if (cfg.confetti) L.fx.confetti.burst(wrap.left + wrap.width / 2, wrap.top + wrap.height / 2);
    await sleep(600);

    const from = { left: wrap.left, top: wrap.top + wrap.height / 2 - 30, width: wrap.width, height: 60 };
    await L.fx.flyText(data.names[nameIndex], from, $('winner-name'), cfg.flyAnimationMs);

    spinningPrizeId = null;
    busy = false;
    render();
    const slot = $('winner-slot');
    slot.classList.remove('pop'); void slot.offsetWidth; slot.classList.add('pop');
    if (cfg.confetti) {
      const r = slot.getBoundingClientRect();
      L.fx.confetti.burst(r.left + r.width / 2, r.top + r.height / 2, 70);
    }
    if (isLast() && cfg.autoSummaryDelayMs != null) setTimeout(openSummary, cfg.autoSummaryDelayMs);
  }

  function mainAction() {
    if (busy || !data) return;
    if (!inIntro()) {
      if (!state.results[currentPrize().id]) return spin();
      if (isLast()) return openSummary();
    }
    state.current++; // from the start screen this moves to the first prize, like any "next prize"
    save();
    prepareWheel();
    render(true);
    if (cfg.spinOnNext) spin();
  }

  /* =====================================================================
   * Rendering
   * ===================================================================== */
  function setImage(img, url) {
    const box = img.parentElement;
    box.classList.toggle('no-image', !url);
    img.onerror = () => box.classList.add('no-image');
    if (url && img.getAttribute('src') !== url) img.src = url;
    if (!url) img.removeAttribute('src');
  }

  function render(animatePrize) {
    const intro = inIntro();
    const prize = currentPrize();
    const res = prize ? resultOf(prize.id) : undefined;
    document.body.classList.toggle('intro', intro);

    // prize card (or the start screen)
    if (intro) {
      $('prize-rank').textContent = T.summaryTag;
      $('prize-name').textContent = T.introTitle;
      $('prize-desc').textContent = T.introHint(data.prizes.length, data.names.length);
      setImage($('prize-image'), startImageUrl());
    } else {
      $('prize-rank').textContent = T.rank(prize.rank);
      $('prize-name').textContent = prize.name;
      $('prize-desc').textContent = prize.secondary; // name in the second language
      setImage($('prize-image'), prize.imageUrl);
    }
    if (animatePrize) {
      const card = $('prize-card');
      card.classList.remove('enter'); void card.offsetWidth; card.classList.add('enter');
    }

    // winner slot
    const slot = $('winner-slot');
    slot.classList.toggle('has-winner', !!(res && res.name));
    slot.classList.toggle('no-winner', !!(res && !res.name));
    $('winner-name').textContent = res ? res.name || T.noWinner : T.pending;

    // results list
    const list = $('results-list');
    list.innerHTML = '';
    state.order.forEach((id, i) => {
      const p = data.byId[id];
      const r = resultOf(id);
      const li = document.createElement('li');
      li.className = i === state.current ? 'current' : r ? 'done' : 'upcoming';
      li.innerHTML = '<span class="badge"></span><span class="r-body"><span class="r-prize"></span><span class="r-winner"></span></span>';
      li.querySelector('.badge').textContent = p.rank;
      li.querySelector('.r-prize').textContent = p.name;
      li.querySelector('.r-winner').textContent = r ? r.name || '—' : '';
      list.appendChild(li);
    });
    const cur = list.children[state.current];
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

    // pool & button
    const elig = eligible().length + (spinningPrizeId ? 1 : 0);
    $('pool-info').textContent = T.pool(elig, data.names.length);
    const btn = $('main-btn');
    if (spinningPrizeId) btn.textContent = T.spinning;
    else if (intro) btn.textContent = T.begin;
    else if (!res) btn.textContent = T.spin;
    else if (isLast()) btn.textContent = T.showSummary;
    else btn.textContent = T.next;
    btn.disabled = busy;
    $('btn-redraw').hidden = !canRedraw();
  }

  /* =====================================================================
   * Summary
   * ===================================================================== */
  function openSummary(quiet) {
    if (!data) return;
    state.showSummary = true;
    save();
    const grid = $('summary-grid');
    grid.innerHTML = '';
    data.prizes.slice().sort((a, b) => a.rank - b.rank).forEach((p, i) => {
      const r = state.results[p.id];
      const card = document.createElement('article');
      card.style.setProperty('--i', i);
      card.className = 'summary-card' + (p.rank === 1 ? ' first' : '');
      card.innerHTML = '<div class="s-img"><img alt=""></div><div class="s-rank"></div><div class="s-prize"></div><div class="s-secondary"></div><div class="s-winner"></div>';
      setImage(card.querySelector('img'), p.imageUrl);
      card.querySelector('.s-rank').textContent = T.rank(p.rank);
      card.querySelector('.s-prize').textContent = p.name;
      card.querySelector('.s-secondary').textContent = p.secondary;
      card.querySelector('.s-winner').textContent = r ? r.name || '—' : T.pending;
      grid.appendChild(card);
    });
    $('summary').hidden = false;
    if (cfg.confetti && !quiet) L.fx.confetti.burst(innerWidth / 2, innerHeight / 3, 220);
  }
  function closeSummary() {
    state.showSummary = false;
    save();
    $('summary').hidden = true;
  }
  function exportCsv() {
    const rows = [T.csvHeader];
    data.prizes.slice().sort((a, b) => a.rank - b.rank).forEach((p) => {
      const r = state.results[p.id];
      const before = (state.redraws || []).filter((x) => x.prizeId === p.id).map((x) => x.name).join('; ');
      rows.push([p.rank, p.name, r ? r.name || '' : '', before]);
    });
    const blob = new Blob([L.csv.stringify(rows, cfg.csv.exportDelimiter)], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = T.csvFileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /* =====================================================================
   * Reset / confirm
   * ===================================================================== */
  function confirmDialog(text, okLabel) {
    const dlg = $('confirm-dialog');
    $('confirm-text').textContent = text;
    $('confirm-ok').textContent = okLabel || T.yesReset;
    dlg.returnValue = '';
    dlg.showModal();
    return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
  }
  async function resetLottery() {
    if (busy || !data) return;
    if (!(await confirmDialog(T.resetQuestion))) return;
    $('summary').hidden = true;
    createState();
    prepareWheel();
    render(true);
  }

  /* =====================================================================
   * Settings dialog
   * ===================================================================== */
  function fillSettings() {
    $('data-status').textContent = data
      ? T.dataStatus(data.source, data.names.length, data.prizes.length)
      : T.loadError;
    const warn = $('data-warnings');
    warn.innerHTML = '';
    (data ? data.warnings : []).forEach((w) => {
      const li = document.createElement('li');
      li.textContent = w;
      warn.appendChild(li);
    });
    $('opt-order').value = prefs.drawOrder;
    $('opt-sound').checked = prefs.sound;
    $('opt-list').checked = prefs.showList;
    $('opt-redraw-discard').checked = prefs.redrawDiscard;
    $('opt-intro-only').checked = prefs.introOnly;
    $('btn-start-default').hidden = !customStart;
    $('opt-sound-set').value = effectiveSoundSet();
    updateCustomSoundRow();
    $('order-hint').hidden = !(state && anyResults());
  }
  function openSettings() {
    fillSettings();
    $('load-error').textContent = loadFailure ? loadFailureText() : '';
    $('settings-dialog').showModal();
  }

  async function loadFiles() {
    const err = $('load-error');
    err.textContent = '';
    try {
      const nf = $('file-names').files[0];
      const pf = $('file-prizes').files[0];
      const imgs = [...$('file-images').files];
      if (!nf && !pf && !imgs.length) throw new Error(T.chooseAnyFile);
      const warnings = [];
      let namesText = data && data.namesText, prizesText = data && data.prizesText;
      if (nf) { const d = await L.csv.readFile(nf); namesText = d.text; warnings.push(...encodingWarning('namesFile', d)); }
      if (pf) { const d = await L.csv.readFile(pf); prizesText = d.text; warnings.push(...encodingWarning('prizesFile', d)); }
      if (!namesText) throw new Error(T.chooseNames);
      if (!prizesText) throw new Error(T.choosePrizes);
      L.csv.parseNames(namesText, cfg); // validate (throws with a readable message)
      L.csv.parsePrizes(prizesText, cfg);
      const images = imgs.length ? imgs : (data && data.source === 'upload' ? data.images : []);
      if (state && anyResults() && !(await confirmDialog(T.loadResetQuestion, T.loadResetOk))) return;
      await L.store.setUpload({ namesText, prizesText, images, warnings });
      L.store.clearState();
      location.reload();
    } catch (e) {
      err.textContent = e.message;
    }
  }

  async function restoreDemo() {
    if (state && anyResults() && !(await confirmDialog(T.demoResetQuestion, T.demoResetOk))) return;
    await L.store.clearUpload();
    L.store.clearState();
    location.reload();
  }

  /* =====================================================================
   * Misc UI
   * ===================================================================== */
  /**
   * Switch theme: swap the theme stylesheet (only the active one is loaded),
   * set the theme's logo, and let the wheel canvas re-read the CSS variables.
   */
  function applyTheme(name) {
    if (!cfg.themes[name]) name = cfg.theme;
    document.documentElement.dataset.theme = name;
    const th = cfg.themes[name] || {};
    const logo = 'logoUrl' in th ? th.logoUrl : cfg.logoUrl;
    ['logo', 'summary-logo'].forEach((id) => {
      $(id).hidden = !logo;
      if (logo) $(id).src = logo; else $(id).removeAttribute('src');
    });
    $('theme-select').value = name;
    $('opt-theme').value = name;
    if ($('opt-sound-set').options.length) { $('opt-sound-set').value = effectiveSoundSet(); updateCustomSoundRow(); }
    if (data && state && wheel) render(); // the start screen image can differ per theme
    const href = window.lotteryThemeHref(name);
    const old = $('theme-css');
    if (old && old.getAttribute('href') === href) { L.theme.read(); fitToolbar(); return; }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = link.onerror = () => {
      if (old) old.remove();
      link.id = 'theme-css';
      L.theme.read();
      fitToolbar(); // button sizes & fonts differ between themes
    };
    if (old) old.after(link); else document.head.appendChild(link);
  }

  /**
   * If the top bar is too crowded, move the Style drop-down into Settings -> Options.
   * Measures the toolbar with the drop-down shown, so there is no flip-flopping.
   */
  function fitToolbar() {
    if (document.body.classList.contains('topbar-hidden')) return; // nothing to measure
    const bar = $('topbar');
    const tb = bar.querySelector('.toolbar');
    document.body.classList.remove('compact-toolbar');
    const cs = getComputedStyle(tb);
    const gap = parseFloat(cs.columnGap) || 0;
    const items = [...tb.children].filter((el) => el.offsetParent !== null);
    const needed = items.reduce((w, el) => w + el.getBoundingClientRect().width, 0) + gap * (items.length - 1);
    const bcs = getComputedStyle(bar);
    const inner = bar.clientWidth - parseFloat(bcs.paddingLeft) - parseFloat(bcs.paddingRight);
    const logo = $('logo');
    const brandMin = (logo.hidden ? 0 : logo.getBoundingClientRect().width + 32) + 170; // keep room for the title
    const stacked = getComputedStyle(bar).gridTemplateColumns.split(' ').length === 1; // phone layout
    const available = stacked ? inner : inner - brandMin - (parseFloat(bcs.columnGap) || 0);
    document.body.classList.toggle('compact-toolbar', needed > available);
  }

  const themeLabel = (name) => {
    const l = (cfg.themes[name] || {}).label;
    return (l && typeof l === 'object' ? l[L.i18n.lang] || l.en : l) || name;
  };

  /** Switch UI language and re-render everything that shows text. */
  function applyLanguage(code) {
    const langs = L.i18n.languages();
    if (!langs.includes(code)) code = langs.includes(cfg.language) ? cfg.language : langs[0];
    L.i18n.set(code);
    L.i18n.applyStatic();
    document.title = T.title;
    $('btn-lang').innerHTML = langs
      .map((l) => `<span data-lang="${l}" class="${l === code ? 'active' : ''}" title="${window.LOTTERY_I18N[l].languageName || l}">${l.toUpperCase()}</span>`).join('');
    buildSoundOptions();
    const current = document.documentElement.dataset.theme;
    const themeOptions = Object.keys(cfg.themes).map((k) => `<option value="${k}">${themeLabel(k)}</option>`).join('');
    ['theme-select', 'opt-theme'].forEach((id) => { $(id).innerHTML = themeOptions; $(id).value = current; });
    fitToolbar(); // labels change width with the language
    if (data && state) {
      render();
      if (!$('summary').hidden) openSummary(true);
    } else if (loadFailure) showLoadFailure();
    if ($('settings-dialog').open) {
      fillSettings();
      if (loadFailure) $('load-error').textContent = loadFailureText();
    }
  }
  function setLanguage(code) {
    prefs.lang = code;
    L.store.savePrefs(prefs);
    dropUrlParam('lang');
    applyLanguage(code);
  }
  function nextLanguage() {
    const langs = L.i18n.languages();
    setLanguage(langs[(langs.indexOf(L.i18n.lang) + 1) % langs.length]);
  }
  function dropUrlParam(name) {
    const url = new URL(location.href);
    if (url.searchParams.has(name)) { url.searchParams.delete(name); history.replaceState(null, '', url); }
  }

  const loadFailureText = () => (location.protocol === 'file:' ? T.fileProtocolError : loadFailure.message);
  function showLoadFailure() {
    $('prize-name').textContent = T.loadError;
    $('prize-rank').textContent = '';
    $('main-btn').textContent = T.spin;
    $('main-btn').disabled = true;
  }

  /** Layout preferences: prize list on/off, top bar hidden/shown. */
  function applyLayoutPrefs() {
    document.body.classList.toggle('hide-list', !prefs.showList);
    document.body.classList.toggle('intro-solo', !!prefs.introOnly); // only matters together with body.intro
    document.body.classList.toggle('topbar-hidden', !!prefs.topbarHidden);
    if (!prefs.topbarHidden) fitToolbar();
  }
  function toggleTopbar() {
    prefs.topbarHidden = !prefs.topbarHidden;
    L.store.savePrefs(prefs);
    applyLayoutPrefs();
  }

  /* ---------- Start-screen image & draw sounds chosen in Settings ---------- */
  function setCustomStart(file) {
    if (customStart) URL.revokeObjectURL(customStart.url);
    customStart = file ? { url: URL.createObjectURL(file), name: file.name } : null;
    $('btn-start-default').hidden = !customStart;
    if (data && state && wheel) render();
  }
  /** Draw sound set: user's choice, else the theme's default, else config.soundSet. */
  function effectiveSoundSet() {
    const th = cfg.themes[document.documentElement.dataset.theme] || {};
    const name = prefs.soundSet || th.soundSet || cfg.soundSet || 'classic';
    return L.fx.soundSets.includes(name) ? name : 'classic';
  }
  function buildSoundOptions() {
    const sel = $('opt-sound-set');
    const opt = (k) => `<option value="${k}">${t('sound_' + k)}</option>`;
    const all = L.fx.soundSets.filter((k) => k !== 'custom');
    sel.innerHTML = all.filter((k) => !k.startsWith('xmas_')).map(opt).join('')
      + `<optgroup label="${T.soundGroupXmas}">${all.filter((k) => k.startsWith('xmas_')).map(opt).join('')}</optgroup>`
      + '<option value="custom"></option>';
    // file names are user data -> textContent
    const names = [customSound.spin, customSound.win].filter(Boolean).map((f) => f.name).join(' + ');
    sel.querySelector('option[value="custom"]').textContent = names ? T.customSoundName(names) : T.sound_custom;
    sel.value = effectiveSoundSet();
    updateCustomSoundRow();
  }
  function updateCustomSoundRow() {
    $('custom-sound-row').hidden = $('opt-sound-set').value !== 'custom';
  }
  const previewSound = () => L.fx.sound.preview(effectiveSoundSet());
  /** An own sound file was chosen for slot 'spin' (during the draw) or 'win' (after it). */
  async function setOwnSound(slot, file) {
    $('sound-error').textContent = '';
    try {
      await L.fx.sound.setCustom(slot, file);
    } catch (err) {
      $('sound-error').textContent = T.soundLoadError;
      return;
    }
    try { await L.store.setFile(slot === 'spin' ? 'spinSound' : 'winSound', file); } catch (err) { /* still used for this visit */ }
    customSound[slot] = file;
    prefs.soundSet = 'custom';
    L.store.savePrefs(prefs);
    buildSoundOptions();
    previewSound();
  }

  function updateSoundBtn() {
    $('btn-sound').textContent = prefs.sound ? '🔊' : '🔇';
    L.fx.sound.enabled = prefs.sound;
  }
  function toggleSound() {
    prefs.sound = !prefs.sound;
    L.store.savePrefs(prefs);
    updateSoundBtn();
  }
  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
  }

  function bindEvents() {
    $('main-btn').addEventListener('click', mainAction);
    $('btn-reset').addEventListener('click', resetLottery);
    $('btn-summary-reset').addEventListener('click', resetLottery);
    $('btn-summary-close').addEventListener('click', closeSummary);
    $('btn-export').addEventListener('click', exportCsv);
    $('btn-print').addEventListener('click', () => window.print());
    $('btn-sound').addEventListener('click', toggleSound);
    $('btn-fullscreen').addEventListener('click', toggleFullscreen);
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-load-files').addEventListener('click', loadFiles);
    $('btn-demo-data').addEventListener('click', restoreDemo);
    const onThemeChange = (e) => {
      prefs.theme = e.target.value;
      L.store.savePrefs(prefs);
      dropUrlParam('theme');
      applyTheme(prefs.theme);
      if (e.target.id === 'theme-select') e.target.blur(); // so Space/Enter go back to driving the lottery
    };
    $('theme-select').addEventListener('change', onThemeChange);
    $('opt-theme').addEventListener('change', onThemeChange);
    new ResizeObserver(() => fitToolbar()).observe($('topbar'));
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitToolbar);
    $('logo').addEventListener('load', fitToolbar);
    // Click a language code to pick it directly (clicking the button's padding cycles).
    $('btn-lang').addEventListener('click', (e) => {
      const pick = e.target.closest('[data-lang]');
      if (pick) setLanguage(pick.dataset.lang); else nextLanguage();
    });
    $('opt-sound').addEventListener('change', (e) => {
      prefs.sound = e.target.checked;
      L.store.savePrefs(prefs);
      updateSoundBtn();
    });
    $('file-start').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try { await L.store.setFile('startImage', f); } catch (err) { /* still used for this visit */ }
      setCustomStart(f);
      e.target.value = '';
    });
    $('btn-start-default').addEventListener('click', async () => {
      await L.store.clearFile('startImage');
      setCustomStart(null);
    });
    $('opt-sound-set').addEventListener('change', (e) => {
      prefs.soundSet = e.target.value;
      L.store.savePrefs(prefs);
      $('sound-error').textContent = '';
      updateCustomSoundRow();
      if (e.target.value !== 'custom' || customSound.spin || customSound.win) previewSound();
    });
    [['file-spin-sound', 'spin'], ['file-win-sound', 'win']].forEach(([id, slot]) => {
      $(id).addEventListener('change', async (e) => {
        const f = e.target.files[0];
        if (f) await setOwnSound(slot, f);
        e.target.value = '';
      });
    });
    $('btn-sound-preview').addEventListener('click', previewSound);
    $('opt-intro-only').addEventListener('change', (e) => {
      prefs.introOnly = e.target.checked;
      L.store.savePrefs(prefs);
      applyLayoutPrefs();
    });
    $('btn-redraw').addEventListener('click', (e) => { e.currentTarget.blur(); redraw(); });
    $('opt-redraw-discard').addEventListener('change', (e) => {
      prefs.redrawDiscard = e.target.checked;
      L.store.savePrefs(prefs);
    });
    $('opt-list').addEventListener('change', (e) => {
      prefs.showList = e.target.checked;
      L.store.savePrefs(prefs);
      applyLayoutPrefs();
    });
    $('btn-hide-topbar').addEventListener('click', toggleTopbar);
    $('btn-show-topbar').addEventListener('click', (e) => { toggleTopbar(); e.currentTarget.blur(); });
    $('opt-order').addEventListener('change', async (e) => {
      const order = e.target.value;
      // Changing the order mid-lottery would scramble which prizes are done, so it restarts the draw.
      if (data && state && anyResults() && !(await confirmDialog(T.orderResetQuestion, T.orderResetOk))) {
        e.target.value = prefs.drawOrder;
        return;
      }
      prefs.drawOrder = order;
      L.store.savePrefs(prefs);
      if (data) {
        $('summary').hidden = true;
        createState();
        prepareWheel();
        render(true);
        fillSettings();
      }
    });
    // Remove focus from toolbar buttons so Space/Enter always drive the lottery.
    document.querySelectorAll('.toolbar button').forEach((b) => b.addEventListener('click', () => b.blur()));

    document.addEventListener('keydown', (e) => {
      if (document.querySelector('dialog[open]') || e.target.closest('input, select, textarea')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Space / Enter / → / PageDown (presentation clickers) = main button
      if ([' ', 'Enter', 'ArrowRight', 'PageDown'].includes(e.key)) {
        e.preventDefault();
        if ($('summary').hidden) mainAction();
      } else if (e.key === 'f' || e.key === 'F') toggleFullscreen();
      else if (e.key === 'm' || e.key === 'M') toggleSound();
      else if (e.key === 'l' || e.key === 'L') nextLanguage();
      else if (e.key === 'h' || e.key === 'H') toggleTopbar();
      else if ((e.key === 'r' || e.key === 'R') && $('summary').hidden) redraw();
      else if (e.key === 'Escape' && !$('summary').hidden) closeSummary();
    });
  }

  /* =====================================================================
   * Boot
   * ===================================================================== */
  async function init() {
    const urlLang = new URLSearchParams(location.search).get('lang');
    applyLanguage(L.i18n.languages().includes(urlLang) ? urlLang : prefs.lang);
    applyTheme(document.documentElement.dataset.theme); // chosen & loaded early by the inline script in <head>
    applyLayoutPrefs();

    L.fx.confetti.init($('confetti'));
    wheel = new L.Wheel($('wheel'), cfg.wheel);
    wheel.onIndexChange = (i, spinning) => {
      if (spinning) L.fx.sound.tick(effectiveSoundSet());
    };
    updateSoundBtn();
    bindEvents();

    // own start image / sounds chosen earlier in Settings (kept in IndexedDB)
    const [startFile, spinFile, winFile] = await Promise.all(
      ['startImage', 'spinSound', 'winSound'].map((k) => L.store.getFile(k)));
    if (startFile) setCustomStart(startFile);
    [['spin', spinFile], ['win', winFile]].forEach(([slot, f]) => {
      if (!f) return;
      customSound[slot] = f;
      L.fx.sound.setCustom(slot, f).catch(() => { customSound[slot] = null; });
    });
    buildSoundOptions();

    try {
      data = await loadData();
    } catch (e) {
      console.error(e);
      loadFailure = e;
      document.body.classList.add('load-failed');
      showLoadFailure();
      openSettings();
      return;
    }
    if (data.warnings.length) console.warn('Data warnings:', data.warnings);
    restoreOrCreateState();
    prepareWheel();
    render(true);
    if (state.showSummary) openSummary();
  }

  init();
})();
