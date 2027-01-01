// misho-live – проследяване на живо от COROS за misho.backyard-ultra.bg
// Само Node.js 20 (без външни пакети). Пуска се от systemd (misho-live.service).
// Следи COROS непрекъснато (на 5 сек по време на бягане, на 30 сек иначе) и приема позиции от телефона
// (Traccar Client → /loc). Пази трасето, смята км, праща имейл при старт, тревога при неподвижност,
// съобщения от следящите и снимки по трасето.
'use strict';
const http = require('http'), https = require('https'), tls = require('tls'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');

const PORT = +process.env.PORT || 3010;
const DATA = process.env.DATA_DIR || '/var/lib/misho-live';
const SITE = process.env.SITE_URL || 'https://misho.backyard-ultra.bg';
const PAGES = 'https://msimeonov87.github.io/byagane';   // страниците (live.html, run.html) – от GitHub, обновяват се сами
const GAS = 'https://script.google.com/macros/s/AKfycbzn1fHSnrCF7VFbg5CyuFUQzRaVncgacwI6NKsFwaGxknoJxrOGtlBRHm1N0zx-yjp7jg/exec'; // само план/пунктове/маршрут
const SMTP_USER = process.env.SMTP_USER || '', SMTP_PASS = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const STEP = 0.25, EPS = 1;

fs.mkdirSync(DATA, { recursive: true });
const F = n => path.join(DATA, n);
const readJ = (n, d) => { try { return JSON.parse(fs.readFileSync(F(n), 'utf8')); } catch (e) { return d; } };
const writeJ = (n, o) => { const t = F(n) + '.tmp'; fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, F(n)); };
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ── настройки (страница /admin) ──
let cfg = Object.assign({ liveUrl: '', emails: [], notify: true, race: '', lastMailed: 0, phoneId: '', alarmMin: 25, msgTo: '' }, readJ('config.json', {}));
if (!cfg.phoneId) { cfg.phoneId = 'misho-' + crypto.randomBytes(5).toString('hex'); writeJ('config.json', cfg); }
const saveCfg = () => writeJ('config.json', cfg);

// ── състояние на проследяването ──
let st = readJ('state.json', null) || fresh();
// ── архив на бяганията (само за Мишо – вижда се в приложението, не от зрителите): последните 30 ──
const RUNS = path.join(DATA, 'runs'); fs.mkdirSync(RUNS, { recursive: true });
// км и време от часовника (таймерът без паузите), ако данните от COROS са за това бягане; иначе GPS и времето минус паузите
function watchOf(end) {
  const D = core.detail, fw = !!(D && (core.trip && core.trip === st.trip || D.startMs && Math.abs(D.startMs / 1000 - st.s0) < 1800));
  const pauses = fw && Array.isArray(D.pauses) ? D.pauses : [];
  const pz = pauses.reduce((s, x) => { const a = +(x.start_time ?? x.startTime ?? 0), b = +(x.end_time ?? x.endTime ?? 0); return s + Math.max(0, Math.min(b, end) - Math.max(a, st.s0)); }, 0);
  return { fw, km: fw && D.km ? +D.km : st.cum / 1000, sec: fw && D.sec ? +D.sec : Math.max(0, end - st.s0 - pz), pauses };
}
function archiveCur() {
  try {
    if (!st || !st.s0 || !st.raw || st.raw.length < 5 || st.cum < 200) return;
    const end = st.ended || st.lt, W = watchOf(end);
    const a = { id: String(st.s0), s0: st.s0, end, km: W.km, gpsKm: st.cum / 1000, sec: W.sec, elapsed: Math.max(0, end - st.s0), pauses: W.pauses, step: STEP, marks: st.marks.map(x => x + st.t0), t0: st.t0, track: st.simp.map(p => [p[0], p[1], p[2]]),
      race: (cfg.cur && cfg.cur.s0 === st.s0 && cfg.cur.race) || '', photos: photos.filter(x => x.t >= st.s0 - 3600 && x.t <= end + 3600),
      msgs: msgs.filter(x => x.t >= st.s0 - 6 * 3600 && x.t <= end + 3600) };
    fs.writeFileSync(path.join(RUNS, a.id + '.json'), JSON.stringify(a));
    const all = fs.readdirSync(RUNS).filter(f => /^\d+\.json$/.test(f)).sort(); all.slice(0, Math.max(0, all.length - 30)).forEach(f => fs.unlinkSync(path.join(RUNS, f)));
    log('архивирано бягане', new Date(st.s0 * 1000).toISOString(), (st.cum / 1000).toFixed(2) + ' км');
  } catch (e) { log('архив грешка', e.message); }
}

// еднократна поправка: 30.12 и 31.12.2026 са архивирани с времето от старта до края (с паузите) – стойностите от часовника
try { const FIX = { '2026-12-30': [13.06, 4974], '2026-12-31': [13.14, 5177] };
  for (const f of fs.readdirSync(RUNS).filter(f => /^\d+\.json$/.test(f))) { const fp = path.join(RUNS, f), a = JSON.parse(fs.readFileSync(fp)), d = new Date((a.s0 + 7200) * 1000).toISOString().slice(0, 10), x = FIX[d];
    if (x && !a.fixed && Math.abs(a.km - x[0]) < 0.3) { a.elapsed = a.elapsed || a.sec; a.km = x[0]; a.sec = x[1]; a.fixed = 1; fs.writeFileSync(fp, JSON.stringify(a)); log('поправено архивно бягане', d); } } } catch (e) { log('поправка грешка', e.message); }
function newRun(extra) { archiveCur(); return fresh(extra); }
function runList() {
  return fs.readdirSync(RUNS).filter(f => /^\d+\.json$/.test(f)).sort().reverse().map(f => { try { const a = JSON.parse(fs.readFileSync(path.join(RUNS, f))); return { id: a.id, s0: a.s0, km: a.km, sec: a.sec, race: a.race, photos: (a.photos || []).length }; } catch (e) { return null; } }).filter(Boolean);
}
function runJson(id) {
  try { const a = JSON.parse(fs.readFileSync(path.join(RUNS, String(id).replace(/\D/g, '') + '.json')));
    return { ok: true, archived: true, now: Math.round(Date.now() / 1000), status: 0, updated: a.end, detail: { km: a.km, sec: a.sec, startMs: a.s0 * 1000, status: 4, pauses: a.pauses || [] }, gpsKm: a.gpsKm, step: a.step, marks: (a.marks || []).map(x => x < 1e9 ? x + (a.t0 || (a.track[0] && a.track[0][2]) || a.s0) : x), track: a.track, last: a.track.length ? { lat: a.track[a.track.length - 1][0], lng: a.track[a.track.length - 1][1], t: a.track[a.track.length - 1][2] } : null, photos: a.photos || [], msgs: [], race: a.race || '', rev: 0 };
  } catch (e) { return { ok: false, msg: 'Няма такова бягане.' }; }
}
function runsHtml(key) {
  const L = runList(), e = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const d = s => new Date(s * 1000).toLocaleString('bg-BG', { timeZone: 'Europe/Sofia', weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content=noindex><title>Моите бягания</title>
<style>body{font:16px system-ui;max-width:640px;margin:16px auto;padding:0 14px;color:#1d1d1b}a.r{display:block;background:#f6f5f1;border-radius:14px;padding:12px 14px;margin:10px 0;text-decoration:none;color:inherit}.m{color:#6b6b66;font-size:14px}b{font-size:18px}</style>
<h1>Моите бягания</h1><p class=m>Последните ${L.length} бягания с проследяване – следата, километрите, снимките и съобщенията. Вижда ги само ти.</p>
${L.map(r => `<a class=r href="/?${r.race ? 'race=' + encodeURIComponent(r.race) + '&' : ''}run=${r.id}&id=${encodeURIComponent(key)}"><b>${r.race ? '🏁 ' + e(r.race) : 'Бягане'}</b> · ${(+r.km).toFixed(2).replace('.', ',')} км · ${hmsS(r.sec)}<div class=m>${d(r.s0)}${r.photos ? ' · 📷 ' + r.photos : ''}</div></a>`).join('') || '<p class=m>Още няма завършени бягания. Бягането се записва тук, когато започне следващото.</p>'}`;
}
function fresh(extra) { return Object.assign({ covW: [], trip: '', s0: 0, start: 0, mf: '', b: 0, rest: '', raw: [], simp: [], cum: 0, prev: null, marks: [], t0: 0, lt: 0, rev: 0, cov: [], covP: [] }, extra || {}); }
if (!st.covP) st.covP = [];
if (!st.covW) st.covW = [];
// чии точки са с предимство, когато ги има и от двете: 'watch' (по подразбиране от 01.01.2027 – часовникът; телефонът е само резерва, ако часовникът не праща) или 'phone'
const watchFirst = () => (cfg.prefer || 'watch') !== 'phone';
let phone = readJ('phone.json', {});   // последното от телефона: t (сек), batt (%), acc, at (ms)
let core = readJ('core.json', {});   // последното от COROS: status, detail, start…
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; writeJ('state.json', st); writeJ('core.json', core); } }, 5000);
// 6 часа след края бягането отива в архива и страницата за зрителите се изчиства (по желание на Мишо, 27.12.2026)
const KEEP_H = 6;
function expireRun() {
  if (!st || !st.s0) return;
  const now = Date.now() / 1000, end = st.ended || st.lt || st.s0;
  if (now - end < KEEP_H * 3600) return;
  archiveCur(); cfg.arcUpTo = Math.max(cfg.arcUpTo || 0, st.s0); if (typeof saveCfg === 'function') saveCfg();
  log('бягането изтече от страницата (6 ч след края)', new Date(st.s0 * 1000).toISOString());
  st = fresh(); if (core && core.trip) core.old = true; dirty = true;
}
setInterval(() => { try { expireRun(); } catch (e) { log('expire', e.message); } }, 60000);

// ── HTTP помощни ──
function get(url, opt) {
  opt = opt || {};
  return new Promise((res, rej) => {
    const r = https.get(url, { headers: Object.assign({ 'User-Agent': 'misho-live' }, opt.headers || {}), timeout: opt.timeout || 15000 }, x => {
      if (x.statusCode >= 300 && x.statusCode < 400 && x.headers.location && !opt.noRedirect) { x.resume(); return get(new URL(x.headers.location, url).toString(), opt).then(res, rej); }
      const b = []; x.on('data', d => b.push(d)); x.on('end', () => res({ code: x.statusCode, headers: x.headers, body: Buffer.concat(b) }));
    });
    r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', rej);
  });
}
const gunzipMaybe = b => { try { return zlib.gunzipSync(b).toString('utf8'); } catch (e) { return b.toString('utf8'); } };


// ── Telegram: аплодисментите от страницата идват при Мишо като известия (и на часовника) ──
// токенът е в /etc/misho-live.env като TG_TOKEN=...; Мишо пише на бота „/start КОД“ (кодът е в администрацията)
const TG = (process.env.TG_TOKEN || '').trim();
if (!cfg.tgCode) { cfg.tgCode = String(100000 + Math.floor(Math.random() * 900000)); saveCfg(); }
async function tg(method, params, timeout) {
  if (!TG) return null;
  const r = await get('https://api.telegram.org/bot' + TG + '/' + method + '?' + new URLSearchParams(params).toString(), { timeout: timeout || 15000 });
  try { return JSON.parse(r.body.toString('utf8')); } catch (e) { return null; }
}
const tgSay = (text) => cfg.tgChat ? tg('sendMessage', { chat_id: cfg.tgChat, text, disable_web_page_preview: 'true' }).catch(() => {}) : null;
let tgOff = 0;
async function tgCmd(m) {
  const t = String(m.text || '').trim(), chat = String(m.chat && m.chat.id || '');
  if (/^\/start\b/.test(t)) {
    const arg = t.split(/\s+/)[1] || '';
    if (/^k[0-9a-f]{32}$/.test(arg) && chat === cfg.tgChat) { cfg.appKey = arg.slice(1); saveCfg(); try { await app('Google Sheets', 'get_values', { spreadsheetId: '1My7A5ugH3J1LOmPdgr-ia2yBOGgw7w6nhR_ZCuBLUR0', range: 'План!A5' }); return tgSay('✅ Ботът е свързан с таблицата. Всяка сутрин в 5:30 – тренировката (а „Как съм“ – с /kaksam, след като отвориш COROS), в 16:00 – силовата/велото. /help – командите.'); } catch (e) { return tgSay('⚠ Ключът е записан, но таблицата не отговаря: ' + e.message); } }
    if (chat === cfg.tgChat && arg !== cfg.tgCode) return tgSay('Ботът вече е свързан с теб ✅ /help – командите.');
    if (arg === cfg.tgCode) { cfg.tgChat = chat; cfg.tgClaps = true; saveCfg(); return tg('sendMessage', { chat_id: chat, text: '✅ Готово! Аплодисментите от страницата на живо ще идват тук.\n/off – спира ги · /on – пуска ги · /status – как върви бягането' }); }
    return tg('sendMessage', { chat_id: chat, text: 'Това е личен бот. Напиши /start и кода от администрацията.' });
  }
  if (chat !== cfg.tgChat) return;
  if (/^\/(днес|today|dnes)\b/i.test(t) || /^\/днес/i.test(t)) return planDayMsg(0);
  if (/^\/(tomorrow|utre)\b/i.test(t) || /^\/утре/i.test(t)) return planDayMsg(1);
  if (/^\/(kaksam|howami)\b/i.test(t) || /^\/как ?съм/i.test(t)) return morning(true).catch(e => tgSay('⚠ ' + e.message));
  if (t === '/help' || t === '/помощ') return tgSay('/dnes – тренировката днес · /utre – утре · /kaksam – „Как съм“ сега · /status – бягането · /off, /on – аплодисментите\n(работи и на кирилица: /днес, /утре, /каксъм)');
  if (t === '/off') { cfg.tgClaps = false; saveCfg(); return tgSay('🔕 Аплодисментите са спрени. /on ги пуска пак.'); }
  if (t === '/on') { cfg.tgClaps = true; saveCfg(); return tgSay('🔔 Аплодисментите идват пак.'); }
  if (t === '/status') { const now = Date.now() / 1000; return tgSay(st.s0 && now - (st.lt || 0) < 3600 ? `Бягане: ${(st.cum / 1000).toFixed(1)} км · ${Math.round((now - st.s0) / 60)} мин · 👏 ${st.claps || 0}` : 'В момента няма бягане.'); }
}
async function planDayMsg(n) { try { tgSay(await dayText(addDays(sofia().date, n), n ? '📅 Утре' : '📅 Днес')); } catch (e) { tgSay(e.message === 'nokey' ? 'Ботът още няма връзка с таблицата – в приложението „Бягане“ → „Таблица“ натисни „🤖 Свържи бота“.' : '⚠ ' + e.message); } }
async function tgLoop() {
  if (!TG) return;
  for (;;) {
    try { const r = await tg('getUpdates', { offset: tgOff, timeout: 25 }, 40000); for (const u of (r && r.result) || []) { tgOff = u.update_id + 1; if (u.message) await tgCmd(u.message).catch(e => log('tg', e.message)); if (u.callback_query && String(u.callback_query.from && u.callback_query.from.id) === String(cfg.tgChat) && /^f:/.test(u.callback_query.data || '')) await onFeel(u.callback_query); } if (!r || !r.ok) await new Promise(z => setTimeout(z, 10000)); }
    catch (e) { await new Promise(z => setTimeout(z, 10000)); }
  }
}
// аплодисментите се събират и се пращат на всеки 30 сек в едно известие, за да не бръмчи часовникът постоянно
let clapQ = []; const clapIp = new Map();
setInterval(() => {
  if (!clapQ.length) return; const q = clapQ; clapQ = [];
  if (!cfg.tgChat || cfg.tgClaps === false) return;
  const names = [...new Set(q.filter(Boolean))].slice(0, 6), rest = q.length - q.filter(Boolean).length;
  tgSay(`👏 ${q.length > 1 ? q.length + ' аплодисмента' : 'Аплодисмент'}${names.length ? ': ' + names.join(', ') + (rest ? ' и още ' + rest : '') : ''} · км ${(st.cum / 1000).toFixed(1)}`);
}, 30000);

// ── Telegram: сутрин „Как съм“ + тренировката, в 16:00 силовата/велото, резюме след бягане ──
// Таблицата и COROS се четат през приложението „Бягане“ (Apps Script) с ключа на приложението – Мишо го праща на бота
// с бутона в приложението (Telegram „/start k…“); пази се само тук, в config.json.
const APPGAS = 'https://script.google.com/macros/s/AKfycbxajGt7Iy4Ws7W6pElK-jzEUYXbKXRTtOIgLdbHj7TeRUAuaDqIFPGRna24x9Z0dbGp5w/exec';
async function app(server, tool, input) {
  if (!cfg.appKey) throw new Error('nokey');
  const r = await fetch(APPGAS, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ t: cfg.appKey, server, tool, input: input || {} }), signal: AbortSignal.timeout(90000) });
  const j = await r.json();
  if (j && j.__error) throw new Error(j.code === 'unauthorized' ? 'ключът на приложението не важи' : (j.message || j.code || 'грешка'));
  return j;
}
const ptxt = p => typeof p === 'string' ? p : (p && p.text) || (p && Array.isArray(p.content) ? p.content.map(c => c.text || '').join('\n') : JSON.stringify(p || ''));
const pvals = p => (p && (p.values || (p.content && p.content.values))) || [];
const sofia = (d) => { const s = (d || new Date()).toLocaleString('sv-SE', { timeZone: 'Europe/Sofia' }); return { date: s.slice(0, 10), hm: s.slice(11, 16) }; };
const dmyS = iso => iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4);
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const planRow = iso => 5 + Math.round((Date.parse(iso + 'T12:00:00Z') - Date.parse('2026-11-23T12:00:00Z')) / 86400000);
async function planDay(iso) {
  const r = planRow(iso); if (r < 5 || r > 221) return null;
  const v = pvals(await app('Google Sheets', 'get_values', { spreadsheetId: '1My7A5ugH3J1LOmPdgr-ia2yBOGgw7w6nhR_ZCuBLUR0', range: `План!A${r}:K${r}` }))[0] || [];
  if (String(v[0] || '').trim() !== dmyS(iso)) return null;
  return { D: String(v[3] || ''), E: String(v[4] || ''), F: String(v[5] || ''), G: String(v[6] || ''), K: String(v[10] || '') };
}
function splitE(E) {   // бягане | силова | вело
  let run = E, gym = '', bike = '';
  const v = run.search(/\n?Вечерта – /); if (v >= 0) { bike = run.slice(v).trim(); run = run.slice(0, v); }
  const s = run.search(/ · (след бягането|по обяд): /); if (s >= 0) { gym = run.slice(s + 3).trim(); run = run.slice(0, s); }
  else if (/^Почивка от бягане · /.test(run)) { gym = run.replace(/^Почивка от бягане · /, '').trim(); run = 'Почивка от бягане'; }
  return { run: run.trim(), gym, bike };
}
async function dayText(iso, label) {
  const p = await planDay(iso); if (!p) return label + ': няма ред в плана.';
  const e = splitE(p.E), rest = /^Почивка/.test(p.D);
  let t = `${label} (${dmyS(iso).slice(0, 5)}) – ${p.D}\n`;
  if (!rest || e.run !== 'Почивка от бягане') t += `🏃 ${e.run}${p.F && p.F !== '—' ? '\nТемпо: ' + p.F : ''}${+String(p.G).replace(',', '.') > 0 ? ' · ' + p.G + ' км' : ''}\n`;
  if (e.gym) t += `💪 ${e.gym}\n`; if (e.bike) t += `🚲 ${e.bike}\n`;
  if (p.K) t += `ℹ️ ${p.K}`;
  return t.trim();
}
const FEEL = [['😀 Свеж', 'свеж'], ['🙂 Нормално', 'нормално'], ['😐 Уморен', 'уморен'], ['🤒 Болен', 'болен']];
async function howAmI() {   // като бутона „Как съм“ в приложението: сън, HRV и пулс от COROS → лист „Възстановяване“
  const { date } = sofia(), d = date.replace(/-/g, '');
  const [h, sl, rh] = await Promise.all([app('COROS', 'querySleepHrv', { startDate: d, endDate: d }).then(ptxt), app('COROS', 'querySleepOverview', { startDate: d, endDate: d }).then(ptxt), app('COROS', 'queryDailyHealthData', { metrics: 'heartRate', days: 30 }).then(ptxt)]);
  const hrv = +(h.match(/HRV Avg:\s*(\d+)/) || [])[1] || null, rg = h.match(/Normal Range:\s*(\d+)\s*-\s*(\d+)/);
  const sm = sl.match(/Main Sleep \(asleep\):\s*(\d+)h\s*(\d+)\s*min/), sc = +(sl.match(/Sleep Score:\s*(\d+)/) || [])[1] || null;
  const rv = rh.split(/\n(?=--- \d{8} ---)/).map(b => { const m = b.match(/--- (\d{4})(\d\d)(\d\d) ---/), v = (b.match(/Test RHR:\s*(\d+)/) || [])[1]; return m && v ? { d: m[1] + '-' + m[2] + '-' + m[3], v: +v } : null; }).filter(Boolean);
  const rT = (rv.find(x => x.d === date) || {}).v || null, avg = rv.length ? Math.round(rv.reduce((a, x) => a + x.v, 0) / rv.length) : null;
  if (!hrv && !sm) return null;
  const sleep = sm ? sm[1] + ':' + String(sm[2]).padStart(2, '0') : '';
  const row = await recRow(date);
  await app('Google Sheets', 'update_values', { spreadsheetId: '1My7A5ugH3J1LOmPdgr-ia2yBOGgw7w6nhR_ZCuBLUR0', range: `Възстановяване!A${row}:H${row}`, values: [[dmyS(date), sleep, sc ?? '', hrv ?? '', rg ? +rg[1] : '', rg ? +rg[2] : '', rT ?? '', avg ?? '']] });
  const lo = rg ? +rg[1] : null, hi = rg ? +rg[2] : null;
  const light = (hrv && lo && hrv < lo) || (rT && avg && rT >= avg + 5) || (sm && +sm[1] < 6) ? ((hrv && lo && hrv < lo) && (rT && avg && rT >= avg + 5) ? '🔴' : '🟡') : '🟢';
  return `${light} Сън ${sleep || '—'}${sc ? ' (оценка ' + sc + ')' : ''} · HRV ${hrv || '—'}${lo ? ' (норма ' + lo + '–' + hi + ')' : ''} · пулс ${rT || '—'}${avg ? ' (30 дни ' + avg + ')' : ''}`;
}
async function recRow(date) {
  const v = pvals(await app('Google Sheets', 'get_values', { spreadsheetId: '1My7A5ugH3J1LOmPdgr-ia2yBOGgw7w6nhR_ZCuBLUR0', range: 'Възстановяване!A4:A400' }));
  let i = v.findIndex(x => String((x || [])[0] || '').trim() === dmyS(date));
  if (i < 0) { i = v.findIndex(x => !String((x || [])[0] || '').trim()); if (i < 0) i = v.length; }
  return i + 4;
}
async function morning(manual) {
  if (!cfg.tgChat) return;
  if (!cfg.appKey) return tgSay('Ботът още няма връзка с таблицата – в приложението „Бягане“ → „Таблица“ натисни „🤖 Свържи бота“.');
  const { date } = sofia();
  if (!manual) { try { await tgSay(await dayText(date, '📅 Днес') + '\n\n(След като отвориш COROS приложението – /kaksam за съня и HRV.)'); } catch (e) { tgSay('⚠ Не мога да прочета плана: ' + e.message); } return; }
  let how = null; try { how = await howAmI(); } catch (e) { how = '⚠ COROS/таблицата: ' + e.message; }
  await tg('sendMessage', { chat_id: cfg.tgChat, text: (how || 'COROS още няма данни за съня – отвори COROS приложението да синхронизира часовника и пак /kaksam.') + '\nКак се чувстваш?', reply_markup: JSON.stringify({ inline_keyboard: [FEEL.slice(0, 2).map(f => ({ text: f[0], callback_data: 'f:' + f[1] })), FEEL.slice(2).map(f => ({ text: f[0], callback_data: 'f:' + f[1] }))] }) }).catch(() => {});
}
async function afternoon() {
  if (!cfg.tgChat || !cfg.appKey) return;
  const p = await planDay(sofia().date); if (!p) return;
  const e = splitE(p.E); if (!e.gym && !e.bike) return;
  tgSay(('Следобед/вечер:\n' + (e.gym ? '💪 ' + e.gym + '\n' : '') + (e.bike ? '🚲 ' + e.bike : '')).trim());
}
async function onFeel(cb) {
  const f = String(cb.data || '').slice(2), { date } = sofia();
  try {
    const row = await recRow(date), cur = pvals(await app('Google Sheets', 'get_values', { spreadsheetId: '1My7A5ugH3J1LOmPdgr-ia2yBOGgw7w6nhR_ZCuBLUR0', range: `Възстановяване!A${row}:K${row}` }))[0] || [];
    const k = String(cur[10] || '').replace(/(^|\s·\s)Усещане: [^·]*/g, '').replace(/^\s·\s|\s·\s$/g, '').trim();
    if (!cur[0]) await app('Google Sheets', 'update_values', { spreadsheetId: '1My7A5ugH3J1LOmPdgr-ia2yBOGgw7w6nhR_ZCuBLUR0', range: `Възстановяване!A${row}`, values: [[dmyS(date)]] });
    await app('Google Sheets', 'update_values', { spreadsheetId: '1My7A5ugH3J1LOmPdgr-ia2yBOGgw7w6nhR_ZCuBLUR0', range: `Възстановяване!K${row}`, values: [[(k ? k + ' · ' : '') + 'Усещане: ' + f]] });
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Записано: ' + f });
    if (cb.message) tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: JSON.stringify({ inline_keyboard: [] }) }).catch(() => {});
    if (f === 'болен' || f === 'уморен') tgSay(f === 'болен' ? '🤒 Почивай. Ако днес има тренировка, пиши на треньора в чата да я преправи.' : '😐 Днес го карай в долния край на темпата. Ако и утре си уморен – кажи в чата.');
  } catch (e) { tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Грешка: ' + e.message }).catch(() => {}); }
}
// резюме след бягането (до Мишо)
function runSummary() {
  const end = st.ended || st.lt || Date.now() / 1000, sec = Math.max(0, end - st.s0), fw = core.trip && core.trip === st.trip && core.detail;
  const kmG = st.cum / 1000, km = fw && core.detail.km ? +core.detail.km : kmG, mov = fw && core.detail.sec ? +core.detail.sec : sec;
  const pc = s => Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0');
  const sp = [], base = st.s0 - st.t0; let prev = base;
  for (let k = 1; 4 * k - 1 < st.marks.length; k++) { const t = st.marks[4 * k - 1]; if (t == null) break; sp.push(pc(t - prev)); prev = t; }
  return `🏁 Бягането приключи: ${km.toFixed(2).replace('.', ',')} км · ${hmsS(mov)}${km > 0.1 ? ' · средно ' + pc(mov / km) + '/км' : ''}` + (sp.length ? `\nПо км: ${sp.join(' · ')}` : '') + `\nКартата и картинката с резултата: ${SITE}/`;
}
// разписание: 5:30 сутрешното, 16:00 силовата/велото (само в прозорците, за да не дойдат късно след рестарт)
setInterval(() => {
  const { date, hm } = sofia();
  if (hm >= '05:30' && hm < '10:00' && cfg.tgMorn !== date) { cfg.tgMorn = date; saveCfg(); morning().catch(e => log('tg утро', e.message)); }
  if (hm >= '16:00' && hm < '19:00' && cfg.tgAft !== date) { cfg.tgAft = date; saveCfg(); afternoon().catch(e => log('tg 16ч', e.message)); }
}, 60000);
let tgUser = '';
async function tgMe() { if (!tgUser && TG) { const r = await tg('getMe', {}).catch(() => null); tgUser = (r && r.result && r.result.username) || ''; } return tgUser; }

// ── COROS ──
function parsePts(txt) {
  return String(txt).split(';').map(x => x.split(',')).filter(x => x.length >= 3 && +x[0] && +x[1])
    .map(x => [Math.round(+x[1] / 10) / 1e6, Math.round(+x[0] / 10) / 1e6, +x[2]]);
}
function dist(a, b) {
  const R = 6371000, r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLng = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function simplify(pts, eps) {
  if (pts.length < 3) return pts.slice();
  const lat0 = pts[0][0] * Math.PI / 180, kx = 111320 * Math.cos(lat0), ky = 110540, P = pts.map(p => [p[1] * kx, p[0] * ky]);
  const keep = new Array(pts.length).fill(false); keep[0] = keep[pts.length - 1] = true; const s = [[0, pts.length - 1]];
  while (s.length) {
    const [i, j] = s.pop(), [ax, ay] = P[i], [bx, by] = P[j], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
    let m = -1, md = 0;
    for (let k = i + 1; k < j; k++) { const d = L < 1 ? Math.hypot(P[k][0] - ax, P[k][1] - ay) : Math.abs(dy * (P[k][0] - ax) - dx * (P[k][1] - ay)) / L; if (d > md) { md = d; m = k; } }
    if (md > eps && m > 0) { keep[m] = true; s.push([i, m], [m, j]); }
  }
  return pts.filter((_, k) => keep[k]);
}
function addDistance(o, pts) {   // натрупва км и часа на всеки STEP км
  for (const p of pts) {
    if (o.prev) {
      const d = dist(o.prev, p), dt = Math.max(1, p[2] - o.prev[2]);
      if (d / dt < 12 && !(dt > 600 && d > 300)) {
        const before = o.cum; o.cum += d; const step = STEP * 1000;
        for (let m = Math.floor(before / step) + 1; m * step <= o.cum; m++) { const f = (m * step - before) / Math.max(1e-6, d); o.marks[m - 1] = Math.round(o.prev[2] + f * (p[2] - o.prev[2])) - o.t0; }
      }
    }
    o.prev = p;
  }
}
// интервали [от, до] (сек), слети при празнина до gap сек
function mergeIv(iv, gap) { iv.sort((x, y) => x[0] - y[0]); const m = []; iv.forEach(c => { const l = m[m.length - 1]; if (l && c[0] <= l[1] + gap) l[1] = Math.max(l[1], c[1]); else m.push([c[0], c[1]]); }); return m; }
const inIv = (iv, t, pad) => iv.some(c => t >= c[0] - pad && t <= c[1] + pad);
/** Смята всичко отначало от точките (при вмъкнати по-стари точки или смяна на източника). */
function rebuild(all) {
  const wf = watchFirst();   // при еднакъв час остава точката от източника с предимство
  all = all.filter(p => !st.s0 || p[2] >= st.s0).sort((a, b) => a[2] - b[2] || (wf ? (a[3] ? 1 : 0) - (b[3] ? 1 : 0) : (b[3] ? 1 : 0) - (a[3] ? 1 : 0))).filter((p, i, a) => !i || p[2] > a[i - 1][2]);
  // телефонът е с предимство: точките от часовника, където има и от телефона, отпадат (иначе следата „зиг-загва“ и км растат)
  if (watchFirst()) { if (st.covW && st.covW.length) all = all.filter(p => !p[3] || !inIv(st.covW, p[2], 90)); }
  else if (st.covP.length) all = all.filter(p => p[3] || !inIv(st.covP, p[2], 90));
  st.raw = all; st.rev++;
  if (!all.length) { st.cum = 0; st.prev = null; st.marks = []; st.simp = []; st.t0 = 0; st.lt = 0; return; }
  st.t0 = all[0][2]; const o = { cum: 0, prev: null, marks: [], t0: st.t0 }; addDistance(o, all);
  st.cum = o.cum; st.prev = o.prev; st.marks = o.marks; st.simp = simplify(all, EPS); st.lt = all[all.length - 1][2];
}
/** Добавя точки (src 'p' = телефон, иначе часовник). По-стари липсващи се вмъкват и всичко се смята отначало. */
function addPts(pts, src) {
  const isP = src === 'p';
  pts = pts.map(p => isP ? [p[0], p[1], p[2], 1] : [p[0], p[1], p[2]]);
  pts = pts.filter(p => !st.s0 || p[2] >= st.s0).sort((a, b) => a[2] - b[2]).filter((p, i, a) => !i || p[2] > a[i - 1][2]);
  if (!isP && st.covP.length && !watchFirst()) pts = pts.filter(p => !inIv(st.covP, p[2], 90));
  if (isP && watchFirst() && st.covW && st.covW.length) pts = pts.filter(p => !inIv(st.covW, p[2], 90));   // там, където вече има точки от часовника, телефонът не се ползва
  if (!pts.length) return false;
  let again = false;
  if (!isP && watchFirst()) {   // точките от часовника идват на партиди – изместват вече записаните от телефона за същото време
    const iv = []; let a = null; pts.forEach(p => { if (a && p[2] - a[1] <= 120) a[1] = p[2]; else { a = [p[2], p[2]]; iv.push(a); } });
    st.covW = mergeIv((st.covW || []).concat(iv), 120);
    if (st.raw.some(q => q[3] && inIv(iv, q[2], 90))) again = true;
  }
  if (isP) {
    const iv = []; let a = null; pts.forEach(p => { if (a && p[2] - a[1] <= 120) a[1] = p[2]; else { a = [p[2], p[2]]; iv.push(a); } });
    st.covP = mergeIv(st.covP.concat(iv), 120);
    if (!watchFirst() && st.raw.some(q => !q[3] && inIv(iv, q[2], 90))) again = true;   // (режим „телефон“) вече има точки от часовника за това време – махат се
  }
  const covered = t => st.cov.some(c => t >= c[0] && t <= c[1]);
  const old = pts.filter(p => p[2] <= st.lt && !covered(p[2])), nw = pts.filter(p => p[2] > st.lt);
  if (old.length || again) rebuild(st.raw.concat(pts));
  else if (nw.length) {
    if (!st.t0) st.t0 = nw[0][2];
    const o = { cum: st.cum, prev: st.prev, marks: st.marks, t0: st.t0 }; addDistance(o, nw);
    st.cum = o.cum; st.prev = o.prev; st.marks = o.marks;
    const anchor = st.simp.length ? st.simp[st.simp.length - 1] : null;
    st.simp = st.simp.concat(simplify(anchor ? [anchor].concat(nw) : nw, EPS).slice(anchor ? 1 : 0));
    st.raw = st.raw.concat(nw); st.lt = nw[nw.length - 1][2];
  }
  const iv = st.cov.slice(); let a = null;
  pts.forEach(p => { if (a && p[2] - a[1] <= 60) a[1] = p[2]; else { a = [p[2], p[2]]; iv.push(a); } });
  st.cov = mergeIv(iv, 60); dirty = true; return true;
}

// ── телефон (Traccar Client / OsmAnd протокол) ──
// Сесия = поредица точки без прекъсване над 3 ч. Ако часовникът тръгне по време на сесията, двете се сливат.
function phoneIn(list) {
  const now = Date.now() / 1000;
  list = list.filter(x => isFinite(x.lat) && isFinite(x.lon) && Math.abs(x.lat) <= 90 && Math.abs(x.lon) <= 180 && (x.lat || x.lon) && x.t > now - 3 * 86400 && x.t < now + 600 && !(x.acc > 60))
    .sort((a, b) => a.t - b.t);
  if (!list.length) return 0;
  const lastX = list[list.length - 1];
  const ph0 = phone.h || [];
  phone = { t: lastX.t, batt: lastX.batt != null ? lastX.batt : phone.batt, watch: lastX.watch != null && lastX.watch >= 0 ? lastX.watch : phone.watch, acc: lastX.acc, at: Date.now(), h: ph0 };
  { const L = ph0[ph0.length - 1]; if (phone.batt != null && (!L || L[1] !== phone.batt || L[2] !== (phone.watch ?? null))) { ph0.push([lastX.t, phone.batt, phone.watch ?? null]); while (ph0.length && ph0[0][0] < lastX.t - 12 * 3600) ph0.shift(); } }
  writeJ('phone.json', phone);
  const coroLive = core.trip && core.trip === st.trip && core.status === 1;
  const stx = list.find(x => x.start); if (stx && !coroLive && !(/^phone-/.test(st.trip) && Math.abs(st.s0 - stx.t) < 300 && !st.ended)) { list = list.filter(x => x.t >= stx.t); st = newRun({ trip: 'phone-' + Math.round(stx.t), s0: Math.round(stx.t) }); log('старт от приложението', new Date(st.s0 * 1000).toISOString()); }
  if (st.ended && list[list.length - 1].t > st.ended + 60) { st.ended = 0; dirty = true; }
  if (!st.s0 || (!coroLive && list[0].t - (st.lt || st.s0) > 3 * 3600)) { st = newRun({ trip: 'phone-' + Math.round(list[0].t), s0: Math.round(list[0].t) }); log('ново бягане (телефон)', new Date(st.s0 * 1000).toISOString()); }
  addPts(list.map(x => [Math.round(x.lat * 1e6) / 1e6, Math.round(x.lon * 1e6) / 1e6, Math.round(x.t)]), 'p');
  // имейл при старт: щом се е придвижил поне 300 м и стартът е до 2 ч назад
  if (st.cum > 300 && cfg.lastMailed !== st.s0 && now - st.s0 < 7200) notifyStart(st.s0);
  else if (st.s0 && (!cfg.cur || cfg.cur.s0 !== st.s0) && cfg.lastMailed !== st.s0) { cfg.cur = { s0: st.s0, race: cfg.race || datedRace(new Date(st.s0 * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Sofia' })) }; saveCfg(); }
  return list.length;
}
function parseLoc(q, raw) {   // заявка от Traccar Client: параметри в адреса/формата (стар протокол) или JSON (нов)
  const num = v => v == null || v === '' ? NaN : +v;
  const ts = v => { if (v == null || v === '') return Date.now() / 1000; if (/^\d+(\.\d+)?$/.test(String(v))) { const n = +v; return n > 1e12 ? n / 1000 : n; } const d = Date.parse(v); return isNaN(d) ? Date.now() / 1000 : d / 1000; };
  const out = [];
  let j = null; if (raw && /^\s*[\[{]/.test(raw)) { try { j = JSON.parse(raw); } catch (e) {} }
  if (j) {
    const arr = Array.isArray(j) ? j : (Array.isArray(j.locations) ? j.locations.map(l => Object.assign({ device_id: j.device_id }, l)) : [j]);
    for (const o of arr) {
      const L = o.location || o, c = L.coords || L;
      const b = L.battery || o.battery || {};
      out.push({ id: String(o.device_id || L.device_id || (L.extras && L.extras.device_id) || q.get('id') || q.get('deviceid') || ''), lat: num(c.latitude != null ? c.latitude : c.lat), lon: num(c.longitude != null ? c.longitude : c.lon),
        watch: o.watch != null ? +o.watch : null, start: !!(o.start || L.start), t: ts(L.timestamp || o.timestamp), acc: num(c.accuracy), batt: b.level != null ? Math.round(b.level <= 1 ? b.level * 100 : b.level) : null });
    }
  } else {
    const f = raw ? new URLSearchParams(raw) : new URLSearchParams();
    const g = k => q.get(k) != null ? q.get(k) : f.get(k);
    const ll = String(g('location') || '').split(',');
    const bt = g('batt') != null ? num(g('batt')) : num(g('battery'));
    out.push({ id: String(g('id') || g('deviceid') || ''), lat: num(g('lat') != null ? g('lat') : ll[0]), lon: num(g('lon') != null ? g('lon') : ll[1]), t: ts(g('timestamp')), acc: num(g('accuracy')), batt: isFinite(bt) ? Math.round(bt <= 1 ? bt * 100 : bt) : null });
  }
  return out;
}

async function query(live) {
  const u = String(live).match(/[?&]id=([^&]+)/), k = String(live).match(/[?&]key=([^&]+)/);
  if (!u || !k) throw new Error('bad link');
  const r = await get('https://fastfloweu.coros.com/sport/live/query?id=' + u[1] + '&key=' + k[1]);
  return (JSON.parse(r.body.toString('utf8')).data || {}).sportLiveTrip || {};
}

let wasActive = false, lastPoll = 0, lastDetailSave = 0;
async function poll() {
  lastPoll = Date.now();
  if (!cfg.liveUrl) return;
  let t; try { t = await query(cfg.liveUrl); } catch (e) { t = null; }
  if (!t || !t.tripId) { if (core.status) { core.status = 0; core.expired = true; dirty = true; } wasActive = false; return; }
  const c = { status: t.status, start: t.startTimestamp, end: t.endTimestamp, updated: t.updateTimestamp };
  if (t.sportDetailFileUrl) {
    try {
      const r = await get(t.sportDetailFileUrl);
      if (r.code === 200) { const d = JSON.parse(r.body.toString('utf8')), x = d.datas || {}; if (!lastDetailSave || Date.now() - lastDetailSave > 600000) { lastDetailSave = Date.now(); writeJ('coros-detail.json', d); }   // за проверка какво още праща COROS (напр. батерия)
        c.detail = { km: x['6'] != null ? +x['6'] / 100000 : null, sec: x['2'] != null ? Math.round(+x['2'] / 1000) : null, startMs: +d.start_time || null, status: d.sport_status || null, pauses: Array.isArray(d.sport_pause_list) ? d.sport_pause_list : undefined }; }
    } catch (e) {}
  }
  if (!c.detail && core.detail && core.trip === t.tripId) c.detail = core.detail;
  // таймерът на часовника (sec) спира при пауза: пазим кога се е променил за последно, за да спира и часовникът на страницата
  if (c.detail && c.detail.sec != null) c.secAt = core.trip === t.tripId && core.detail && core.detail.sec === c.detail.sec && core.secAt ? core.secAt : Date.now();
  c.trip = t.tripId;
  // часът на старта: от подробностите на COROS, а ако още ги няма – от самия live track (идва веднага при старта), за да тръгне известието без чакане
  const tsS = (v) => { v = +v || 0; return v > 1e12 ? Math.floor(v / 1000) : v > 1e9 ? Math.floor(v) : 0; };
  const s0 = c.detail && c.detail.startMs ? Math.floor(c.detail.startMs / 1000) : (st.trip === t.tripId && st.s0 ? st.s0 : 0);
  const phoneSess = st.covP.length && st.lt && Date.now() / 1000 - st.lt < 3 * 3600;
  if (s0 && cfg.arcUpTo && s0 <= cfg.arcUpTo) { c.old = true; core = c; dirty = true; wasActive = false; return; }   // вече архивирано бягане – не се връща на страницата
  if (s0 && phoneSess && st.trip !== t.tripId && s0 < st.s0 - 3600) { c.old = true; core = c; dirty = true; wasActive = false; return; }   // старо бягане в COROS, а сега се следи от телефона
  if (s0) {
    if (st.trip !== t.tripId || st.s0 !== s0) {
      if (phoneSess && st.trip !== t.tripId && Math.abs(s0 - st.lt) < 3 * 3600) {   // часовникът тръгна по време на сесията от телефона – сливат се; стартът е от часовника
        const old = st.s0; st.trip = t.tripId; st.b = 0; st.rest = ''; st.start = t.startTimestamp || 0; st.s0 = s0; rebuild(st.raw);
        if (cfg.lastMailed === old) { cfg.lastMailed = s0; if (cfg.cur && cfg.cur.s0 === old) cfg.cur.s0 = s0; saveCfg(); }
        log('часовникът се присъедини към бягането от телефона', new Date(s0 * 1000).toISOString());
      } else if (st.trip === t.tripId && st.s0 !== s0) { const old = st.s0; st.s0 = s0; rebuild(st.raw); if (cfg.lastMailed === old) { cfg.lastMailed = s0; if (cfg.cur && cfg.cur.s0 === old) cfg.cur.s0 = s0; saveCfg(); } }   // уточнен час на старта – без второ известие
      else { st = newRun({ trip: t.tripId, s0, start: t.startTimestamp || 0 }); log('ново бягане', new Date(s0 * 1000).toISOString()); }
    }
    // слетият файл – само новите байтове
    const mf = String(t.mergeFileUrl || '');
    if (mf) {
      try {
        const r = await get(mf, { headers: { Range: 'bytes=' + st.b + '-' } });
        if (r.code === 416 && st.b > 0) { st.b = 0; st.rest = ''; }
        else if (r.code === 206 || r.code === 200) {
          const bytes = r.code === 200 ? r.body.slice(st.b) : r.body;
          if (bytes.length) { const txt = st.rest + bytes.toString('utf8'), cut = txt.lastIndexOf(';');
            st.rest = cut >= 0 ? txt.slice(cut + 1) : txt; st.b += bytes.length; addPts(parsePts(cut >= 0 ? txt.slice(0, cut) : ''), 'c'); dirty = true; }
        }
      } catch (e) {}
    }
    // последните (още неслети) файлове
    for (const f of (t.locationFileList || [])) { const u = f.fileUrl || f.url; if (!u) continue; try { const r = await get(u); if (r.code === 200) addPts(parsePts(gunzipMaybe(r.body)), 'c'); } catch (e) {} }
  }
  core = c; dirty = true;
  const active = t.status === 1 && !(c.detail && String(c.detail.status) === '4');
  // известие при старт: не само при прехода (часът на старта понякога идва чак при следващото четене) – lastMailed пази от повторение
  if (active && s0 && cfg.lastMailed !== s0 && Date.now() / 1000 - s0 < 3600) { log('известие за старт (COROS)', new Date(s0 * 1000).toISOString()); notifyStart(s0); }
  else if (s0 && (!cfg.cur || cfg.cur.s0 !== s0) && cfg.lastMailed !== s0) { cfg.cur = { s0, race: cfg.race || datedRace(new Date(s0 * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Sofia' })) }; saveCfg(); }
  wasActive = active;
}
(function loop() { poll().catch(e => log('poll', e.message)).finally(() => setTimeout(loop, wasActive ? 5000 : 30000)); })();

// ── имейл (Gmail SMTP, smtp.gmail.com:465) ──
function smtpSend(to, subject, html, text) {
  return new Promise((res, rej) => {
    if (!SMTP_USER || !SMTP_PASS) return rej(new Error('няма SMTP_USER/SMTP_PASS'));
    const s = tls.connect(465, 'smtp.gmail.com', { servername: 'smtp.gmail.com' });
    const b = crypto.randomBytes(8).toString('hex'), enc = x => '=?UTF-8?B?' + Buffer.from(x).toString('base64') + '?=';
    const msg = [`From: ${enc('Мишо на живо')} <${SMTP_USER}>`, `To: ${SMTP_USER}`, `Subject: ${enc(subject)}`, 'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${b}"`, '', `--${b}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
      Buffer.from(text).toString('base64'), `--${b}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
      Buffer.from(html).toString('base64'), `--${b}--`, ''].join('\r\n');
    const steps = ['EHLO misho-live', 'AUTH LOGIN', Buffer.from(SMTP_USER).toString('base64'), Buffer.from(SMTP_PASS).toString('base64'), `MAIL FROM:<${SMTP_USER}>`]
      .concat(to.map(x => `RCPT TO:<${x}>`), ['DATA', msg.replace(/\r\n\./g, '\r\n..') + '\r\n.', 'QUIT']);
    let i = -1, buf = '';
    s.setTimeout(30000, () => { s.destroy(); rej(new Error('SMTP timeout')); });
    s.on('data', d => {
      buf += d.toString(); const lines = buf.split('\r\n'); if (!/^\d{3} /m.test(lines[lines.length - 2] || '')) return; const last = lines[lines.length - 2]; buf = '';
      const code = +last.slice(0, 3); if (code >= 400) { s.end(); return rej(new Error('SMTP: ' + last)); }
      i++; if (i < steps.length) s.write(steps[i] + '\r\n'); else { s.end(); res(); }
    });
    s.on('error', rej);
  });
}
// кое състезание е „живо“: ръчно избраното в /admin → това, по време на което е започнало текущото бягане →
// състезание с днешна дата (зададените тук, после „Сезон“ и „Тест на живо“ от таблицата)
let sheetList = readJ('list.json', { at: 0, races: [] });
async function refreshList() {
  try { const r = await get(GAS + '?live=1&cfg=1&list=1', { timeout: 20000 }); const j = JSON.parse(r.body.toString('utf8')); if (j.ok) { sheetList = { at: Date.now(), races: j.races || [] }; writeJ('list.json', sheetList); } } catch (e) {}
}
refreshList(); setInterval(refreshList, 600000);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Sofia' });
function datedRace(d) {
  d = d || today();
  const loc = Object.keys(myRaces).find(n => myRaces[n].date === d);
  if (loc) return loc;
  const t = sheetList.races.filter(r => r.date === d);
  return (t.find(r => r.test) || t[0] || {}).name || '';
}
function activeRace() {
  if (cfg.race) return cfg.race;
  if (cfg.cur && cfg.cur.s0 && cfg.cur.s0 === st.s0 && Date.now() / 1000 - cfg.cur.s0 < 172800) return cfg.cur.race || '';
  return datedRace();
}
function link() { const r = activeRace(); return r ? SITE + '/?race=' + encodeURIComponent(r) : SITE + '/'; }
async function notifyStart(s0) {
  cfg.lastMailed = s0; cfg.cur = { s0, race: cfg.race || datedRace(new Date(s0 * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Sofia' })) }; saveCfg();
  if (!cfg.notify || !cfg.emails.length) return;
  const L = link(), when = new Date(s0 * 1000).toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Sofia' });
  const what = cfg.cur.race ? 'тръгна на „' + cfg.cur.race + '“' : 'тръгна да бяга';
  try {
    await smtpSend(cfg.emails, 'Мишо ' + what + ' – следи го на живо',
      `<p>Мишо ${what} в ${when} ч.</p><p><a href="${L}" style="font-size:18px;font-weight:bold">Следи го на живо на картата →</a></p><p style="color:#777">${L}</p>`,
      `Мишо ${what} в ${when} ч.\nСледи го на живо: ${L}\n`);
    log('имейл до', cfg.emails.length, 'адреса');
  } catch (e) { log('имейл грешка', e.message); cfg.mailErr = e.message; saveCfg(); }
}

// ── план/пунктове/маршрут – от таблицата, веднъж на 2 мин, пазят се на диска ──
const cfgCache = readJ('races.json', {});
// състезания, зададени направо тук (/admin): име → { target 'ч:мм:сс', start 'гггг-мм-ддTчч:мм' или '', cps [{n,k}], km, route {len,enc} }
let myRaces = readJ('myraces.json', {});
// видове пунктове, избрани на картата от Мишо: състезание → { 'км': 'bag'|'ctl'|'food'|'water'|'med'|'top'|'fans' }
let cpTypes = readJ('cptypes.json', {});
const tsec = x => { const m = String(x || '').trim().match(/^(\d+):(\d{2})(?::(\d{2}))?$/); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+(m[3] || 0)) : 0; };
function saveRace(o) {
  const name = String(o.name || '').trim().slice(0, 60);
  if (!name || !tsec(o.target) || !(+o.km > 0)) return { ok: false, msg: 'име, време и дистанция' };
  const prev = myRaces[name] || {};
  myRaces[name] = { target: String(o.target), km: +o.km, start: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(o.start || '') ? o.start : '', date: /^\d{4}-\d{2}-\d{2}$/.test(o.date || '') ? o.date : '',
    cps: (o.cps || []).filter(c => +c.k > 0 && +c.k < +o.km).map(c => ({ n: String(c.n || '').slice(0, 40), k: +c.k })).slice(0, 60),
    route: o.route && o.route.enc ? { len: +o.route.len, enc: String(o.route.enc) } : (prev.route || null) };
  writeJ('myraces.json', myRaces); return { ok: true };
}
function localCfg(r) {
  const T = tsec(r.target), D = +r.km || (r.route ? +r.route.len : 0);
  const cps = (r.cps || []).filter(c => c.k > 0 && c.k < D).sort((a, b) => a.k - b.k).map(c => [c.n || ('Пункт ' + c.k), c.k]).concat([['Финал', D]]);
  const start = r.start ? Date.parse(r.start + ':00+02:00') || 0 : 0;
  return { test: { cps, start, km: D }, plan: T && D ? { segs: [[0, 0]].concat(cps.map(c => [c[1], Math.round(T * c[1] / D)])), total: T, km: D } : null, route: r.route || null };
}
async function raceCfg(race) {
  if (myRaces[race]) return localCfg(myRaces[race]);
  const c = cfgCache[race];
  if (!c || Date.now() - c.at > 120000) {
    const p = get(GAS + '?live=1&cfg=1&race=' + encodeURIComponent(race), { timeout: 20000 }).then(r => {
      const j = JSON.parse(r.body.toString('utf8')); if (j.ok) { cfgCache[race] = { at: Date.now(), plan: j.plan || null, test: j.test || null, route: j.route || null }; writeJ('races.json', cfgCache); }
    }).catch(() => {});
    if (!c) await p; else if (c) c.at = Date.now() - 60000;   // старото веднага, новото – на заден план
  }
  return cfgCache[race] || {};
}

// пунктове на състезанията от плана (задават се в /admin; времената идват от плана = прогнозата по формата)
function realTest(race, plan) {
  const km = +plan.km || 0, list = ((cfg.cps || {})[race] || []).filter(c => c.k > 0 && c.k < km).sort((a, b) => a.k - b.k);
  return { cps: list.map(c => [c.n || ('Пункт ' + c.k), c.k]).concat([['Финал', km]]), start: 0, km, real: true };
}
function planAt(plan, k) {   // секунди от старта до км k по плана (линейно между точките)
  let s = (plan && plan.segs) || []; if (!s.length) return null;
  if (plan.km && plan.total && s[s.length - 1][0] < plan.km) s = s.concat([[+plan.km, +plan.total]]);   // последната точка (финалът) я няма в участъците
  for (let i = 1; i < s.length; i++) if (s[i][0] >= k) { const a = s[i - 1], b = s[i]; return a[1] + (b[1] - a[1]) * (k - a[0]) / Math.max(1e-9, b[0] - a[0]); }
  return s[s.length - 1][1];
}
const hmsS = x => { x = Math.round(x || 0); return Math.floor(x / 3600) + ':' + String(Math.floor(x % 3600 / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0'); };
let ubCache = null;
async function ubCps() {   // пунктовете на Ultrabalaton са в самата страница – чета ги оттам
  const c = await page('/live.html'); if (!c) return ubCache;
  const t = c.body.toString('utf8'), m = t.match(/cps:\[(\[[^;]*?\])\]\}/), o = t.match(/officialKm:([\d.]+),trackKm:([\d.]+)/);
  try { ubCache = { cps: JSON.parse('[' + m[1].replace(/'/g, '"') + ']'), scale: o ? (+o[2]) / (+o[1]) : 1 }; } catch (e) {}
  return ubCache;
}

// пунктовете и планът на състезание (като в /admin): cps = [[име, км по трака]]
async function raceInfo(race) {
  const c = await raceCfg(race), plan = c.plan, km = plan ? +plan.km : (c.test ? +c.test.km : 0);
  let cps = [], scale = 1;
  if (c.test) cps = c.test.cps;
  else if (race === 'Ultrabalaton') { const u = await ubCps(); cps = u ? u.cps : []; scale = u ? u.scale : 1; }
  else cps = realTest(race, plan || { km }).cps;
  return { plan, km, start: c.test && c.test.start ? c.test.start / 1000 : 0, cps: cps.map(p => [p[0], +p[1] * scale]) };
}
async function raceStatus(race) {
  const now = Date.now() / 1000, fromWatch = core.trip && core.trip === st.trip && core.detail && core.detail.km != null;
  const kmG = st.cum / 1000, kmW = fromWatch ? +core.detail.km : 0, f = kmG > 0.05 && kmW > 0 ? Math.min(1.03, Math.max(0.97, kmW / kmG)) : 1, km = kmG * f;
  const live = !st.ended && st.s0 && now - (st.lt || st.s0) < 3 * 3600;
  const o = { ok: true, race: race || '', km: Math.round(km * 100) / 100, live: !!live, start: st.s0 || 0, elapsed: live ? Math.round(now - st.s0) : 0 };
  if (!race) return o;
  const R = await raceInfo(race); if (!R.plan) { o.cps = R.cps; return o; }
  const start = R.start || st.s0, el = now - start, pNow = planAt(R.plan, km), ratio = pNow > 600 ? el / pNow : 1;
  o.total = R.plan.total; o.raceKm = R.km; o.delta = live && km > 0.2 ? Math.round(el - pNow) : null; o.elapsed = live ? Math.round(el) : 0;
  const nx = R.cps.find(c => c[1] > km + 0.05);
  if (nx) { const pc = planAt(R.plan, nx[1]); o.next = { n: nx[0], k: Math.round(nx[1] * 10) / 10, left: Math.round((nx[1] - km) * 100) / 100, plan: Math.round(pc), eta: Math.round((pc - pNow) * ratio) }; }
  o.finishEta = Math.round(R.plan.total * ratio);
  return o;
}

// ── тревога: стои на място (само по време на състезание) и слаба батерия на телефона ──
const gmap = (a, b) => 'https://www.google.com/maps?q=' + a.toFixed(5) + ',' + b.toFixed(5);
async function alarmMail(subj, html, text) {
  if (!cfg.emails.length) return;
  try { await smtpSend(cfg.emails, subj, html, text); log('тревога:', subj); } catch (e) { log('имейл грешка', e.message); cfg.mailErr = e.message; saveCfg(); }
}
async function raceKm(race) { if (!race) return 0; try { const c = await raceCfg(race); return c.plan ? +c.plan.km : (c.test ? +c.test.km : 0); } catch (e) { return 0; } }

// ── финал: имейл до зрителите (като при старта) ──
async function notifyFinish(why) {
  if (!st.s0 || st.finMailed || cfg.lastMailed !== st.s0) return;
  st.finMailed = Date.now() / 1000; dirty = true;
  if (!cfg.notify || !cfg.emails.length) return;
  const end = st.ended || st.lt || Date.now() / 1000, W = watchOf(end), sec = W.sec, km = W.km;   // като на страницата: км и таймерът на часовника (без паузите)
  const hms = x => { x = Math.round(x); return Math.floor(x / 3600) + ':' + String(Math.floor(x % 3600 / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0'); };
  const pace = km > 0.1 ? (s => Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0'))(sec / km) : '';
  const race = (cfg.cur && cfg.cur.s0 === st.s0 && cfg.cur.race) || '', L = link();
  const what = race ? 'финишира на „' + race + '“' : 'приключи бягането';
  const line = `${km.toFixed(km < 100 ? 2 : 1).replace('.', ',')} км за ${hms(sec)}${pace ? ' · средно ' + pace + ' мин/км' : ''}`;
  try {
    await smtpSend(cfg.emails, 'Мишо ' + what + ' – ' + line,
      `<p>Мишо ${what}: <b>${line}</b>.</p><p><a href="${L}" style="font-size:18px;font-weight:bold">Виж бягането на картата →</a></p><p style="color:#777">Страницата остава 6 часа след края.</p>`,
      `Мишо ${what}: ${line}.\nКартата: ${L}\n`);
    log('имейл за финал до', cfg.emails.length, 'адреса', why);
  } catch (e) { log('имейл грешка (финал)', e.message); }
}
function polyDec(str) { const out = []; let i = 0, la = 0, lo = 0; while (i < str.length) { for (const k of [0, 1]) { let r = 0, sh = 0, b; do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32); const d = r & 1 ? ~(r >> 1) : r >> 1; if (k) lo += d; else la += d; } out.push([la / 1e5, lo / 1e5]); } return out; }
const routeCache = {};
async function racePts(race) { try { const c = await raceCfg(race), enc = c.route && c.route.enc; if (!enc) return null; if (routeCache[race] && routeCache[race].enc === enc) return routeCache[race].pts; const pts = polyDec(enc); routeCache[race] = { enc, pts }; return pts; } catch (e) { return null; } }
function offDist(p, pts) { let m = 1e12; for (let i = 0; i < pts.length - 1; i++) { const a = pts[i], b = pts[i + 1], kx = Math.cos(a[0] * Math.PI / 180) * 111320, ky = 110540;
  const ax = (a[1] - p[1]) * kx, ay = (a[0] - p[0]) * ky, bx = (b[1] - p[1]) * kx, by = (b[0] - p[0]) * ky, dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  let t = L ? -(ax * dx + ay * dy) / L : 0; t = Math.max(0, Math.min(1, t)); const x = ax + t * dx, y = ay + t * dy, d = Math.sqrt(x * x + y * y); if (d < m) m = d; } return m; }
async function checkAlarms() {
  const now = Date.now() / 1000, race = activeRace();
  if (st.s0 && !st.finMailed && cfg.lastMailed === st.s0) {
    const corosEnd = core.trip && core.trip === st.trip && core.detail && String(core.detail.status) === '4';
    const rkm = race ? await raceKm(race) : 0, reached = rkm && st.cum / 1000 >= rkm - 0.3 && now - st.lt > 120;
    if (st.ended || corosEnd || reached) await notifyFinish(st.ended ? 'стоп' : corosEnd ? 'COROS' : 'дистанция');
  }
  if (!race || !st.s0 || !st.raw.length || now - st.lt > 600 || now - st.s0 > 48 * 3600) return;   // само докато тече състезание и идват данни
  const km = await raceKm(race); if (km && st.cum / 1000 >= km - 0.5) return;   // финиширал
  const L = st.raw[st.raw.length - 1]; let i = st.raw.length - 1;
  while (i > 0 && dist(st.raw[i - 1], L) < 60) i--;
  const still = L[2] - st.raw[i][2], lim = (+cfg.alarmMin || 25) * 60, L2 = link();
  if (still >= lim && !st.alarmed) {
    st.alarmed = L[2]; dirty = true;
    await alarmMail('⚠ Мишо стои на едно място от ' + Math.round(still / 60) + ' мин',
      `<p>Мишо не се е придвижил повече от 60 м за последните <b>${Math.round(still / 60)} мин</b> (км ${(st.cum / 1000).toFixed(1)}).</p><p>Може да е на пункт или да почива, но провери.</p><p><a href="${gmap(L[0], L[1])}">Къде е – Google Maps</a> · <a href="${L2}">Страницата на живо</a></p>`,
      `Мишо стои на едно място от ${Math.round(still / 60)} мин (км ${(st.cum / 1000).toFixed(1)}). Къде е: ${gmap(L[0], L[1])} · ${L2}`);
  } else if (st.alarmed && still < 120) {
    st.alarmed = 0; dirty = true;
    await alarmMail('✓ Мишо отново се движи', `<p>Мишо отново се движи (км ${(st.cum / 1000).toFixed(1)}). <a href="${L2}">Страницата на живо</a></p>`, `Мишо отново се движи. ${L2}`);
  }
  const rp = await racePts(race);
  if (rp && rp.length > 1) {
    const off = offDist(L, rp);
    if (off > 300) { if (!st.offSince) { st.offSince = L[2]; dirty = true; }
      if (!st.offAl && L[2] - st.offSince >= 180) { st.offAl = 1; dirty = true;
        await alarmMail('⚠ Мишо е излязъл от трасето (' + Math.round(off) + ' м)', `<p>Мишо е на <b>${Math.round(off)} м</b> от трасето вече ${Math.round((L[2] - st.offSince) / 60)} мин (км ${(st.cum / 1000).toFixed(1)}).</p><p>Къде е: <a href="${gmap(L[0], L[1])}">карта</a> · <a href="${L2}">страницата на живо</a></p>`, `Мишо е на ${Math.round(off)} м от трасето (км ${(st.cum / 1000).toFixed(1)}). Къде е: ${gmap(L[0], L[1])} · ${L2}`); } }
    else if (off < 150) { if (st.offAl) await alarmMail('✓ Мишо е отново на трасето', `<p>Мишо е отново на трасето (км ${(st.cum / 1000).toFixed(1)}). <a href="${L2}">Страницата на живо</a></p>`, `Мишо е отново на трасето. ${L2}`); if (st.offSince || st.offAl) { st.offSince = 0; st.offAl = 0; dirty = true; } }
  }
  if (phone.batt != null && now - phone.t < 900) {
    if (phone.batt <= 15 && !st.battAl) { st.battAl = 1; dirty = true; await alarmMail('🔋 Телефонът на Мишо е на ' + phone.batt + '%', `<p>Батерията на телефона, от който идва проследяването, е <b>${phone.batt}%</b>. Ако падне, страницата спира да се обновява.</p><p><a href="${L2}">Страницата на живо</a></p>`, `Батерията на телефона е ${phone.batt}%. ${L2}`); }
    else if (phone.batt >= 30 && st.battAl) { st.battAl = 0; dirty = true; }
  }
  if (phone.watch != null && now - phone.t < 900) {
    if (phone.watch <= 15 && !st.watchAl) { st.watchAl = 1; dirty = true; await alarmMail('⌚ Часовникът на Мишо е на ' + phone.watch + '%', `<p>Батерията на часовника е <b>${phone.watch}%</b>.</p><p><a href="${L2}">Страницата на живо</a></p>`, `Батерията на часовника е ${phone.watch}%. ${L2}`); }
    else if (phone.watch >= 30 && st.watchAl) { st.watchAl = 0; dirty = true; }
  }
}
setInterval(() => checkAlarms().catch(e => log('alarm', e.message)), 60000);

// ── съобщения от следящите ──
let msgs = readJ('msgs.json', []);   // [{id, t, n, m, me}]
const saveMsgs = () => writeJ('msgs.json', msgs.slice(-500));
const msgSince = () => Math.min(st.s0 || Infinity, Date.now() / 1000) - 24 * 3600;
const lastMsgBy = {};
async function addMsg(n, m, me, ip) {
  n = String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40); m = String(m || '').replace(/\r/g, '').trim().slice(0, 400);
  if (!m) return { ok: false, msg: 'Напиши съобщение.' };
  if (!me) { const k = ip || '?'; if (lastMsgBy[k] && Date.now() - lastMsgBy[k] < 15000) return { ok: false, msg: 'Изчакай малко преди следващото съобщение.' }; lastMsgBy[k] = Date.now(); }
  const x = { id: crypto.randomBytes(4).toString('hex'), t: Math.round(Date.now() / 1000), n: me ? 'Мишо' : (n || 'Анонимен'), m, me: !!me };
  msgs.push(x); saveMsgs();
  const to = String(cfg.msgTo || '').split(/[\s,;]+/).filter(x => /@/.test(x));
  if (!me && to.length) smtpSend(to, '💬 ' + x.n + ': ' + m.slice(0, 60), `<p><b>${esc(x.n)}</b> ти писа на страницата на живо:</p><p style="font-size:18px">${esc(m).replace(/\n/g, '<br>')}</p><p><a href="${link()}">Страницата</a> · <a href="${SITE}/admin">Отговори</a></p>`, x.n + ': ' + m).catch(e => log('имейл грешка', e.message));
  return { ok: true };
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ── снимки по трасето ──
const PH = path.join(DATA, 'photos'); fs.mkdirSync(PH, { recursive: true });
let photos = readJ('photos.json', []);   // [{id, t, lat, lng, c}]
function posAt(t) {   // позицията в момента t от следата (интерполация)
  const R = st.raw; if (!R.length) return null;
  if (t <= R[0][2]) return [R[0][0], R[0][1]]; if (t >= R[R.length - 1][2]) return [R[R.length - 1][0], R[R.length - 1][1]];
  let lo = 0, hi = R.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (R[m][2] <= t) lo = m; else hi = m; }
  const a = R[lo], b = R[hi], f = (t - a[2]) / Math.max(1, b[2] - a[2]); return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
function savePhoto(o) {
  const buf = Buffer.from(String(o.data || ''), 'base64'); if (buf.length < 1000 || buf[0] !== 0xFF || buf[1] !== 0xD8) return { ok: false, msg: 'не е снимка' };
  const t = +o.t > 1e9 ? Math.round(+o.t) : Math.round(Date.now() / 1000);
  const ll = isFinite(+o.lat) && isFinite(+o.lng) && (+o.lat || +o.lng) ? [+o.lat, +o.lng] : posAt(t);
  if (!ll) return { ok: false, msg: 'още няма следа – пусни проследяването' };
  const id = crypto.randomBytes(6).toString('hex'); fs.writeFileSync(path.join(PH, id + '.jpg'), buf);
  const km = st.s0 && t >= st.s0 ? Math.round(st.marks.filter(m => m <= t).length * STEP * 10) / 10 : null;
  photos.push({ id, t, lat: Math.round(ll[0] * 1e6) / 1e6, lng: Math.round(ll[1] * 1e6) / 1e6, c: String(o.c || '').slice(0, 120), k: km }); writeJ('photos.json', photos.slice(-300));
  return { ok: true };
}
function upHtml() {
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Снимка – Мишо на живо</title>
<style>body{font:17px system-ui;max-width:520px;margin:16px auto;padding:0 14px}button,input{font:17px system-ui}button{padding:14px 18px;border-radius:12px;border:0;background:#ffd60a;font-weight:600;width:100%;margin-top:12px}input[type=text]{width:100%;padding:10px;box-sizing:border-box;border:1px solid #ccc;border-radius:10px}img{max-width:100%;border-radius:10px;margin-top:10px}#m{margin-top:10px}</style>
<h2>📷 Снимка на трасето</h2><p style="color:#666">Снимката се слага на картата там, където си бил, когато е направена (по часа ѝ), или където си сега.</p>
<input type=file id=f accept="image/*"><img id=pv hidden><input type=text id=c placeholder="Надпис (по желание)" maxlength=120 style="margin-top:10px"><button id=b>Качи</button><div id=m></div><p><a href="/admin">← Настройки</a></p>
<script>
const $=i=>document.getElementById(i);
function exif(buf){const v=new DataView(buf);if(v.getUint16(0)!==0xFFD8)return {};let o=2;while(o<v.byteLength-4){const mk=v.getUint16(o),ln=v.getUint16(o+2);if(mk===0xFFE1&&v.getUint32(o+4)===0x45786966){const t=o+10,le=v.getUint16(t)===0x4949,g16=x=>v.getUint16(x,le),g32=x=>v.getUint32(x,le);
 const ifd=off=>{const n=g16(t+off),r={};for(let i=0;i<n;i++){const e=t+off+2+i*12,tag=g16(e),typ=g16(e+2),cnt=g32(e+4),vo=e+8;r[tag]={typ,cnt,vo,off:g32(vo)}}return r};
 const str=e=>{let s='';const p=e.cnt>4?t+e.off:e.vo;for(let i=0;i<e.cnt-1;i++)s+=String.fromCharCode(v.getUint8(p+i));return s};
 const rat=(e,i)=>{const p=t+e.off+i*8;return g32(p)/g32(p+4)};const out={};const i0=ifd(g32(t+4));
 if(i0[0x8769]){const ex=ifd(i0[0x8769].off);const d=ex[0x9003]||ex[0x9004];if(d){const m=str(d).match(/(\\d+):(\\d+):(\\d+) (\\d+):(\\d+):(\\d+)/);if(m)out.t=new Date(+m[1],m[2]-1,+m[3],+m[4],+m[5],+m[6]).getTime()/1000}}
 if(i0[0x8825]){const g=ifd(i0[0x8825].off);if(g[2]&&g[4]){const dm=e=>rat(e,0)+rat(e,1)/60+rat(e,2)/3600;let la=dm(g[2]),lo=dm(g[4]);if(g[1]&&String.fromCharCode(v.getUint8(g[1].vo))==='S')la=-la;if(g[3]&&String.fromCharCode(v.getUint8(g[3].vo))==='W')lo=-lo;if(la||lo){out.lat=la;out.lng=lo}}}
 return out}o+=2+ln}return {}}
$('f').onchange=()=>{const f=$('f').files[0];if(f){$('pv').src=URL.createObjectURL(f);$('pv').hidden=false}};
$('b').onclick=async()=>{const f=$('f').files[0],m=$('m');if(!f){m.textContent='Избери снимка.';return}m.textContent='Подготвям…';
 let ex={};try{ex=exif(await f.slice(0,262144).arrayBuffer())}catch(e){}
 const bmp=await createImageBitmap(f,{imageOrientation:'from-image'}),k=Math.min(1,1600/Math.max(bmp.width,bmp.height)),cv=document.createElement('canvas');cv.width=Math.round(bmp.width*k);cv.height=Math.round(bmp.height*k);cv.getContext('2d').drawImage(bmp,0,0,cv.width,cv.height);
 const data=cv.toDataURL('image/jpeg',0.82).split(',')[1];m.textContent='Качвам…';
 const t=ex.t&&Math.abs(ex.t*1000-Date.now())<3*86400e3?ex.t:(f.lastModified?f.lastModified/1000:Date.now()/1000);
 try{const r=await fetch('/admin/photo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data,t,lat:ex.lat,lng:ex.lng,c:$('c').value})});const j=await r.json();m.textContent=j.ok?'✓ Качена – вече е на картата.':'Грешка: '+(j.msg||r.status);if(j.ok){$('f').value='';$('c').value='';$('pv').hidden=true}}catch(e){m.textContent='Няма връзка – опитай пак.'}};
</script>`;
}

// ── отговор, като този на Apps Script ──
// разход на батерията (%/ч) за последния отрязък без зареждане (поне 30 мин и 2%)
function battRate(h, k) {
  const P = (h || []).filter(x => x[k] != null && x[k] >= 0); if (P.length < 2) return undefined;
  let i = P.length - 1; while (i > 0 && P[i - 1][k] >= P[i][k] && P[P.length - 1][0] - P[i - 1][0] <= 4 * 3600) i--;
  const a = P[i], b = P[P.length - 1], dt = b[0] - a[0], d = a[k] - b[k];
  return dt >= 1800 && d >= 2 ? Math.round(d / dt * 36000) / 10 : undefined;
}
async function liveJson(q) {
  if (q.get('run')) {
    if (!cfg.phoneId || q.get('id') !== cfg.phoneId) return { ok: false, msg: 'Това бягане се вижда само от приложението.' };
    const r = runJson(q.get('run')), race = q.get('race') || '';
    if (r.ok && race) { try { const c = await raceCfg(race); r.plan = c.plan || null; if (c.test) r.test = c.test; else if (c.plan && race !== 'Ultrabalaton') r.test = realTest(race, c.plan); r.route = c.route || null; r.cpTypes = cpTypes[race] || {}; } catch (e) {} }
    return r;
  }
  try { expireRun(); } catch (e) {}
  const now = Math.round(Date.now() / 1000);
  const fromWatch = core.trip && core.trip === st.trip && !core.old;
  const res = Object.assign({ ok: true, now }, fromWatch ? core : {});
  if (!fromWatch) {
    if ((st.covP.length || /^phone-/.test(st.trip)) && st.s0) {   // само от телефона
      res.status = !st.ended && now - (st.lt || st.s0) < 3 * 3600 ? 1 : 0; res.updated = st.lt || st.s0; res.src = 'phone';
      res.detail = { km: st.cum / 1000, sec: Math.max(0, (st.ended || st.lt) - st.s0), startMs: st.s0 * 1000, status: st.ended ? 4 : null };
    } else res.status = 0;
  } else if (st.covP.length) res.src = 'mix';
  if (phone.t && now - phone.t < 6 * 3600) res.phone = { batt: phone.batt, watch: phone.watch != null ? phone.watch : undefined, t: phone.t, rate: battRate(phone.h, 1), wrate: battRate(phone.h, 2) };
  res.gpsKm = st.cum / 1000; res.step = STEP; res.rev = st.rev; res.marks = st.marks.map(x => x + st.t0);
  const lp = st.raw[st.raw.length - 1]; if (lp) res.last = { lat: lp[0], lng: lp[1], t: lp[2] };
  const since = +q.get('since') || 0; res.track = st.simp.filter(p => p[2] > since);
  delete res.trip; delete res.old;
  res.msgs = []; res.claps = st.s0 ? (st.claps || 0) : 0;
  const ps = (st.s0 || 0) - 3600; res.photos = st.s0 ? photos.filter(x => x.t >= ps) : [];
  const race = q.get('race');
  if (race) {
    const c = await raceCfg(race); res.plan = c.plan || null; if (c.test) res.test = c.test; if (!since) res.route = c.route || null;
    res.cpTypes = cpTypes[race] || {};
    // състезание от плана (без Ultrabalaton – неговите пунктове са в страницата): пунктовете от /admin, стартът – от часовника
    if (!c.test && c.plan && race !== 'Ultrabalaton') res.test = realTest(race, c.plan);
  }
  return res;
}

// ── страници от GitHub (кеш 2 мин) ──
const pageCache = {};
async function page(p) {
  const c = pageCache[p];
  if (c && Date.now() - c.at < 120000) return c;
  try { const r = await get(PAGES + p + '?v=' + Math.floor(Date.now() / 120000)); if (r.code === 200) pageCache[p] = { at: Date.now(), body: r.body, type: r.headers['content-type'] }; } catch (e) {}
  return pageCache[p] || null;
}

// ── /admin ──
function adminHtml(msg, planHtml) {
  const e = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Настройки – Мишо на живо</title>
<style>body{font:16px system-ui;max-width:640px;margin:20px auto;padding:0 14px}label{display:block;margin:14px 0 4px;font-weight:600}input,textarea{width:100%;font:16px system-ui;padding:8px;box-sizing:border-box}button{font:16px system-ui;padding:10px 16px;margin-top:14px}.m{background:#eef7ee;padding:8px}.e{background:#fdecea;padding:8px}small{color:#666}</style>
<h1>Мишо на живо – настройки</h1>${msg ? `<p class="${/грешка|не е/i.test(msg) ? 'e' : 'm'}">${e(msg)}</p>` : ''}
<form method=post>
<label>Връзка от COROS (live track)</label><input name=live value="${e(cfg.liveUrl)}" placeholder="https://s.coros.com/… или faq.coros.com/share/sport-live?…">
<label>Имейли (по един на ред)</label><textarea name=emails rows=6>${e(cfg.emails.join('\n'))}</textarea>
<label><input type=checkbox name=notify ${cfg.notify ? 'checked' : ''} style="width:auto"> Прати имейл, когато започне бягане</label>
<label>Ръчно избрано състезание (по избор)</label><input name=race value="${e(cfg.race)}" placeholder="празно = избира се само по датата">
<small>Обикновено го остави празно: в деня на състезание (от „Сезон“, „Тест на живо“ с дата или зададено долу) страницата и имейлът водят към него сами. Днес: <b>${e(datedRace() || 'обикновена тренировка')}</b>. Връзката в имейла сега: ${e(link())}</small><br>
<p style="margin:14px 0 4px"><b>Telegram (аплодисментите):</b> ${TG ? (cfg.tgChat ? "✅ свързан" : "напиши на бота <code>/start " + e(cfg.tgCode) + "</code>") : "няма TG_TOKEN в /etc/misho-live.env"}</p>
<label>Тревога, ако стои на едно място (мин)</label><input name=alarmMin type=number min=5 max=180 value="${e(cfg.alarmMin || 25)}">
<small>Само по време на състезание: ако не се е придвижил над 60 м толкова минути, отива имейл до адресите горе. Също и ако батерията на телефона или на часовника падне до 15%.</small>
<button name=a value=save>Запази</button> <button name=a value=test>Запази и прати пробен имейл</button>
<h2 style="margin-top:32px">📱 Приложение „Мишо на живо“ (Android)</h2>
<p><a href="https://github.com/msimeonov87/byagane/releases/download/android/misho-live.apk" style="font-size:18px">1. Свали приложението (APK) →</a><br><small>Отвори файла на телефона и разреши „инсталиране от неизвестни източници“, ако попита.</small></p>
<p><a href="misho://setup?id=${encodeURIComponent(cfg.phoneId)}&url=${encodeURIComponent(SITE)}" style="font-size:18px">2. Настрой приложението →</a><br><small>Натисни го от телефона, след като приложението е инсталирано – попълва идентификатора само.</small></p>
<h2 style="margin-top:32px">📱 Проследяване от телефона (Traccar Client)</h2>
<p><small>Инсталирай <b>Traccar Client</b> (безплатно, Google Play / App Store) и в настройките му задай:</small></p>
<ul style="font-size:15px"><li>Адрес на сървъра (Server URL): <b>${e(SITE)}/loc</b></li><li>Идентификатор (Device identifier): <b>${e(cfg.phoneId)}</b></li><li>Точност: <b>висока</b> · Честота: <b>30 сек</b> (на дълго състезание – 60 сек пести батерия) · Разстояние и ъгъл: 0</li><li>Буфериране (offline buffering): <b>включено</b> – при липса на покритие точките се пращат по-късно</li></ul>
<p><small>Пускаш проследяването в приложението преди старта и го спираш след финала. Ако пуснеш и live track на часовника, двете се сливат (телефонът е с предимство). Телефон: ${phone.t ? 'последна точка ' + new Date(phone.t * 1000).toLocaleString('bg-BG', { timeZone: 'Europe/Sofia' }) + (phone.batt != null ? ' · батерия ' + phone.batt + '%' : '') : 'още няма точки'}.</small><br><button name=a value=newid onclick="return confirm('Нов идентификатор? Старият спира да работи и трябва да го смениш и в Traccar.')">Нов идентификатор</button></p>
</form>
<h2 style="margin-top:32px">📷 Снимки</h2>
<p><a href="/admin/up" style="font-size:18px">Качи снимка от телефона →</a> <small>(сложи си тази страница на началния екран)</small></p>
${photos.length ? '<div style="display:flex;flex-wrap:wrap;gap:6px">' + photos.slice(-12).reverse().map(x => `<div style="width:96px"><img src="/photo/${x.id}.jpg" style="width:96px;height:72px;object-fit:cover;border-radius:6px"><br><small>${new Date(x.t * 1000).toLocaleString('bg-BG', { timeZone: 'Europe/Sofia', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}</small> <a href="#" data-pdel="${x.id}" style="color:#b00">✕</a></div>`).join('') + '</div>' : '<p><small>Още няма.</small></p>'}
<script>document.addEventListener('click',async ev=>{const t=ev.target,d=t.dataset||{};if(d.mdel||d.pdel){ev.preventDefault();if(!confirm('Да изтрия?'))return;await fetch(d.mdel?'/admin/msg':'/admin/photo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({del:d.mdel||d.pdel})});location.reload()}
if(t.id==='reps'){const v=document.getElementById('rep').value.trim();if(!v)return;const r=await (await fetch('/admin/msg',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({m:v})})).json();document.getElementById('repm').textContent=r.ok?'✓':'Грешка';if(r.ok)setTimeout(()=>location.reload(),400)}})</script>
<h2 style="margin-top:32px">Предстоящи състезания от плана</h2>
<p><small>Взимат се от таблицата („Сезон“ и „Тест на живо“) на всеки 2 минути. Времето до всеки пункт е по плана – т.е. по прогнозата за формата ти, която се обновява сама всеки час. В деня на състезанието страницата и имейлът водят към него сами.</small></p>
${planHtml || ''}
<h2 style="margin-top:32px">Пробни състезания, зададени тук</h2>
<p><small>Тук задаваш пробни състезания: трак (GPX), целево време и пунктове. Времето до всеки пункт се смята по разстоянието. Състезанията от таблицата (Ultrabalaton и др.) работят както досега.</small></p>
${Object.keys(myRaces).length ? '<ul>' + Object.keys(myRaces).map(n => `<li><b>${e(n)}</b> · ${e(myRaces[n].target || '—')} · ${(+myRaces[n].km || 0).toFixed(1)} км · ${(myRaces[n].cps || []).length} пункта · ${e(myRaces[n].date ? myRaces[n].date.split('-').reverse().join('.') : 'без дата')} — <a href="/?race=${encodeURIComponent(n)}" target=_blank>страница</a> · <a href="#" data-edit="${e(n)}">промени</a></li>`).join('') + '</ul>' : '<p><small>Още няма.</small></p>'}
<div id=ed style="border:1px solid #ddd;padding:12px;border-radius:8px">
<label>Име</label><input id=rn placeholder="напр. Събота">
<label>Трак (GPX)</label><input type=file id=rg accept=".gpx,application/gpx+xml,text/xml,application/xml"><small id=rgi></small>
<label>Целево време до финала</label><input id=rt placeholder="3:15:00">
<label>Дистанция (км) – попълва се от трака</label><input id=rd inputmode=decimal>
<label>Старт (празно = когато пуснеш часовника)</label><input id=rs type=datetime-local>
<label>Пунктове</label><div id=rc></div><button type=button id=ra>+ Пункт</button>
<p id=rp></p>
<label>Дата (в този ден страницата и имейлът водят към него сами)</label><input id=rdt type=date>
<button type=button id=rsave>Запази състезанието</button> <button type=button id=rdel style="color:#b00">Изтрий</button> <span id=rm></span>
</div>
<script>
const R=${JSON.stringify(myRaces).replace(/</g, '\\u003c')}, ACT=${JSON.stringify(cfg.race).replace(/</g, '\\u003c')};let route=null,cps=[];
const $=i=>document.getElementById(i),num=v=>+String(v||'').replace(',','.')||0,ts=x=>{const m=String(x||'').trim().match(/^(\\d+):(\\d{2})(?::(\\d{2}))?$/);return m?m[1]*3600+m[2]*60+(+(m[3]||0)):0},tf=s=>{s=Math.round(s);return Math.floor(s/3600)+':'+String(Math.floor(s%3600/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')};
function draw(){$('rc').innerHTML=cps.map((c,i)=>'<div style="display:flex;gap:6px;margin-bottom:6px"><input data-i='+i+' data-f=n value="'+(c.n||'').replace(/"/g,'&quot;')+'" placeholder="Име"><input data-i='+i+' data-f=k value="'+(c.k||'')+'" placeholder="км" style="width:90px" inputmode=decimal><button type=button data-x='+i+' style="margin:0">✕</button></div>').join('');calc()}
function calc(){const T=ts($('rt').value),D=num($('rd').value);$('rp').textContent=T&&D?'Темпо '+tf(T/D).replace(/^0:/,'')+'/км · '+cps.filter(c=>num(c.k)>0).sort((a,b)=>num(a.k)-num(b.k)).map(c=>(c.n||'Пункт')+' '+num(c.k)+' км → '+tf(T*num(c.k)/D)).join(' · ')+' · Финал '+D+' км → '+tf(T):''}
function load(n){const r=R[n]||{};$('rn').value=n||'';$('rt').value=r.target||'';$('rd').value=r.km||'';$('rs').value=r.start||'';route=r.route||null;cps=(r.cps||[]).map(c=>({n:c.n,k:c.k}));$('rdt').value=r.date||'';$('rgi').textContent=route?'Трак: '+(+route.len).toFixed(2)+' км':'';draw()}
document.addEventListener('click',ev=>{const t=ev.target;if(t.dataset.edit){ev.preventDefault();load(t.dataset.edit);$('ed').scrollIntoView()}if(t.dataset.x!=null){cps.splice(+t.dataset.x,1);draw()}});
document.addEventListener('input',ev=>{const t=ev.target;if(t.dataset.i!=null){cps[+t.dataset.i][t.dataset.f]=t.dataset.f==='k'?t.value.replace(',','.'):t.value;calc()}if(t.id==='rt'||t.id==='rd')calc()});
$('ra').onclick=()=>{cps.push({n:'',k:''});draw()};
function hav(a,b){const r=Math.PI/180,x=Math.sin((b[0]-a[0])*r/2)**2+Math.cos(a[0]*r)*Math.cos(b[0]*r)*Math.sin((b[1]-a[1])*r/2)**2;return 12742000*Math.asin(Math.sqrt(x))}
function simp(p,eps){if(p.length<3)return p.slice();const k=111320*Math.cos(p[0][0]*Math.PI/180),P=p.map(q=>[q[1]*k,q[0]*110540]),keep=p.map(()=>false);keep[0]=keep[p.length-1]=true;const st=[[0,p.length-1]];while(st.length){const[i,j]=st.pop(),[ax,ay]=P[i],[bx,by]=P[j],dx=bx-ax,dy=by-ay,L=Math.hypot(dx,dy);let m=-1,md=0;for(let q=i+1;q<j;q++){const d=L<1?Math.hypot(P[q][0]-ax,P[q][1]-ay):Math.abs(dy*(P[q][0]-ax)-dx*(P[q][1]-ay))/L;if(d>md){md=d;m=q}}if(md>eps&&m>0){keep[m]=true;st.push([i,m],[m,j])}}return p.filter((_,q)=>keep[q])}
function enc(p){let o='',pa=0,pb=0;const e=v=>{v=v<0?~(v<<1):(v<<1);let s='';while(v>=32){s+=String.fromCharCode((32|(v&31))+63);v>>=5}return s+String.fromCharCode(v+63)};for(const[a0,b0]of p){const a=Math.round(a0*1e5),b=Math.round(b0*1e5);o+=e(a-pa)+e(b-pb);pa=a;pb=b}return o}
$('rg').onchange=async()=>{const f=$('rg').files[0];if(!f)return;const t=await f.text(),re=/<(?:trkpt|rtept)\\b([^>]*)>/g,p=[];let m;while((m=re.exec(t))){const a=/lat=["']([-\\d.]+)/.exec(m[1]),b=/lon=["']([-\\d.]+)/.exec(m[1]);if(a&&b)p.push([+a[1],+b[1]])}
 if(p.length<2){$('rgi').textContent='Във файла няма трак.';return}let len=0;for(let i=1;i<p.length;i++)len+=hav(p[i-1],p[i]);route={len:Math.round(len/10)/100,enc:enc(simp(p,2))};$('rd').value=route.len;$('rgi').textContent='Трак: '+route.len.toFixed(2)+' км';calc()};
async function post(o){const r=await fetch('/admin/race',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)});return r.json()}
$('rsave').onclick=async()=>{const n=$('rn').value.trim();if(!n){$('rm').textContent='Дай име.';return}if(!ts($('rt').value)){$('rm').textContent='Целево време, напр. 3:15:00.';return}if(!num($('rd').value)){$('rm').textContent='Качи трак или задай дистанция.';return}
 $('rm').textContent='Записвам…';const j=await post({name:n,target:$('rt').value.trim(),km:num($('rd').value),start:$('rs').value,route,cps:cps.filter(c=>num(c.k)>0).map(c=>({n:String(c.n||'').trim(),k:num(c.k)})),date:$('rdt').value});$('rm').textContent=j.ok?'✓ Запазено.':'Грешка: '+j.msg;if(j.ok)setTimeout(()=>location.reload(),600)};
$('rdel').onclick=async()=>{const n=$('rn').value.trim();if(!R[n]||!confirm('Да изтрия „'+n+'“?'))return;const j=await post({del:n});if(j.ok)location.reload()};
draw();
</script>
<p><small>Сега: ${st.covP.length && Date.now() / 1000 - st.lt < 3 * 3600 ? 'бяга (телефон' + (core.trip === st.trip ? ' + часовник' : '') + ')' : core.trip ? (core.status === 1 ? 'бяга' : 'няма активно бягане') : 'няма данни'} · ${(st.cum / 1000).toFixed(2)} км по GPS · последна проверка ${new Date(lastPoll).toLocaleTimeString('bg-BG', { timeZone: 'Europe/Sofia' })}${cfg.mailErr ? ' · последна грешка с имейл: ' + e(cfg.mailErr) : ''}</small></p>`;
}
async function resolveCoros(url) {
  url = String(url || '').trim(); if (!/^https:\/\/(s|faq|t|www)\.coros\.com\//.test(url)) throw new Error('Това не е връзка от COROS.');
  let long = url;
  for (let i = 0; i < 4 && !/[?&]id=[^&]+/.test(long); i++) {
    const r = await get(long, { noRedirect: true }); const loc = r.headers.location;
    if (loc) { long = new URL(loc, long).toString(); continue; }
    const m = r.body.toString('utf8').match(/https:\/\/faq\.coros\.com\/share\/sport-live\?[^"'<>\s]+/); if (m) { long = m[0].replace(/&amp;/g, '&'); continue; } break;
  }
  if (!/[?&]id=[^&]+/.test(long) || !/[?&]key=[^&]+/.test(long)) throw new Error('Не успях да отворя връзката – провери я.');
  return long;
}
const body = req => new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => r(new URLSearchParams(b))); });
const okKey = (q, req) => ADMIN_KEY && (q.get('key') === ADMIN_KEY || (req.headers.cookie || '').includes('mk=' + ADMIN_KEY));

async function planSection() {
  const e = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const td = today(), rows = (sheetList.races || []).filter(r => r.date >= td).sort((a, b) => a.date < b.date ? -1 : 1);
  if (!rows.length) return '<p><small>Няма предстоящи състезания в плана.</small></p>';
  let h = '';
  for (const r of rows) {
    const c = await raceCfg(r.name), plan = c.plan, km = plan ? +plan.km : (c.test ? c.test.km : 0);
    let cps, scale = 1, editable = false;
    if (c.test) cps = c.test.cps;
    else if (r.name === 'Ultrabalaton') { const u = await ubCps(); cps = u ? u.cps : []; scale = u ? u.scale : 1; }
    else { cps = realTest(r.name, plan || { km }).cps; editable = true; }
    const date = r.date.split('-').reverse().join('.'), tot = plan ? hmsS(plan.total) : '—';
    const warn = [];
    if (!c.route) warn.push('няма качен трак (приложението → Сезон → ' + e(r.name) + ' → „Качи маршрута (GPX)“) – без него няма карта и профил');
    if (editable && cps.length < 2) warn.push('няма пунктове – добави ги долу');
    h += `<div style="border:1px solid #ddd;border-radius:8px;padding:10px 12px;margin:10px 0">
<b>${e(r.name)}</b> · ${date}${(() => { const n = Math.round((Date.parse(r.date) - Date.parse(td)) / 864e5); return n === 0 ? ' · <b style="color:#1a7f37">днес – активно</b>' : ' · <span style="color:#666">' + (n === 1 ? 'утре' : 'след ' + n + ' дни') + ' – още не е активно</span>'; })()}${r.test ? ' · пробно' : ''} · ${km ? (+km).toFixed(1) + ' км' : '—'} · финал по план <b>${tot}</b> · трак ${c.route ? '✓ ' + (+c.route.len).toFixed(1) + ' км' : '✗'} — <a href="/?race=${encodeURIComponent(r.name)}" target=_blank>страница</a>
${warn.length ? '<div style="color:#b35c00;margin-top:4px">⚠ ' + warn.join('<br>⚠ ') + '</div>' : ''}
<table style="width:100%;border-collapse:collapse;margin-top:6px;font-size:15px"><tr style="color:#666"><td>Пункт</td><td style="text-align:right">км</td><td style="text-align:right">по план</td></tr>
${cps.map(p => { const t = plan ? planAt(plan, p[1] * scale) : null; return `<tr style="border-top:1px solid #eee"><td>${e(p[0])}</td><td style="text-align:right">${(+p[1]).toFixed(1)}</td><td style="text-align:right">${t != null ? hmsS(t) : '—'}</td></tr>`; }).join('')}
</table>
${editable ? `<details style="margin-top:6px"><summary style="cursor:pointer;color:#1e6fd9">Промени пунктовете</summary>
<textarea data-cps="${e(r.name)}" rows=5 placeholder="по един на ред: име; км  (напр. Кумата; 18,5)">${e(((cfg.cps || {})[r.name] || []).map(x => x.n + '; ' + String(x.k).replace('.', ',')).join('\n'))}</textarea>
<button type=button data-savecps="${e(r.name)}">Запази пунктовете</button> <span data-msg="${e(r.name)}"></span></details>` : (r.name === 'Ultrabalaton' ? '<small>Пунктовете на Ultrabalaton са официалните контролни точки.</small>' : (r.test ? '<small>Пробното се променя в приложението (Сезон → Тест на живо).</small>' : ''))}
</div>`;
  }
  return h + `<script>document.addEventListener('click',async ev=>{const n=ev.target.dataset&&ev.target.dataset.savecps;if(n==null)return;const ta=[...document.querySelectorAll('textarea[data-cps]')].find(t=>t.dataset.cps===n),m=[...document.querySelectorAll('[data-msg]')].find(t=>t.dataset.msg===n);
const cps=ta.value.split(/\\r?\\n/).map(l=>l.split(/[;\t]/)).filter(x=>x.length>=2).map(x=>({n:x[0].trim(),k:+String(x[1]).trim().replace(',','.')})).filter(x=>x.k>0);
m.textContent='Записвам…';const r=await fetch('/admin/cps',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({race:n,cps})});const j=await r.json();m.textContent=j.ok?'✓ Запазено.':'Грешка';if(j.ok)setTimeout(()=>location.reload(),500)})</script>`;
}

// ── Strava: качване на каранията от велоергометъра (velo.html) ──
// Client ID/Secret на личното Strava API приложение се въвеждат от бегача на /strava (пазят се само в config.json).
const STRAVA_CB = 'https://misho.backyard-ultra.bg/strava/cb';
const okApp = k => !!cfg.appKey && k === cfg.appKey;
async function stravaToken() {
  const s = cfg.strava || {}; if (!s.refresh) throw new Error('Strava не е свързана – отвори „Свържи Strava“ във Вело.');
  if (s.access && s.exp > Date.now() / 1000 + 120) return s.access;
  const r = await fetch('https://www.strava.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: s.id, client_secret: s.secret, grant_type: 'refresh_token', refresh_token: s.refresh }) });
  const j = await r.json(); if (!j.access_token) throw new Error('Strava: ' + (j.message || r.status));
  Object.assign(cfg.strava, { access: j.access_token, refresh: j.refresh_token || s.refresh, exp: j.expires_at }); saveCfg(); return j.access_token;
}
async function stravaUpload(o) {
  const tok = await stravaToken(), fd = new FormData();
  fd.append('file', new Blob([o.tcx], { type: 'application/xml' }), 'velo.tcx'); fd.append('data_type', 'tcx'); fd.append('name', String(o.name || 'Вело').slice(0, 100)); fd.append('trainer', '1');
  if (o.desc) fd.append('description', String(o.desc).slice(0, 2000));
  if (o.ext) fd.append('external_id', String(o.ext).slice(0, 60));
  const r = await fetch('https://www.strava.com/api/v3/uploads', { method: 'POST', headers: { Authorization: 'Bearer ' + tok }, body: fd }), j = await r.json();
  if (!j.id) throw new Error('Strava: ' + (j.error || j.message || r.status));
  for (let i = 0; i < 8; i++) { await new Promise(x => setTimeout(x, 2500));
    const c = await (await fetch('https://www.strava.com/api/v3/uploads/' + j.id, { headers: { Authorization: 'Bearer ' + tok } })).json();
    if (c.activity_id) return { ok: true, url: 'https://www.strava.com/activities/' + c.activity_id };
    if (c.error) throw new Error('Strava: ' + c.error); }
  return { ok: true, msg: 'Качено – Strava още го обработва.' };
}
const stPage = (b) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content=noindex><title>Strava</title><style>body{font:16px system-ui;max-width:560px;margin:20px auto;padding:0 14px;color:#1d1d1b}input{font:inherit;width:100%;padding:10px;margin:6px 0;border:1px solid #ccc;border-radius:10px}button,a.b{display:inline-block;font:inherit;background:#fc4c02;color:#fff;border:0;border-radius:12px;padding:12px 16px;text-decoration:none;margin-top:8px}.m{color:#666;font-size:14px}code{background:#f2f2f2;padding:1px 4px;border-radius:4px}</style>${b}`;

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), q = u.searchParams;
  const send = (code, type, b, h) => { res.writeHead(code, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store' }, h || {})); res.end(b); };
  try {
    if (u.pathname.startsWith('/strava') || u.pathname === '/api/velo-upload' || u.pathname === '/api/strava-status') {
      const rb = () => new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 2e7) req.destroy(); }); req.on('end', () => r(b)); });
      const CORS = { 'Access-Control-Allow-Origin': '*' };
      if (u.pathname === '/api/strava-status') return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: okApp(q.get('k')), linked: !!(cfg.strava && cfg.strava.refresh), athlete: (cfg.strava && cfg.strava.who) || '' }), CORS);
      if (u.pathname === '/api/velo-upload' && req.method === 'POST') {
        let o; try { o = JSON.parse(await rb()); } catch (e) { return send(400, 'application/json', '{"ok":false,"msg":"bad json"}', CORS); }
        if (!okApp(o.k)) return send(403, 'application/json; charset=utf-8', '{"ok":false,"msg":"Грешен ключ – отвори Вело от приложението „Бягане“ поне веднъж."}', CORS);
        try { const r = await stravaUpload(o); log('вело → Strava', r.url || r.msg); return send(200, 'application/json; charset=utf-8', JSON.stringify(r), CORS); }
        catch (e) { log('вело → Strava грешка', e.message); return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: false, msg: e.message }), CORS); }
      }
      if (u.pathname === '/strava/setup' && req.method === 'POST') {
        const f = new URLSearchParams(await rb()); if (!okApp(f.get('k'))) return send(403, 'text/plain; charset=utf-8', 'Грешен ключ');
        cfg.strava = Object.assign({}, cfg.strava || {}, { id: String(f.get('id') || '').trim(), secret: String(f.get('secret') || '').trim(), refresh: '', access: '' }); saveCfg();
        res.writeHead(302, { Location: '/strava?k=' + encodeURIComponent(f.get('k')) }); return res.end();
      }
      if (u.pathname === '/strava/go') { if (!okApp(q.get('k')) || !cfg.strava || !cfg.strava.id) return send(403, 'text/plain; charset=utf-8', 'Грешен ключ');
        cfg.strava.state = crypto.randomBytes(12).toString('hex'); cfg.strava.back = q.get('k'); saveCfg();
        res.writeHead(302, { Location: 'https://www.strava.com/oauth/authorize?' + new URLSearchParams({ client_id: cfg.strava.id, response_type: 'code', redirect_uri: STRAVA_CB, approval_prompt: 'auto', scope: 'activity:write,activity:read', state: cfg.strava.state }) }); return res.end(); }
      if (u.pathname === '/strava/cb') {
        const s = cfg.strava || {}; if (!s.state || q.get('state') !== s.state) return send(403, 'text/html; charset=utf-8', stPage('<h2>Грешна заявка</h2><p>Започни отново от Вело → „Свържи Strava“.</p>'));
        if (!q.get('code') || !/activity:write/.test(q.get('scope') || '')) return send(200, 'text/html; charset=utf-8', stPage('<h2>Не е разрешено качване</h2><p>В Strava остави отметката за качване на активности и опитай пак.</p>'));
        const r = await fetch('https://www.strava.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: s.id, client_secret: s.secret, code: q.get('code'), grant_type: 'authorization_code' }) }), j = await r.json();
        if (!j.refresh_token) return send(200, 'text/html; charset=utf-8', stPage('<h2>Strava отказа</h2><p class=m>' + String(j.message || r.status).replace(/</g, '&lt;') + '</p>'));
        Object.assign(cfg.strava, { refresh: j.refresh_token, access: j.access_token, exp: j.expires_at, who: j.athlete ? (j.athlete.firstname + ' ' + j.athlete.lastname).trim() : '', state: '' }); saveCfg();
        return send(200, 'text/html; charset=utf-8', stPage('<h2>✅ Strava е свързана</h2><p>Каранията от „Вело“ ще се качват автоматично. Можеш да затвориш тази страница.</p><a class=b href="https://msimeonov87.github.io/byagane/velo.html">Към Вело</a>'));
      }
      if (u.pathname === '/strava') { const k = q.get('k'); if (!okApp(k)) return send(403, 'text/html; charset=utf-8', stPage('<h2>Нужен е ключ</h2><p>Отвори тази страница от Вело → „Свържи Strava“.</p>'));
        const s = cfg.strava || {}, ke = encodeURIComponent(k);
        if (s.refresh) return send(200, 'text/html; charset=utf-8', stPage(`<h2>✅ Strava е свързана</h2><p>${(s.who || '').replace(/</g, '&lt;')}</p><p class=m>Каранията от Вело се качват автоматично.</p><a class=b href="/strava/go?k=${ke}">Свържи отново</a>`));
        if (s.id && s.secret && !q.get('edit')) return send(200, 'text/html; charset=utf-8', stPage(`<h2>Последна стъпка</h2><p>Натисни и в Strava разреши достъпа (с отметката за качване на активности).</p><a class=b href="/strava/go?k=${ke}">Свържи Strava</a><p class=m style="margin-top:20px"><a href="/strava?k=${ke}&edit=1">Смени Client ID / Secret</a></p>`));
        return send(200, 'text/html; charset=utf-8', stPage(`<h2>Свържи Strava</h2><ol><li>Отвори <a href="https://www.strava.com/settings/api" target=_blank>strava.com/settings/api</a> и създай приложение:<br><span class=m>Application Name: <code>Мишо Вело</code> · Category: <code>Training</code> · Website: <code>https://misho.backyard-ultra.bg</code> · <b>Authorization Callback Domain: <code>misho.backyard-ultra.bg</code></b></span></li><li>Копирай оттам <b>Client ID</b> и <b>Client Secret</b> тук:</li></ol><form method=post action="/strava/setup"><input type=hidden name=k value="${k.replace(/"/g, '')}"><input name=id placeholder="Client ID" inputmode=numeric required><input name=secret placeholder="Client Secret" required autocomplete=off><button>Запази</button></form><p class=m>Пазят се само на твоя сървър.</p>`));
      }
    }
    if (u.pathname === '/api/live') {
      if (q.get('setlive')) {   // от run.html?set=1 – само връзки на COROS
        try { cfg.liveUrl = await resolveCoros(q.get('setlive')); saveCfg(); setTimeout(poll, 100); return send(200, 'application/json', JSON.stringify({ ok: true, msg: 'Връзката е запазена. Щом пуснеш live track, ще се появи.' })); }
        catch (e) { return send(200, 'application/json', JSON.stringify({ ok: false, msg: e.message })); }
      }
      if (Date.now() - lastPoll > 120000) await poll().catch(() => {});
      return send(200, 'application/json; charset=utf-8', JSON.stringify(await liveJson(q)), { 'Access-Control-Allow-Origin': '*' });
    }
    if (u.pathname === '/loc' || u.pathname === '/loc/') {   // Traccar Client
      const raw = req.method === 'POST' ? await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 2e6) req.destroy(); }); req.on('end', () => r(b)); }) : '';
      const list = parseLoc(q, raw).filter(x => x.id === cfg.phoneId);
      if (!list.length) return send(403, 'text/plain', 'bad id');
      const n = phoneIn(list); return send(200, 'text/plain', 'ok ' + n);
    }
    if (u.pathname === '/loc/event' && req.method === 'POST') {   // СТОП от приложението
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e4) req.destroy(); }); req.on('end', () => r(b)); });
      let o = {}; try { o = JSON.parse(raw); } catch (e) {}
      if (!cfg.phoneId || o.id !== cfg.phoneId) return send(403, 'application/json', '{"ok":false}');
      const coroLive = core.trip && core.trip === st.trip && core.status === 1;
      if (o.ev === 'start' && !coroLive) { st = newRun({ trip: 'phone-' + Math.round(+o.t || Date.now() / 1000), s0: Math.round(+o.t || Date.now() / 1000) }); dirty = true; log('старт от приложението'); if (cfg.lastMailed !== st.s0) notifyStart(st.s0).catch(e => log('имейл грешка', e.message)); }
      if (o.ev === 'stop' && (st.covP.length || /^phone-/.test(st.trip))) { st.ended = Math.round(+o.t || Date.now() / 1000); dirty = true; log('стоп от приложението'); }
      return send(200, 'application/json', '{"ok":true}');
    }
    if (u.pathname === '/api/race-status') { const r = q.get('race') || activeRace() || datedRace() || ''; try { return send(200, 'application/json; charset=utf-8', JSON.stringify(await raceStatus(r))); } catch (e) { return send(200, 'application/json', JSON.stringify({ ok: false, msg: e.message })); } }
    if ((u.pathname === '/loc/msg' || u.pathname === '/loc/race') && req.method === 'POST') {   // от приложението (удостоверява се с идентификатора)
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 3e6) req.destroy(); }); req.on('end', () => r(b)); });
      let o = {}; try { o = JSON.parse(raw); } catch (e) {}
      if (!cfg.phoneId || o.id !== cfg.phoneId) return send(403, 'application/json', '{"ok":false,"msg":"грешен идентификатор"}');
      if (u.pathname === '/loc/msg' && (o.del || o.delAll)) { msgs = o.delAll ? msgs.filter(x => x.t < Date.now() / 1000 - 30 * 86400) : msgs.filter(x => x.id !== o.del); saveMsgs(); return send(200, 'application/json', '{"ok":true}'); }
      const res = u.pathname === '/loc/msg' ? await addMsg('', o.m, true) : saveRace(o);
      return send(200, 'application/json; charset=utf-8', JSON.stringify(res));
    }
    if (u.pathname === '/api/races') { const td = today(); return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, plan: (sheetList.races || []).filter(r => r.date >= td).map(r => ({ name: r.name, date: r.date })), mine: Object.keys(myRaces).map(n => ({ name: n, date: myRaces[n].date || '', km: myRaces[n].km, target: myRaces[n].target })) })); }
    if (u.pathname === '/api/clap') {   // 👏 от страницата (по едно на 10 сек от адрес)
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), now = Date.now() / 1000;
      if (!st.s0 || now - (st.lt || 0) > 1800) return send(200, 'application/json; charset=utf-8', '{"ok":false,"msg":"Мишо не бяга в момента."}');
      if (now - (clapIp.get(ip) || 0) < 10) return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: false, msg: 'Изчакай малко 🙂', claps: st.claps || 0 }));
      clapIp.set(ip, now); if (clapIp.size > 5000) clapIp.clear();
      st.claps = (st.claps || 0) + 1; dirty = true; clapQ.push(String(q.get('n') || '').replace(/[<>]/g, '').trim().slice(0, 30));
      return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, claps: st.claps }));
    }
    if (u.pathname === '/loc/live') {   // новият линк на COROS, изпратен от приложението („Сподели“ в COROS → „Мишо на живо“)
      if (!cfg.phoneId || q.get('id') !== cfg.phoneId) return send(403, 'application/json; charset=utf-8', '{"ok":false,"msg":"Грешен идентификатор."}');
      try { const nu = await resolveCoros(String(q.get('url') || '')); const same = nu === cfg.liveUrl; cfg.liveUrl = nu; saveCfg(); setTimeout(poll, 100); log('нов линк на COROS от приложението', same ? '(същият)' : ''); return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, same, msg: same ? 'Линкът е същият – всичко е наред.' : 'Новият линк на COROS е записан.' })); }
      catch (e) { return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: false, msg: 'Това не е линк за live track на COROS.' })); }
    }
    if (u.pathname === '/api/cptype') {   // вид на пункт (от картата в режим за редакция); само с идентификатора на телефона
      if (!cfg.phoneId || q.get('id') !== cfg.phoneId) return send(403, 'application/json; charset=utf-8', '{"ok":false,"msg":"Само от приложението."}');
      const race = String(q.get('race') || '').slice(0, 80), k = (+q.get('k')).toFixed(2), t = String(q.get('t') || '');
      if (!race || !isFinite(+k)) return send(400, 'application/json; charset=utf-8', '{"ok":false}');
      const m = cpTypes[race] || (cpTypes[race] = {});
      if (['bag', 'ctl', 'food', 'water', 'med', 'top', 'fans'].includes(t)) m[k] = t; else delete m[k];
      writeJ('cptypes.json', cpTypes); return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, types: m }));
    }
    if (u.pathname === '/api/coros-raw') {   // за проверка: какво точно праща COROS (подробности + началото на файла с точките); само с идентификатора на телефона
      if (!cfg.phoneId || q.get('id') !== cfg.phoneId) return send(403, 'text/plain; charset=utf-8', 'Само от приложението.');
      const out = { detail: readJ('coros-detail.json', null) };
      try { const t = await query(cfg.liveUrl); out.live = Object.assign({}, t, { mergeFileUrl: !!t.mergeFileUrl });
        if (t.mergeFileUrl) { const r = await get(t.mergeFileUrl, { headers: { Range: 'bytes=0-1500' } }); out.pointsSample = gunzipMaybe(r.body).slice(0, 1500); }
        const f = (t.locationFileList || [])[0]; if (f) { const r = await get(f.fileUrl || f.url); out.fileSample = gunzipMaybe(r.body).slice(0, 800); }
      } catch (e) { out.err = e.message; }
      return send(200, 'application/json; charset=utf-8', JSON.stringify(out, null, 1));
    }
    if (u.pathname === '/runs' || u.pathname === '/runs/' || u.pathname === '/api/runs') {   // само с идентификатора на телефона
      if (!cfg.phoneId || q.get('id') !== cfg.phoneId) return send(403, 'text/plain; charset=utf-8', 'Само от приложението.');
      return u.pathname === '/api/runs' ? send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, runs: runList() })) : send(200, 'text/html; charset=utf-8', runsHtml(q.get('id')));
    }
    if (u.pathname === '/api/tgbot') return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: !!TG, user: await tgMe(), linked: !!cfg.appKey }), { 'Access-Control-Allow-Origin': '*' });
    if (u.pathname === '/api/today') { const r = activeRace() || datedRace(); return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, race: r || '', link: link() })); }
    if (u.pathname === '/api/msgs') return send(200, 'application/json', '{"ok":true,"msgs":[]}');
    if (false) { const sn = +q.get('since') || 0; return send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, msgs: msgs.filter(x => x.t >= sn).slice(-50) })); }
    if (u.pathname === '/loc/photo' && req.method === 'POST') {   // снимка от приложението (удостоверява се с идентификатора на телефона)
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 8e6) req.destroy(); }); req.on('end', () => r(b)); });
      let o; try { o = JSON.parse(raw); } catch (e) { return send(400, 'application/json', '{"ok":false,"msg":"bad json"}'); }
      if (!cfg.phoneId || o.id !== cfg.phoneId) return send(403, 'application/json', '{"ok":false,"msg":"грешен идентификатор"}');
      return send(200, 'application/json; charset=utf-8', JSON.stringify(savePhoto(o)));
    }
    if (u.pathname === '/api/msg' && req.method === 'POST') return send(410, 'application/json; charset=utf-8', '{"ok":false,"msg":"Съобщенията са изключени."}');
    if (false) {
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e4) req.destroy(); }); req.on('end', () => r(b)); });
      let o = {}; try { o = JSON.parse(raw); } catch (e) {}
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      return send(200, 'application/json; charset=utf-8', JSON.stringify(await addMsg(o.n, o.m, false, ip)));
    }
    let pm = u.pathname.match(/^\/photo\/([a-f0-9]{8,16})\.jpg$/);
    if (pm) { try { return send(200, 'image/jpeg', fs.readFileSync(path.join(PH, pm[1] + '.jpg')), { 'Cache-Control': 'public, max-age=86400' }); } catch (e) { return send(404, 'text/plain', 'not found'); } }
    if (u.pathname === '/admin/up') { if (!okKey(q, req)) return send(403, 'text/plain; charset=utf-8', 'Нужен е ключ: /admin?key=…'); return send(200, 'text/html; charset=utf-8', upHtml()); }
    if (u.pathname === '/admin/photo' && req.method === 'POST') {
      if (!okKey(q, req)) return send(403, 'application/json', '{"ok":false,"msg":"ключ"}');
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 8e6) req.destroy(); }); req.on('end', () => r(b)); });
      let o; try { o = JSON.parse(raw); } catch (e) { return send(400, 'application/json', '{"ok":false,"msg":"bad json"}'); }
      if (o.del) { photos = photos.filter(x => x.id !== o.del); writeJ('photos.json', photos); try { fs.unlinkSync(path.join(PH, String(o.del).replace(/[^a-f0-9]/g, '') + '.jpg')); } catch (e) {} return send(200, 'application/json', '{"ok":true}'); }
      return send(200, 'application/json; charset=utf-8', JSON.stringify(savePhoto(o)));
    }
    if (u.pathname === '/admin/msg' && req.method === 'POST') {
      if (!okKey(q, req)) return send(403, 'application/json', '{"ok":false}');
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e4) req.destroy(); }); req.on('end', () => r(b)); });
      let o = {}; try { o = JSON.parse(raw); } catch (e) {}
      if (o.del) { msgs = msgs.filter(x => x.id !== o.del); saveMsgs(); return send(200, 'application/json', '{"ok":true}'); }
      return send(200, 'application/json; charset=utf-8', JSON.stringify(await addMsg('', o.m, true)));
    }
    if (u.pathname === '/admin/cps' && req.method === 'POST') {
      if (!okKey(q, req)) return send(403, 'application/json', '{"ok":false}');
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => r(b)); });
      let o; try { o = JSON.parse(raw); } catch (e) { return send(400, 'application/json', '{"ok":false}'); }
      cfg.cps = cfg.cps || {}; cfg.cps[String(o.race).slice(0, 60)] = (o.cps || []).filter(c => +c.k > 0).map(c => ({ n: String(c.n || '').slice(0, 40), k: +c.k })).slice(0, 80);
      saveCfg(); return send(200, 'application/json', '{"ok":true}');
    }
    if (u.pathname === '/admin/race' && req.method === 'POST') {
      if (!okKey(q, req)) return send(403, 'application/json', '{"ok":false,"msg":"ключ"}');
      const raw = await new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 3e6) req.destroy(); }); req.on('end', () => r(b)); });
      let o; try { o = JSON.parse(raw); } catch (e) { return send(400, 'application/json', '{"ok":false,"msg":"bad json"}'); }
      if (o.del) { delete myRaces[o.del]; if (cfg.race === o.del) { cfg.race = ''; saveCfg(); } writeJ('myraces.json', myRaces); return send(200, 'application/json', '{"ok":true}'); }
      return send(200, 'application/json; charset=utf-8', JSON.stringify(saveRace(o)));
    }
    if (u.pathname === '/admin') {
      if (!okKey(q, req)) return send(403, 'text/plain; charset=utf-8', 'Нужен е ключ: /admin?key=…');
      const ck = { 'Set-Cookie': `mk=${ADMIN_KEY}; Path=/admin; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict` };
      if (req.method === 'POST') {
        const f = await body(req); let msg = 'Запазено.';
        cfg.emails = String(f.get('emails') || '').split(/[\s,;]+/).map(x => x.trim()).filter(x => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
        cfg.notify = !!f.get('notify'); cfg.race = String(f.get('race') || '').trim();
        cfg.alarmMin = Math.max(5, Math.min(180, +f.get('alarmMin') || 25)); cfg.msgTo = String(f.get('msgTo') || '').trim().slice(0, 300);
        if (f.get('a') === 'newid') cfg.phoneId = 'misho-' + crypto.randomBytes(5).toString('hex');
        const lv = String(f.get('live') || '').trim();
        if (lv && lv !== cfg.liveUrl) { try { cfg.liveUrl = await resolveCoros(lv); setTimeout(poll, 100); } catch (e) { msg = 'Грешка: ' + e.message; } }
        delete cfg.mailErr; saveCfg();
        if (f.get('a') === 'test') { try { await smtpSend(cfg.emails, 'Пробен имейл – Мишо на живо', `<p>Така ще изглежда имейлът.</p><p><a href="${link()}">Следи го на живо →</a></p>`, 'Пробен имейл. ' + link()); msg = 'Запазено. Пробният имейл е изпратен до ' + cfg.emails.length + ' адреса.'; } catch (e) { msg = 'Грешка с имейла: ' + e.message; cfg.mailErr = e.message; saveCfg(); } }
        return send(200, 'text/html; charset=utf-8', adminHtml(msg, await planSection()), ck);
      }
      return send(200, 'text/html; charset=utf-8', adminHtml('', await planSection()), ck);
    }
    // страници: / → тренировка или състезание; останалото – от GitHub
    let p = u.pathname;
    const ar = activeRace();
    if ((p === '/' || p === '/live.html') && !q.get('race') && ar && !q.get('set') && !q.get('run')) { res.writeHead(302, { Location: '/?race=' + encodeURIComponent(ar) }); return res.end(); }
    if (p === '/' || p === '/index.html') p = q.get('race') ? '/live.html' : '/run.html';
    if (!/^\/[\w.-]+\.(html|png|jpg|svg|ico|webmanifest|json)$/.test(p) || /manifest|sw\.js/.test(p)) return send(404, 'text/plain', 'not found');
    const c = await page(p);
    if (!c) return send(502, 'text/plain; charset=utf-8', 'Страницата не се зарежда в момента – опитай след малко.');
    return send(200, c.type || 'text/html; charset=utf-8', c.body, { 'Cache-Control': 'public, max-age=60' });
  } catch (e) { log('req', e.message); send(500, 'text/plain', 'error'); }
}).listen(PORT, '127.0.0.1', () => log('misho-live на порт', PORT));
tgLoop();
