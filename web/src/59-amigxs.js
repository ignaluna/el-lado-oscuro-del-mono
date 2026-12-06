// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// FRIENDS  (/amigxs: the early entrance for the people who signed up — a dedication, the record in order, the elevator)
//   The link in their mail is the site's address plus "/amigxs": no login. Opening it admits the device, which then sees
//   the building open before RELEASE_AT (FRIENDS in the config). The dedication asks them to report what breaks
//   (WhatsApp, src/59-report.js); "Entrar al Elevador" is the main way in. "Escuchar el disco" opens the official player at the
//   first song: the album video carries the nine in order, and the list beside it follows the one that sounds and jumps
//   to any other. "Entrar al Elevador" stops the record, takes the site's own address and walks into the cabin.
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const Friends = {
  KEY: 'eldom.amigxs',
  /** null while closed; 'dedication' or 'listening' while open. */
  view: null,
  current: null,
  timer: null,
  /** The page was opened from the mail's link. */
  here() { return new RegExp(`/${FRIENDS.path}/?$`).test(location.pathname); },
  admitted() { return store.local.get(this.KEY) === '1'; },
  /** First thing at boot, before anything reads the clock: the link admits this device, and an admitted device finds the
   *  building open (the countdown is over for it). A trailing slash goes, so relative files keep resolving at the root. */
  admit() {
    if (this.here()) {
      store.local.set(this.KEY, '1');
      if (location.pathname.endsWith('/')) this.address(location.pathname.replace(/\/+$/, ''));
    }
    if (this.admitted() && Clock.remaining() > 0) Clock.release = Clock.now() - 1000;
  },
  address(path) { try { history.replaceState(null, '', (path || '/') + location.search + location.hash); } catch { /* sandboxed frame */ } },
  /** The record, in the band's order (floors 1–9). */
  tracks: () => albumTracks(ELODM).sort((a, b) => a.floor - b.floor),
  mmss: (s) => `${Math.floor(s / 60)}:${String(Math.round(s) % 60).padStart(2, '0')}`,

  /** The dedication, in front of the closed doors (the same framing as an invitation). */
  open() {
    applyCabin(0, false);
    setPose(poseFromShot(Shots.doors(aspectNow())));
    world.exposure = 0.5;
    App.overlay = 'amigxs';
    $('#fr-pre').textContent = FRIENDS.pre;
    $('#fr-title').textContent = FRIENDS.title;
    $('#fr-dedication').replaceChildren(...FRIENDS.lines.map((line) => h('p', { text: line })));
    $('#fr-sign').textContent = FRIENDS.signature || '';
    $('#fr-sign').hidden = !FRIENDS.signature;
    $('#fr-list').replaceChildren(...this.tracks().map((t, i) => h('li', null,
      h('button', { type: 'button', 'data-track': t.id, 'aria-current': 'false', style: `--fr-accent:${t.visualAccent}`, onclick: () => { Sound.unlock(); this.play(t); } },
        h('span', { class: 'fr-n', text: String(i + 1).padStart(2, '0') }),
        h('span', { class: 'fr-t', text: t.title }),
        t.durationSeconds ? h('span', { class: 'fr-d', text: this.mmss(t.durationSeconds) }) : null))));
    this.show('dedication');
    $('#amigxs').hidden = false;
    $('#fr-enter').focus({ preventScroll: true });
    live(`${FRIENDS.title}. ${FRIENDS.lines.join(' ')}`);
    syncUI();
  },
  show(view) {
    this.view = view;
    const el = $('#amigxs'), listening = view === 'listening';
    el.classList.toggle('listening', listening);
    Report.sync();
    $('#fr-disc').hidden = !listening;
    if (!listening) { clearInterval(this.timer); this.timer = null; this.current = null; el.style.paddingLeft = el.style.paddingBottom = ''; }
  },
  /** "Escuchar el disco": the first song, playing (the tap is the visitor's own, so the player may start by itself). */
  listen() {
    if (App.overlay !== 'amigxs') return;
    Sound.unlock();
    this.play(this.tracks()[0]);
  },
  /** One official player, from the start of this song; the album video goes on through the rest of the record. */
  play(t) {
    if (App.overlay !== 'amigxs' || !t) return;
    this.show('listening');
    openPortal({ provider: PLATFORMS[0], kind: 'listen', videoId: t.youtubeVideoId, start: t.youtubeStartSeconds || 0, trackUri: t.spotifyTrackUri,
      albumId: t.spotifyAlbumId, title: ALBUMS[t.album].title, autoplay: true, closable: true,
      onClose: () => Friends.back(), onMini: () => Friends.place() }, t.visualAccent);
    this.mark(t);
    clearInterval(this.timer);
    this.timer = setInterval(() => this.follow(), 500);
    this.place();
    live(`Suena «${t.title}».`);
  },
  /** The list follows the song that sounds (YouTube reports the second of the album video). */
  follow() {
    const p = PlayerPortal.current;
    if (this.view !== 'listening' || !p || p.kind !== 'listen') return;
    const sec = Number(p.diag.currentTime);
    if (Number.isFinite(sec)) {
      const at = this.tracks().filter((t) => t.youtubeVideoId === p.o.videoId && (t.youtubeStartSeconds || 0) <= sec + 0.5).pop();
      if (at && at !== this.current) this.mark(at);
    }
    this.place();
  },
  mark(t) {
    this.current = t;
    for (const b of $('#fr-list').querySelectorAll('button')) b.setAttribute('aria-current', String(b.dataset.track === t.id));
  },
  /** The list keeps clear of the player: beside it on wide screens, above it on phones or when it is minimized. */
  place() {
    const el = $('#amigxs'), p = PlayerPortal.current;
    el.style.paddingLeft = el.style.paddingBottom = '';
    if (this.view !== 'listening' || !p || p.destroyed) return;
    const r = p.el.getBoundingClientRect(), W = window.innerWidth, H = window.innerHeight;
    if (!r.width) return;
    if (W >= 640 && !p.mini) el.style.paddingLeft = Math.round(r.right + 24) + 'px';
    else el.style.paddingBottom = `calc(env(safe-area-inset-bottom,0px) + ${Math.round(H - r.top + 14)}px)`;
  },
  /** Back to the dedication (the player's own «CERRAR», or Escape): the record stops. */
  back() {
    if (App.overlay !== 'amigxs' || this.view !== 'listening') return;
    this.show('dedication');
    closePortal();
    $('#fr-enter').focus({ preventScroll: true });
  },
  /** "Entrar al Elevador": the record stops, the address becomes the site's own and the visitor walks into the cabin. */
  enter() {
    if (App.overlay !== 'amigxs') return;
    Sound.unlock();
    this.close();
    this.address(location.pathname.replace(new RegExp(`${FRIENDS.path}/?$`), ''));
    applyOpen();
    enterCabin();
  },
  close() {
    if (App.overlay !== 'amigxs') return;
    this.show(null);
    if (PlayerPortal.current && PlayerPortal.current.kind === 'listen') closePortal();
    $('#amigxs').hidden = true;
    App.overlay = null;
    syncUI();
  },
  debug() {
    return { here: this.here(), admitted: this.admitted(), view: this.view, current: this.current ? this.current.id : null,
      list: [...$('#fr-list').querySelectorAll('button')].map((b) => b.dataset.track) };
  },
};
