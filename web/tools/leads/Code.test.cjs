// Runs the Apps Script of the sign-up sheet (Code.gs) in Node against an in-memory spreadsheet (sheet-sim.cjs):
//   node --test web/tools/leads/Code.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadScript } = require('./sheet-sim.cjs');

/** The script, checking that every answer is JSON. */
function load(opts) {
  const s = loadScript(opts);
  const post = (data) => {
    const out = s.postRaw(typeof data === 'string' ? data : JSON.stringify(data));
    assert.equal(out.mime, 'application/json');
    return JSON.parse(out.body);
  };
  return { ...s, post };
}

const LEAD = {
  name: 'Prueba', whatsapp: '+598 99 123 456', email: 'Prueba@Example.com', instagram: '@usuario.prueba', consent: true,
  consentText: 'Acepto recibir novedades', consentVersion: 'v1-2026-09', source: 'prelaunch:monosdelambiente.netlify.app',
  locale: 'es-UY', timeZone: 'America/Montevideo', createdAt: '2026-10-23T15:00:00.000Z', website: '',
};

test('health check answers who it is', () => {
  const { ctx } = load();
  assert.deepEqual(JSON.parse(ctx.doGet().body), { ok: true, service: 'eldom-leads' });
});

test('the first sign-up creates the sheet with its headers and one row, as typed', () => {
  const { post, book, rows, ctx } = load();
  const res = post(LEAD);
  assert.deepEqual(res, { ok: true, id: 'id-1' });
  const sheet = book.getSheetByName('Inscriptos');
  assert.deepEqual(sheet.cells[0], [...ctx.HEADERS]); // the script runs in its own realm
  assert.equal(sheet.frozen, 1);
  assert.deepEqual(rows(), [['2026-10-23 12:00:00', 'Prueba', '+59899123456', 'prueba@example.com', 'usuario.prueba', 'Sí',
    'v1-2026-09', 'Acepto recibir novedades', 'prelaunch:monosdelambiente.netlify.app', 'es-UY', 'America/Montevideo', 'id-1']]);
});

test('the WhatsApp keeps its "+" and a formula-like value stays text', () => {
  const { ctx } = load();
  const row = ctx.toRow({ ...ctx.parseLead(JSON.stringify({ ...LEAD, name: '=HYPERLINK("http://x","y")' })) }, 'when', 'id');
  assert.equal(row[1], `'=HYPERLINK("http://x","y")`);
  assert.equal(row[2], "'+59899123456");
});

test('the same person twice is one row: by email, by WhatsApp or by Instagram (any case)', () => {
  const { post, rows } = load();
  post(LEAD);
  assert.deepEqual(post({ ...LEAD, whatsapp: '', instagram: '', email: 'PRUEBA@example.com' }), { ok: true, duplicate: true });
  assert.deepEqual(post({ ...LEAD, email: '', instagram: '', whatsapp: '+59899123456' }), { ok: true, duplicate: true });
  assert.deepEqual(post({ ...LEAD, email: '', whatsapp: '', instagram: 'USUARIO.PRUEBA' }), { ok: true, duplicate: true });
  assert.equal(rows().length, 1);
  assert.deepEqual(post({ ...LEAD, whatsapp: '', instagram: '', email: 'otra@example.com' }), { ok: true, id: 'id-2' });
  assert.equal(rows().length, 2);
});

test('a bot that fills the hidden field is told yes and nothing is stored', () => {
  const { post, rows } = load();
  assert.equal(post({ ...LEAD, website: 'http://spam.example' }).ok, true);
  assert.equal(rows().length, 0);
});

test('anything invalid is refused and nothing is stored', () => {
  const { post, rows } = load();
  for (const bad of [
    { ...LEAD, whatsapp: '', email: '', instagram: '' },
    { ...LEAD, email: 'no-es-un-mail' },
    { ...LEAD, whatsapp: '099 123' },
    { ...LEAD, instagram: 'mal..usuario' },
    { ...LEAD, consent: false },
    { ...LEAD, consent: 'true' },
    '[1,2]',
    'no es json',
    '',
  ]) assert.deepEqual(post(bad), { ok: false, error: 'invalid' }, JSON.stringify(bad).slice(0, 60));
  assert.equal(rows().length, 0);
});

test('long or odd text is trimmed to size', () => {
  const { ctx } = load();
  const lead = ctx.parseLead(JSON.stringify({ ...LEAD, name: ' A\u0007B ' + 'x'.repeat(200), source: 's'.repeat(500) }));
  assert.equal(lead.name.length, 80);
  assert.ok(lead.name.startsWith('A B'));
  assert.equal(lead.source.length, 120);
});

test('when another sign-up holds the sheet too long, the answer is "busy" (the site retries)', () => {
  const { post, rows } = load({ lockFree: false });
  assert.deepEqual(post(LEAD), { ok: false, error: 'busy' });
  assert.equal(rows().length, 0);
});

// ── reports from the early entrance (/amigxs): «ALGO SE ROMPIÓ» and the errors the page catches by itself ──

const REPORT = {
  kind: 'report', type: 'manual', message: 'Toqué el pato y no pasó nada', contact: '@alguien',
  where: 'floor · piso 5 (Pato)', device: 'Mozilla/5.0 (Linux; Android 14) · 390×844 @2 táctil', scene: '3d lite',
  playing: 'youtube oFGp6q5RD-k 912s sonando', address: 'https://monosdelambiente.uy/', context: '{"uptime":42}', visit: 'abc123', website: '',
};
const reports = (book) => { const s = book.getSheetByName('Reportes'); return s ? s.cells.slice(1).map((r) => [...r]) : []; };

test('a report goes to its own sheet, with its headers, and never to the sign-ups', () => {
  const { post, book, rows, ctx } = load();
  assert.deepEqual(post(REPORT), { ok: true, id: 'id-1' });
  const sheet = book.getSheetByName('Reportes');
  assert.deepEqual(sheet.cells[0], [...ctx.REPORT_HEADERS]);
  assert.equal(sheet.frozen, 1);
  assert.deepEqual(reports(book), [['2026-10-23 12:00:00', 'Persona', 'Toqué el pato y no pasó nada', '@alguien', 'floor · piso 5 (Pato)',
    'Mozilla/5.0 (Linux; Android 14) · 390×844 @2 táctil', '3d lite', 'youtube oFGp6q5RD-k 912s sonando', 'https://monosdelambiente.uy/',
    '{"uptime":42}', 'abc123', 'id-1']]);
  assert.equal(rows().length, 0);
});

test('a report needs no contact and no message; an automatic one is marked as such', () => {
  const { post, book } = load();
  assert.equal(post({ ...REPORT, message: '', contact: '' }).ok, true);
  assert.equal(post({ ...REPORT, type: 'error', message: 'TypeError: x is undefined @ index.html:12:3', contact: '' }).ok, true);
  const r = reports(book);
  assert.equal(r.length, 2);
  assert.deepEqual([r[0][1], r[0][2], r[0][3]], ['Persona', '', '']);
  assert.deepEqual([r[1][1], r[1][2]], ['Automático', 'TypeError: x is undefined @ index.html:12:3']);
});

test('a sign-up still works next to reports (same address)', () => {
  const { post, book, rows } = load();
  post(REPORT);
  assert.deepEqual(post(LEAD), { ok: true, id: 'id-2' });
  assert.equal(rows().length, 1);
  assert.equal(reports(book).length, 1);
});

test('an invalid report is refused; a bot report is told yes and stored nowhere', () => {
  const { post, book, rows } = load();
  for (const bad of [{ ...REPORT, type: 'otro' }, { ...REPORT, type: undefined }, { ...REPORT, type: 'error', message: '' }]) {
    assert.deepEqual(post(bad), { ok: false, error: 'invalid' }, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(post({ ...REPORT, website: 'http://spam.example' }).ok, true);
  assert.equal(reports(book).length, 0);
  assert.equal(rows().length, 0);
});

test('report text is trimmed to size, and a formula-like message stays text', () => {
  const { post, book } = load();
  post({ ...REPORT, message: '=IMPORTXML("http://x")' + 'x'.repeat(3000), context: 'c'.repeat(9000) });
  const r = reports(book)[0];
  assert.ok(r[2].startsWith('=IMPORTXML')); // stored as typed (the apostrophe that keeps it text is not part of the value)
  assert.equal(r[2].length, 1500);
  assert.equal(r[9].length, 4000);
});
