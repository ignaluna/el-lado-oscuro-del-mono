// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// REPORTS  («ALGO SE ROMPIÓ», only for the people who came in through the mail's link: Friends.admitted())
//   One tap opens WhatsApp with a message to the band already written (REPORT_WHATSAPP in the config): where the visitor
//   was, what was playing, their device and the last errors the page caught. They add what happened and send it; the
//   chat is also how the band tells them it was fixed. Nothing is sent by the page itself.
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const Report = {
  /** The last errors the page did not handle (they go inside the next message, never by themselves). */
  recent: [],
  bornAt: Date.now(),
  on() { return Friends.admitted() && !!REPORT_WHATSAPP; },
  /** A short device line: system, browser and screen (the full user agent is too long for a chat). */
  device() {
    const ua = navigator.userAgent;
    let os = '?';
    for (const re of [/Android [\d.]+/, /iPhone OS [\d_]+/, /iPad; CPU OS [\d_]+/, /Windows NT [\d.]+/, /Mac OS X [\d_.]+/, /CrOS/, /Linux/]) { // most specific first: Android also says "Linux"
      const m = re.exec(ua);
      if (m) { os = m[0].replace(/_/g, '.').replace('iPhone OS', 'iOS').replace('iPad; CPU OS', 'iPadOS'); break; }
    }
    let browser = '?';
    for (const name of ['EdgA', 'Edg', 'SamsungBrowser', 'OPR', 'CriOS', 'FxiOS', 'Firefox', 'Chrome']) { // most specific first: they all say "Chrome" too
      const m = new RegExp(name + '/(\\d+)').exec(ua);
      if (m) { browser = `${name} ${m[1]}`; break; }
    }
    const safari = /Version\/(\d+).*Safari/.exec(ua);
    if (browser === '?' && safari) browser = `Safari ${safari[1]}`;
    const coarse = matchMedia('(pointer: coarse)').matches;
    return `${os} · ${browser} · ${innerWidth}×${innerHeight}${coarse ? ' táctil' : ''}`;
  },
  /** Where the visitor is and what the page is doing, in a few readable lines. */
  lines() {
    const tr = world.floor ? tracks.find((t) => t.floor === world.floor) : null;
    const room = Room.id && Room.here && Room.here() ? Room.id : null;
    const where = [world.phase, tr ? `piso ${tr.floor} (${tr.title})` : '', room ? `sala ${room}` : '', App.overlay ? `abierto: ${App.overlay}` : '',
      Friends.view ? `amigxs: ${Friends.view}` : ''].filter(Boolean).join(' · ');
    const perf = R && R.perf ? R.perf() : null;
    const port = PlayerPortal.current;
    const playing = port ? `${port.o.title || ''} ${Math.round(Number(port.diag.currentTime) || 0)} s${port.playing ? '' : ' (quieto)'}` : 'nada';
    return [
      `Dónde: ${where}`,
      `Sonando: ${playing}`,
      `Dispositivo: ${this.device()}`,
      `Escena: ${R ? `${R.kind}${perf && perf.tier ? ' ' + perf.tier : ''}` : 'sin escena'} · ${Math.round((Date.now() - this.bornAt) / 1000)} s en la página`,
      ...(this.recent.length ? [`Errores: ${this.recent.join(' | ')}`] : []),
    ];
  },
  message() { return [COPY.reportHello, COPY.reportAsk, '', COPY.reportData, ...this.lines()].join('\n'); },
  url() { return `https://wa.me/${String(REPORT_WHATSAPP).replace(/\D/g, '')}?text=${encodeURIComponent(this.message())}`; },
  /** The link always carries the moment it is used (refreshed as it is touched, and right before it opens). */
  refresh() { if (this.on()) $('#report-open').href = this.url(); },
  caught(message, at) {
    if (!message || /^Script error\.?$/.test(message)) return; // (a cross-origin frame's error carries nothing useful)
    const line = `${message}${at ? ' @ ' + at : ''}`.replace(/\s+/g, ' ').slice(0, 220);
    if (!this.recent.includes(line)) this.recent = [...this.recent, line].slice(-3);
  },
  install() {
    window.addEventListener('error', (e) => this.caught(e.message, e.filename ? `${e.filename.split('/').pop()}:${e.lineno}:${e.colno}` : ''));
    window.addEventListener('unhandledrejection', (e) => { const r = e.reason; this.caught(r && r.message ? `${r.name || 'Error'}: ${r.message}` : String(r), ''); });
  },
  /** The corner link: for admitted devices, out of the way of the dedication's list. */
  sync() { $('#report-open').hidden = !this.on() || Friends.view === 'listening'; },
  debug() { return { on: this.on(), button: !$('#report-open').hidden, errors: this.recent.length, href: this.on() ? this.url() : null }; },
};
Report.install();
