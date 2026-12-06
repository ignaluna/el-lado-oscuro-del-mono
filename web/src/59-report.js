// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// REPORTS  («ALGO SE ROMPIÓ», only for the people who came in through the mail's link: Friends.admitted())
//   One tap opens a small plate; the visitor may write a line and leave a way to tell them it was fixed, or say nothing.
//   Where they were, what was playing and their device go along by themselves. Errors the page catches go the same way
//   without anyone doing anything (each one once, at most five a visit). Everything lands in the "Reportes" sheet,
//   through the same address as the sign-ups (LEAD_ENDPOINT, tools/leads/Code.gs). A report that cannot be sent waits
//   on this device and goes with the next visit.
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const Report = {
  VISIT_KEY: 'eldom.visit',
  QUEUE_KEY: 'eldom.reports',
  MAX_ERRORS: 5,
  isOpen: false,
  sentErrors: 0,
  seen: new Set(),
  recent: [],
  bornAt: Date.now(),
  on() { return Friends.admitted(); },
  /** An anonymous id for this device: the reports of one visitor read together in the sheet. */
  visit() {
    let v = store.local.get(this.VISIT_KEY);
    if (!v) { v = Math.random().toString(36).slice(2, 10); store.local.set(this.VISIT_KEY, v); }
    return v;
  },
  /** Where the visitor is and what the page is doing, in a few readable lines (never anything they typed elsewhere). */
  context() {
    const tr = world.floor ? tracks.find((t) => t.floor === world.floor) : null;
    const room = Room.id && Room.here && Room.here() ? Room.id : null;
    const where = [world.phase, tr ? `piso ${tr.floor} (${tr.title})` : '', room ? `sala ${room}` : '', App.overlay ? `abierto: ${App.overlay}` : '',
      Friends.view ? `amigxs: ${Friends.view}` : ''].filter(Boolean).join(' · ');
    const coarse = matchMedia('(pointer: coarse)').matches;
    const device = `${navigator.userAgent} · ${innerWidth}×${innerHeight} @${Math.round(devicePixelRatio * 100) / 100}${coarse ? ' táctil' : ''}`;
    const perf = R && R.perf ? R.perf() : null;
    const scene = R ? `${R.kind}${perf && perf.tier ? ' ' + perf.tier : ''}` : 'sin escena';
    const port = PlayerPortal.current;
    const playing = port ? `${port.provider} ${port.o.videoId || port.o.trackUri || ''} ${Math.round(Number(port.diag.currentTime) || 0)}s ${port.playing ? 'sonando' : 'quieto'}${port.mini ? ' (minimizado)' : ''}` : '';
    const context = JSON.stringify({ uptime: Math.round((Date.now() - this.bornAt) / 1000), platform: world.platform, visited: world.visited ? world.visited.size || world.visited.length || 0 : 0,
      book: Book.state ? Book.state.found || 0 : 0, reduced: !!world.reduced, lang: navigator.language, tz: (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone, errors: this.recent });
    return { where, device, scene, playing, address: location.href, context };
  },
  async send(type, message, contact) {
    const report = { kind: 'report', type, message: String(message || ''), contact: String(contact || ''), ...this.context(), visit: this.visit(), website: '' };
    if (await this.post(report)) return true;
    const queue = store.local.json(this.QUEUE_KEY, []);
    queue.push(report);
    store.local.setJson(this.QUEUE_KEY, queue.slice(-10));
    return false;
  },
  /** One report to the sheet (as the sign-ups go: JSON as text/plain, no preflight); true when the sheet took it. */
  async post(report) {
    if (!LEAD_ENDPOINT) return false;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch(LEAD_ENDPOINT, { method: 'POST', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify(report), redirect: 'follow', signal: ctl.signal });
      const j = res.ok ? await res.json() : null;
      return !!(j && j.ok);
    } catch { return false; } finally { clearTimeout(timer); }
  },
  /** Reports that waited on this device go now (at boot, quietly). */
  async flush() {
    const queue = store.local.json(this.QUEUE_KEY, []);
    if (!queue.length || !LEAD_ENDPOINT) return;
    store.local.remove(this.QUEUE_KEY);
    const left = [];
    for (const r of queue) if (!(await this.post(r))) left.push(r);
    if (left.length) store.local.setJson(this.QUEUE_KEY, [...left, ...store.local.json(this.QUEUE_KEY, [])].slice(-10));
  },
  /** An error the page did not handle: sent by itself, once per message, a few per visit. */
  caught(message, at) {
    if (!message || /^Script error\.?$/.test(message) || !this.on()) return; // (a cross-origin frame's error carries nothing useful)
    const key = String(message).slice(0, 200);
    this.recent = [...this.recent, key].slice(-3);
    if (this.seen.has(key) || this.sentErrors >= this.MAX_ERRORS) return;
    this.seen.add(key);
    this.sentErrors++;
    this.send('error', at ? `${message} @ ${at}` : message, '');
  },
  install() {
    window.addEventListener('error', (e) => {
      const stack = e.error && e.error.stack ? String(e.error.stack).split('\n').slice(1, 4).join(' | ') : '';
      this.caught(e.message, [e.filename ? `${e.filename.split('/').pop()}:${e.lineno}:${e.colno}` : '', stack].filter(Boolean).join(' '));
    });
    window.addEventListener('unhandledrejection', (e) => {
      const r = e.reason;
      this.caught(r && r.message ? `${r.name || 'Error'}: ${r.message}` : String(r), r && r.stack ? String(r.stack).split('\n').slice(1, 4).join(' | ') : '');
    });
  },

  // ---- the plate ----
  open() {
    if (this.isOpen || !this.on()) return;
    this.isOpen = true;
    this.restore = document.activeElement;
    $('#report-status').textContent = '';
    $('#report-send').disabled = false;
    $('#report').hidden = false;
    $('#report-msg').focus({ preventScroll: true });
    this.sync();
  },
  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    $('#report').hidden = true;
    if (this.restore && this.restore.focus && document.contains(this.restore)) this.restore.focus({ preventScroll: true });
    this.sync();
  },
  async submit() {
    const btn = $('#report-send');
    if (btn.disabled) return;
    btn.disabled = true;
    $('#report-status').textContent = COPY.reportSending;
    const ok = await this.send('manual', $('#report-msg').value.trim(), $('#report-contact').value.trim());
    $('#report-status').textContent = ok ? COPY.reportThanks : COPY.reportQueued;
    live($('#report-status').textContent);
    $('#report-msg').value = '';
    setTimeout(() => { btn.disabled = false; if (this.isOpen) this.close(); }, ok ? 2200 : 4200);
  },
  /** The corner button: for admitted devices, out of the way of the dedication's list and of the plate itself. */
  sync() { $('#report-open').hidden = !this.on() || this.isOpen || Friends.view === 'listening'; },
  debug() { return { on: this.on(), open: this.isOpen, button: !$('#report-open').hidden, sentErrors: this.sentErrors, queued: store.local.json(this.QUEUE_KEY, []).length }; },
};
Report.install();
