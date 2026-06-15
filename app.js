/* ============================================================
   МедТрекер — PWA: напоминание о лекарствах + трекер здоровья
   Всё хранится локально в IndexedDB. Без серверов.
   ============================================================ */
'use strict';

/* ---------- Tiny helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const pad = n => String(n).padStart(2, '0');
const todayISO = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtDate = iso => { const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}`; };
const fmtDateShort = iso => { const [, m, d] = iso.split('-'); return `${d}.${m}`; };
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const minToHM = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const hmToMin = hm => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const WEEK = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), ms);
}

/* ============================================================
   1. STORAGE — IndexedDB wrapper
   ============================================================ */
const DB_NAME = 'medtracker', DB_VER = 1;
let db;
function openDB() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'k' });
      if (!d.objectStoreNames.contains('meds')) d.createObjectStore('meds', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('logs')) { const s = d.createObjectStore('logs', { keyPath: 'id' }); s.createIndex('date', 'date'); }
      if (!d.objectStoreNames.contains('vitals')) { const s = d.createObjectStore('vitals', { keyPath: 'id' }); s.createIndex('date', 'date'); }
    };
    req.onsuccess = () => { db = req.result; res(db); };
    req.onerror = () => rej(req.error);
  });
}
function tx(store, mode = 'readonly') { return db.transaction(store, mode).objectStore(store); }
const idb = {
  get: (store, key) => new Promise((res, rej) => { const r = tx(store).get(key); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }),
  all: (store) => new Promise((res, rej) => { const r = tx(store).getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error); }),
  put: (store, val) => new Promise((res, rej) => { const r = tx(store, 'readwrite').put(val); r.onsuccess = () => res(val); r.onerror = () => rej(r.error); }),
  del: (store, key) => new Promise((res, rej) => { const r = tx(store, 'readwrite').delete(key); r.onsuccess = () => res(); r.onerror = () => rej(r.error); }),
  clear: (store) => new Promise((res, rej) => { const r = tx(store, 'readwrite').clear(); r.onsuccess = () => res(); r.onerror = () => rej(r.error); }),
};

/* ============================================================
   2. AUTH (local) — простая локальная учётная запись
   ============================================================ */
async function hash(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text + '::medtracker'));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const Session = {
  get user() { try { return JSON.parse(sessionStorage.getItem('mt_user') || 'null'); } catch { return null; } },
  set(u) { sessionStorage.setItem('mt_user', JSON.stringify(u)); },
  clear() { sessionStorage.removeItem('mt_user'); }
};

/* ============================================================
   3. DOMAIN — vital types, default settings
   ============================================================ */
const VITAL_TYPES = {
  bp:    { name: 'Артериальное давление', unit: 'мм рт. ст.', icon: '🫀', fields: ['Систолическое', 'Диастолическое'], norm: [90, 140], key: 0 },
  pulse: { name: 'Пульс', unit: 'уд/мин', icon: '💓', fields: ['Пульс'], norm: [60, 90] },
  glu:   { name: 'Глюкоза', unit: 'ммоль/л', icon: '🩸', fields: ['Глюкоза'], norm: [3.9, 6.1] },
  weight:{ name: 'Вес', unit: 'кг', icon: '⚖️', fields: ['Вес'], norm: null },
  temp:  { name: 'Температура', unit: '°C', icon: '🌡️', fields: ['Температура'], norm: [36.0, 37.0] },
};

let SETTINGS = { notif: false, sound: true };

/* ============================================================
   4. SCHEDULING — раскрытие расписания в плановые приёмы дня
   ============================================================ */
// schedule: {type:'daily'|'interval'|'weekdays'|'cycle', times:[min], everyN, days:[0..6], onDays, offDays, startDate}
function isMedActiveOn(med, dateISO) {
  const s = med.schedule;
  const start = s.startDate || med.createdDate;
  if (dateISO < start) return false;
  if (s.endDate && dateISO > s.endDate) return false;
  const d = new Date(dateISO + 'T00:00');
  const startD = new Date(start + 'T00:00');
  const dayDiff = Math.round((d - startD) / 86400000);
  switch (s.type) {
    case 'daily': return true;
    case 'interval': return dayDiff % (s.everyN || 2) === 0;
    case 'weekdays': return (s.days || []).includes(d.getDay());
    case 'cycle': {
      const on = s.onDays || 7, off = s.offDays || 0, period = on + off;
      return (dayDiff % period) < on;
    }
    default: return true;
  }
}
// все плановые приёмы на дату → [{medId, time(min), key}]
function plannedDoses(meds, dateISO) {
  const out = [];
  for (const m of meds) {
    if (!isMedActiveOn(m, dateISO)) continue;
    for (const t of m.schedule.times) out.push({ medId: m.id, time: t, key: `${dateISO}_${m.id}_${t}` });
  }
  return out.sort((a, b) => a.time - b.time);
}

/* ============================================================
   5. RENDER — pages
   ============================================================ */
let MEDS = [], LOGS = [], VITALS = [];
let comboChartRef = null, adherChartRef = null;

async function loadAll() {
  [MEDS, LOGS, VITALS] = await Promise.all([idb.all('meds'), idb.all('logs'), idb.all('vitals')]);
  const st = await idb.get('meta', 'settings'); if (st) SETTINGS = { ...SETTINGS, ...st.v };
}

function logFor(key) { return LOGS.find(l => l.key === key); }

async function renderToday() {
  const u = Session.user;
  $('#greet').textContent = `Здравствуйте, ${u?.name || 'пациент'}`;
  const now = new Date();
  $('#todayDate').textContent = now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });

  const dISO = todayISO();
  const planned = plannedDoses(MEDS, dISO);
  const list = $('#todayList'); list.innerHTML = '';
  if (!planned.length) {
    list.innerHTML = `<div class="empty"><div class="big">🗓️</div>На сегодня приёмов нет.<br><span class="small">Добавьте лекарство во вкладке «Лекарства».</span></div>`;
  } else {
    for (const p of planned) {
      const med = MEDS.find(m => m.id === p.medId); if (!med) continue;
      const log = logFor(p.key);
      let status = 'planned', label = 'Запланировано';
      if (log?.status === 'taken') { status = 'taken'; label = 'Принято'; }
      else if (log?.status === 'missed') { status = 'missed'; label = 'Пропущено'; }
      else if (p.time <= nowMin()) { status = 'pending'; label = 'Пора принять'; }
      const row = document.createElement('div');
      row.className = 'dose-row';
      row.innerHTML = `
        <div class="dose-time">${minToHM(p.time)}</div>
        <div class="dose-body">
          <div class="title">${esc(med.name)} <span class="tag ${status}">${label}</span></div>
          <div class="sub muted small">${esc(med.dosage || '')}${med.form ? ' · ' + esc(med.form) : ''}</div>
        </div>
        <div class="dose-actions">
          <button class="mini-btn ok" title="Принял" data-take="${p.key}">✓</button>
          <button class="mini-btn no" title="Пропустил" data-skip="${p.key}">✕</button>
        </div>`;
      list.appendChild(row);
    }
  }
  // tiles
  const todayPlan = planned.length;
  const todayTaken = planned.filter(p => logFor(p.key)?.status === 'taken').length;
  $('#tile-today').textContent = todayPlan ? `${todayTaken}/${todayPlan}` : '—';
  $('#tile-adher').textContent = adherence7() + '%';
}

function adherence7() {
  let taken = 0, total = 0;
  const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - 6); const cISO = todayISO(cutoff);
  for (const l of LOGS) {
    if (l.date < cISO) continue;
    if (l.status === 'taken') { taken++; total++; }
    else if (l.status === 'missed') { total++; }
  }
  return total ? Math.round(taken / total * 100) : 0;
}

function renderMeds() {
  const wrap = $('#medsList'); wrap.innerHTML = '';
  if (!MEDS.length) { wrap.innerHTML = `<div class="empty"><div class="big">💊</div>Пока нет лекарств.<br><span class="small">Нажмите «Добавить лекарство».</span></div>`; return; }
  for (const m of MEDS) {
    const sch = scheduleText(m.schedule);
    const el = document.createElement('div');
    el.className = 'list-item';
    el.innerHTML = `
      <div class="lead">💊</div>
      <div class="body">
        <div class="title">${esc(m.name)}</div>
        <div class="sub">${esc(m.dosage || '')}${m.dosage ? ' · ' : ''}${sch}</div>
        ${m.stock != null ? `<div class="sub small">Остаток: ${m.stock}</div>` : ''}
      </div>
      <button class="mini-btn" data-editmed="${m.id}">✎</button>`;
    wrap.appendChild(el);
  }
}
function scheduleText(s) {
  const times = s.times.map(minToHM).join(', ');
  let when = '';
  if (s.type === 'daily') when = 'ежедневно';
  else if (s.type === 'interval') when = `каждые ${s.everyN} дн.`;
  else if (s.type === 'weekdays') when = (s.days || []).map(d => WEEK[d]).join(' ');
  else if (s.type === 'cycle') when = `курс ${s.onDays}/${s.offDays}`;
  return `${when} в ${times}`;
}

function renderVitals() {
  const wrap = $('#vitalsList'); wrap.innerHTML = '';
  const sorted = [...VITALS].sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time)).slice(0, 25);
  if (!sorted.length) { wrap.innerHTML = `<div class="empty"><div class="big">📈</div>Записей пока нет.</div>`; return; }
  for (const v of sorted) {
    const t = VITAL_TYPES[v.type];
    const val = v.type === 'bp' ? `${v.values[0]}/${v.values[1]}` : v.values[0];
    const inNorm = vitalInNorm(v);
    const el = document.createElement('div');
    el.className = 'list-item';
    el.innerHTML = `
      <div class="lead">${t.icon}</div>
      <div class="body">
        <div class="title">${val} <span class="small muted">${t.unit}</span> ${inNorm === false ? '<span class="tag missed">вне нормы</span>' : ''}</div>
        <div class="sub">${t.name} · ${fmtDate(v.date)} ${v.time}</div>
      </div>
      <button class="mini-btn" data-delvital="${v.id}">🗑</button>`;
    wrap.appendChild(el);
  }
}
function vitalInNorm(v) {
  const norm = normFor(v.type);
  if (!norm) return null;
  const x = v.values[0];
  return x >= norm[0] && x <= norm[1];
}
// нормы с учётом пола (упрощённые ориентировочные диапазоны для взрослых)
function normFor(type) {
  const sex = Session.user?.sex || '';
  const base = VITAL_TYPES[type]?.norm;
  if (type === 'pulse') {
    // ЧСС покоя у женщин в среднем немного выше
    return sex === 'female' ? [60, 100] : sex === 'male' ? [55, 90] : [60, 90];
  }
  return base;
}

/* ============================================================
   6. COMBO CHART (signature) — canvas, без библиотек
   ============================================================ */
function renderStats() {
  // populate vital select
  const sel = $('#chartVital');
  const have = [...new Set(VITALS.map(v => v.type))];
  const opts = (have.length ? have : ['bp']).map(k => `<option value="${k}">${VITAL_TYPES[k].name}</option>`).join('');
  if (sel.innerHTML !== opts) sel.innerHTML = opts;
  drawCombo();
  drawAdher();
}

function drawCombo() {
  const type = $('#chartVital').value || 'bp';
  const days = +$('#chartRange').value || 14;
  const t = VITAL_TYPES[type];
  const norm = normFor(type);
  const canvas = $('#comboChart');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 320, H = 260;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);

  // date axis
  const dates = [];
  for (let i = days - 1; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); dates.push(todayISO(d)); }
  // values per date (average for the day)
  const series = dates.map(iso => {
    const recs = VITALS.filter(v => v.type === type && v.date === iso);
    if (!recs.length) return null;
    const avg = recs.reduce((s, r) => s + r.values[0], 0) / recs.length;
    return avg;
  });
  const present = series.filter(v => v != null);
  const padL = 38, padR = 14, padT = 14, padB = 30;
  const plotW = W - padL - padR, plotH = H - padT - padB;

  // y-scale
  let ymin, ymax;
  if (present.length) {
    ymin = Math.min(...present); ymax = Math.max(...present);
    if (norm) { ymin = Math.min(ymin, norm[0]); ymax = Math.max(ymax, norm[1]); }
    const padv = (ymax - ymin) * 0.15 || 5; ymin -= padv; ymax += padv;
  } else { ymin = norm ? norm[0] - 10 : 0; ymax = norm ? norm[1] + 10 : 100; }
  const x = i => padL + (dates.length === 1 ? plotW / 2 : i / (dates.length - 1) * plotW);
  const y = v => padT + plotH - (v - ymin) / (ymax - ymin) * plotH;

  // target band
  if (norm) {
    ctx.fillStyle = 'rgba(84,214,160,.14)';
    const yb1 = y(norm[1]), yb2 = y(norm[0]);
    ctx.fillRect(padL, yb1, plotW, yb2 - yb1);
  }
  // grid + y labels
  ctx.strokeStyle = 'rgba(255,255,255,.07)'; ctx.fillStyle = '#6f87ab'; ctx.font = '11px sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const val = ymin + (ymax - ymin) * i / 4; const yy = y(val);
    ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
    ctx.fillText(Math.round(val), padL - 6, yy);
  }
  // x labels (sparse, avoid overlap with last)
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const maxLabels = 6;
  const stepLbl = Math.max(1, Math.ceil(dates.length / maxLabels));
  dates.forEach((iso, i) => {
    const isLast = i === dates.length - 1;
    if ((i % stepLbl === 0 && i <= dates.length - 1 - Math.floor(stepLbl / 2)) || isLast) {
      ctx.fillText(fmtDateShort(iso), x(i), H - padB + 8);
    }
  });

  // intake / miss markers (vertical lines + bottom dots) — based on ACTUAL logs
  for (let i = 0; i < dates.length; i++) {
    const iso = dates[i];
    const dayLogs = LOGS.filter(l => l.date === iso);
    let anyTaken = dayLogs.some(l => l.status === 'taken');
    let anyMissed = dayLogs.some(l => l.status === 'missed');
    if (anyTaken || anyMissed) {
      ctx.strokeStyle = anyMissed ? 'rgba(255,127,102,.85)' : 'rgba(31,209,178,.6)';
      ctx.lineWidth = anyMissed ? 2 : 1.5; ctx.setLineDash(anyMissed ? [3, 3] : [2, 6]);
      ctx.beginPath(); ctx.moveTo(x(i), padT); ctx.lineTo(x(i), padT + plotH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = anyMissed ? '#ff7f66' : '#1fd1b2';
      ctx.beginPath(); ctx.arc(x(i), padT + plotH + 4, 3, 0, 7); ctx.fill();
    }
  }

  // value line
  ctx.strokeStyle = '#1fd1b2'; ctx.lineWidth = 2.5; ctx.lineJoin = 'round';
  ctx.beginPath(); let started = false;
  series.forEach((v, i) => { if (v == null) { started = false; return; } const xx = x(i), yy = y(v); if (!started) { ctx.moveTo(xx, yy); started = true; } else ctx.lineTo(xx, yy); });
  ctx.stroke();
  // points + dots on intake days
  series.forEach((v, i) => {
    if (v == null) return; const xx = x(i), yy = y(v);
    ctx.fillStyle = '#1fd1b2'; ctx.beginPath(); ctx.arc(xx, yy, 3.5, 0, 7); ctx.fill();
  });

  if (!present.length) {
    ctx.fillStyle = '#6f87ab'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = '13px sans-serif';
    ctx.fillText('Нет данных по показателю за период', W / 2, H / 2);
    ctx.fillText('Запишите показатели во вкладке «Показатели»', W / 2, H / 2 + 18);
  }
}

function drawAdher() {
  const canvas = $('#adherChart');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 320, H = 180;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr); ctx.clearRect(0, 0, W, H);
  // last 7 days adherence per day (from actual logs)
  const data = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i); const iso = todayISO(d);
    const dayLogs = LOGS.filter(l => l.date === iso);
    const taken = dayLogs.filter(l => l.status === 'taken').length;
    const total = dayLogs.filter(l => l.status === 'taken' || l.status === 'missed').length;
    data.push({ label: WEEK[d.getDay()], pct: total ? taken / total : 0, plan: total });
  }
  const padL = 8, padR = 8, padT = 10, padB = 22;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const bw = plotW / data.length * 0.56;
  ctx.font = '11px sans-serif'; ctx.textAlign = 'center';
  data.forEach((d, i) => {
    const cx = padL + (i + 0.5) / data.length * plotW;
    const h = d.plan ? d.pct * plotH : 0;
    // bg
    ctx.fillStyle = 'rgba(255,255,255,.06)'; rrect(ctx, cx - bw / 2, padT, bw, plotH, 5); ctx.fill();
    // value
    ctx.fillStyle = d.pct >= 0.8 ? '#54d6a0' : d.pct >= 0.5 ? '#ffc857' : '#ff7f66';
    if (d.plan) { rrect(ctx, cx - bw / 2, padT + plotH - h, bw, h, 5); ctx.fill(); }
    ctx.fillStyle = '#9fb3d1'; ctx.fillText(d.label, cx, H - 8);
  });
}
function rrect(ctx, x, y, w, h, r) { r = Math.min(r, w / 2, h / 2); ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

/* ============================================================
   7. SHEETS (add/edit forms)
   ============================================================ */
function openSheet(html) { $('#sheetBody').innerHTML = html; $('#sheetBack').classList.add('on'); $('#sheet').classList.add('on'); }
function closeSheet() { $('#sheetBack').classList.remove('on'); $('#sheet').classList.remove('on'); }
$('#sheetBack').addEventListener('click', closeSheet);

function medSheet(med) {
  const m = med || { name: '', dosage: '', form: 'таблетка', instruction: '', stock: '', schedule: { type: 'daily', times: [480], everyN: 2, days: [1, 2, 3, 4, 5], onDays: 7, offDays: 3, startDate: todayISO() } };
  const s = m.schedule;
  openSheet(`
    <h2>${med ? 'Изменить' : 'Новое'} лекарство</h2>
    <div class="field" id="m-name-f"><label>Название</label><input id="m-name" value="${esc(m.name)}" placeholder="Например, Эналаприл"><div class="field-err">Введите название</div></div>
    <div class="row2">
      <div class="field"><label>Дозировка</label><input id="m-dosage" value="${esc(m.dosage)}" placeholder="10 мг"></div>
      <div class="field"><label>Форма</label>
        <select id="m-form">${['таблетка', 'капсула', 'мл', 'капли', 'инъекция', 'др.'].map(f => `<option ${f === m.form ? 'selected' : ''}>${f}</option>`).join('')}</select>
      </div>
    </div>
    <div class="field"><label>Остаток упаковки (необязательно)</label><input id="m-stock" type="number" inputmode="numeric" value="${m.stock ?? ''}" placeholder="28"></div>
    <label>Схема приёма</label>
    <div class="chip-group" id="m-schtype">
      ${[['daily', 'Ежедневно'], ['interval', 'Через N дней'], ['weekdays', 'По дням недели'], ['cycle', 'Курс с перерывом']].map(([v, l]) => `<div class="chip ${s.type === v ? 'on' : ''}" data-sch="${v}">${l}</div>`).join('')}
    </div>
    <div id="sch-extra" style="margin-top:10px"></div>
    <label>Время приёма</label>
    <div id="m-times"></div>
    <button class="btn ghost sm" id="m-addtime" style="margin-top:8px">＋ Добавить время</button>
    <div class="field"><label>Инструкция (необязательно)</label><textarea id="m-instr" placeholder="до еды, запивать водой">${esc(m.instruction || '')}</textarea></div>
    <div style="height:10px"></div>
    <button class="btn" id="m-save">Сохранить</button>
    ${med ? '<div style="height:8px"></div><button class="btn danger" id="m-del">Удалить лекарство</button>' : ''}
    <div style="height:6px"></div>
  `);

  let times = [...s.times];
  let schType = s.type;
  const extra = { everyN: s.everyN || 2, days: [...(s.days || [1, 2, 3, 4, 5])], onDays: s.onDays || 7, offDays: s.offDays || 3 };

  function drawTimes() {
    $('#m-times').innerHTML = times.map((t, i) => `
      <div class="inline" style="margin-bottom:8px">
        <input type="time" value="${minToHM(t)}" data-tidx="${i}" style="flex:1">
        ${times.length > 1 ? `<button class="mini-btn no" data-rmtime="${i}">✕</button>` : ''}
      </div>`).join('');
  }
  function drawExtra() {
    const e = $('#sch-extra');
    if (schType === 'interval') e.innerHTML = `<div class="field"><label>Принимать каждые (дней)</label><input type="number" id="x-everyN" min="2" value="${extra.everyN}"></div>`;
    else if (schType === 'weekdays') e.innerHTML = `<label>Дни недели</label><div class="chip-group" id="x-days">${[1, 2, 3, 4, 5, 6, 0].map(d => `<div class="chip ${extra.days.includes(d) ? 'on' : ''}" data-day="${d}">${WEEK[d]}</div>`).join('')}</div>`;
    else if (schType === 'cycle') e.innerHTML = `<div class="row2"><div class="field"><label>Дней приёма</label><input type="number" id="x-on" min="1" value="${extra.onDays}"></div><div class="field"><label>Дней перерыва</label><input type="number" id="x-off" min="0" value="${extra.offDays}"></div></div>`;
    else e.innerHTML = '';
    bindExtra();
  }
  function bindExtra() {
    $('#x-everyN')?.addEventListener('input', e => extra.everyN = Math.max(2, +e.target.value || 2));
    $('#x-on')?.addEventListener('input', e => extra.onDays = Math.max(1, +e.target.value || 1));
    $('#x-off')?.addEventListener('input', e => extra.offDays = Math.max(0, +e.target.value || 0));
    $$('#x-days .chip').forEach(c => c.onclick = () => { const d = +c.dataset.day; const i = extra.days.indexOf(d); i < 0 ? extra.days.push(d) : extra.days.splice(i, 1); c.classList.toggle('on'); });
  }
  drawTimes(); drawExtra();

  $('#m-times').addEventListener('input', e => { const i = e.target.dataset.tidx; if (i != null) times[i] = hmToMin(e.target.value); });
  $('#m-times').addEventListener('click', e => { const i = e.target.dataset.rmtime; if (i != null) { times.splice(+i, 1); drawTimes(); } });
  $('#m-addtime').onclick = () => { times.push(540); drawTimes(); };
  $$('#m-schtype .chip').forEach(c => c.onclick = () => { schType = c.dataset.sch; $$('#m-schtype .chip').forEach(x => x.classList.toggle('on', x === c)); drawExtra(); });

  $('#m-save').onclick = async () => {
    const name = $('#m-name').value.trim();
    if (!name) { $('#m-name-f').classList.add('invalid'); return; }
    const schedule = { type: schType, times: [...times].sort((a, b) => a - b), startDate: s.startDate || todayISO() };
    if (schType === 'interval') schedule.everyN = extra.everyN;
    if (schType === 'weekdays') schedule.days = extra.days.length ? [...extra.days].sort() : [1, 2, 3, 4, 5];
    if (schType === 'cycle') { schedule.onDays = extra.onDays; schedule.offDays = extra.offDays; }
    const obj = {
      id: m.id || uid(), name, dosage: $('#m-dosage').value.trim(), form: $('#m-form').value,
      instruction: $('#m-instr').value.trim(), stock: $('#m-stock').value === '' ? null : +$('#m-stock').value,
      schedule, createdDate: m.createdDate || todayISO()
    };
    await idb.put('meds', obj); await loadAll();
    closeSheet(); renderMeds(); renderToday(); scheduleNotifications();
    toast(med ? 'Лекарство обновлено' : 'Лекарство добавлено');
  };
  $('#m-del') && ($('#m-del').onclick = async () => {
    if (!confirm('Удалить лекарство и его расписание?')) return;
    await idb.del('meds', m.id); await loadAll(); closeSheet(); renderMeds(); renderToday(); scheduleNotifications(); toast('Удалено');
  });
}

function vitalSheet() {
  const opts = Object.entries(VITAL_TYPES).map(([k, t]) => `<option value="${k}">${t.icon} ${t.name}</option>`).join('');
  const now = new Date();
  openSheet(`
    <h2>Записать показатель</h2>
    <div class="field"><label>Тип</label><select id="v-type">${opts}</select></div>
    <div id="v-fields"></div>
    <div class="row2">
      <div class="field"><label>Дата</label><input id="v-date" type="date" value="${todayISO()}"></div>
      <div class="field"><label>Время</label><input id="v-time" type="time" value="${pad(now.getHours())}:${pad(now.getMinutes())}"></div>
    </div>
    <div class="field"><label>Заметка (необязательно)</label><input id="v-note" placeholder="после прогулки"></div>
    <div style="height:10px"></div>
    <button class="btn coral" id="v-save">Сохранить запись</button>
    <div style="height:6px"></div>
  `);
  function drawFields() {
    const t = VITAL_TYPES[$('#v-type').value];
    $('#v-fields').innerHTML = t.fields.length === 2
      ? `<div class="row2"><div class="field"><label>${t.fields[0]}</label><input id="v0" type="number" inputmode="decimal" step="0.1"></div><div class="field"><label>${t.fields[1]}</label><input id="v1" type="number" inputmode="decimal" step="0.1"></div></div>`
      : `<div class="field"><label>${t.fields[0]}, ${t.unit}</label><input id="v0" type="number" inputmode="decimal" step="0.1"></div>`;
  }
  drawFields();
  $('#v-type').onchange = drawFields;
  $('#v-save').onclick = async () => {
    const type = $('#v-type').value, t = VITAL_TYPES[type];
    const v0 = parseFloat($('#v0').value);
    if (isNaN(v0)) { toast('Введите значение'); return; }
    const values = [v0];
    if (t.fields.length === 2) { const v1 = parseFloat($('#v1').value); if (isNaN(v1)) { toast('Введите оба значения'); return; } values.push(v1); }
    const obj = { id: uid(), type, values, date: $('#v-date').value, time: $('#v-time').value, note: $('#v-note').value.trim() };
    await idb.put('vitals', obj); await loadAll(); closeSheet(); renderVitals(); renderStats();
    toast('Показатель записан');
  };
}

/* ============================================================
   8. NOTIFICATIONS — таймеры на сегодняшние приёмы
   ============================================================ */
let notifTimers = [];
function clearNotifTimers() { notifTimers.forEach(clearTimeout); notifTimers = []; }
async function scheduleNotifications() {
  clearNotifTimers();
  $('#notifBanner').style.display = (SETTINGS.notif && Notification.permission === 'granted') ? 'none' : (Notification.permission === 'denied' ? 'none' : 'flex');
  $('#tg-notif').classList.toggle('on', SETTINGS.notif && Notification.permission === 'granted');
  if (!SETTINGS.notif || Notification.permission !== 'granted') return;
  const dISO = todayISO();
  const planned = plannedDoses(MEDS, dISO);
  for (const p of planned) {
    if (logFor(p.key)) continue;             // уже отмечено
    const delay = (p.time - nowMin()) * 60000 - new Date().getSeconds() * 1000;
    if (delay <= 0 || delay > 86400000) continue;
    const med = MEDS.find(m => m.id === p.medId);
    const id = setTimeout(() => fireNotif(med, p), delay);
    notifTimers.push(id);
  }
}
function fireNotif(med, p) {
  const body = `${med.name}${med.dosage ? ', ' + med.dosage : ''} — пора принять (${minToHM(p.time)})`;
  const opts = { body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: p.key, vibrate: SETTINGS.sound ? [200, 100, 200] : undefined, requireInteraction: true };
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.ready.then(reg => reg.showNotification('Приём лекарства', opts));
  } else if (Notification.permission === 'granted') {
    new Notification('Приём лекарства', opts);
  }
}
async function requestNotif() {
  if (!('Notification' in window)) { toast('Уведомления не поддерживаются'); return; }
  const perm = await Notification.requestPermission();
  if (perm === 'granted') { SETTINGS.notif = true; await saveSettings(); scheduleNotifications(); toast('Уведомления включены'); }
  else toast('Уведомления отклонены в браузере');
}
async function saveSettings() { await idb.put('meta', { k: 'settings', v: SETTINGS }); }

/* ============================================================
   9. REPORT — формирование и отправка
   ============================================================ */
function gatherReport(from, to) {
  const meds = MEDS;
  const intake = [];
  const seen = new Set();
  // 1) фактические логи за период (приоритет — реальные события)
  for (const lg of LOGS) {
    if (lg.date < from || lg.date > to) continue;
    const parts = lg.key.split('_');           // dateISO_medId_time
    const medId = parts[1], tmin = +parts[2];
    const med = meds.find(m => m.id === medId);
    intake.push({ date: lg.date, time: minToHM(tmin || 0), med: med?.name || '—', dosage: med?.dosage || '', status: lg.status });
    seen.add(lg.key);
  }
  // 2) плановые приёмы (для будущих/сегодня без отметки) — чтобы показать пропуски и план
  let d = new Date(from + 'T00:00'); const end = new Date(to + 'T00:00');
  while (d <= end) {
    const iso = todayISO(d);
    for (const p of plannedDoses(meds, iso)) {
      if (seen.has(p.key)) continue;
      const med = meds.find(m => m.id === p.medId);
      const status = iso < todayISO() ? 'missed' : 'planned';
      intake.push({ date: iso, time: minToHM(p.time), med: med?.name || '—', dosage: med?.dosage || '', status });
    }
    d.setDate(d.getDate() + 1);
  }
  intake.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const vit = VITALS.filter(v => v.date >= from && v.date <= to).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const total = intake.filter(i => i.status !== 'planned').length;
  const taken = intake.filter(i => i.status === 'taken').length;
  const adher = total ? Math.round(taken / total * 100) : 0;
  return { from, to, intake, vit, adher, taken, total, user: Session.user };
}

function reportText(r) {
  const L = [];
  L.push('МЕДТРЕКЕР — ОТЧЁТ ДЛЯ ВРАЧА');
  L.push('Пациент: ' + (r.user?.name || '—'));
  L.push('Пол: ' + (SEX_LABEL[r.user?.sex || ''] || 'не указан'));
  L.push(`Период: ${fmtDate(r.from)} — ${fmtDate(r.to)}`);
  L.push(`Приверженность лечению: ${r.adher}% (принято ${r.taken} из ${r.total})`);
  L.push('');
  L.push('ПРИЁМ ЛЕКАРСТВ');
  const stMap = { taken: 'принято', missed: 'пропущено', planned: 'запланировано' };
  if (!r.intake.length) L.push('  нет данных');
  else r.intake.forEach(i => L.push(`  ${fmtDate(i.date)} ${i.time}  ${i.med}${i.dosage ? ' (' + i.dosage + ')' : ''} — ${stMap[i.status]}`));
  L.push('');
  L.push('ЖИЗНЕННЫЕ ПОКАЗАТЕЛИ');
  if (!r.vit.length) L.push('  нет данных');
  else r.vit.forEach(v => { const t = VITAL_TYPES[v.type]; const val = v.type === 'bp' ? v.values[0] + '/' + v.values[1] : v.values[0]; L.push(`  ${fmtDate(v.date)} ${v.time}  ${t.name}: ${val} ${t.unit}${v.note ? ' — ' + v.note : ''}`); });
  L.push('');
  L.push('Сформировано в приложении МедТрекер. Не является медицинским заключением.');
  return L.join('\n');
}

function reportHTML(r) {
  const stMap = { taken: '<b style="color:#1a8">принято</b>', missed: '<b style="color:#c44">пропущено</b>', planned: '<span style="color:#888">запланировано</span>' };
  const rows = r.intake.map(i => `<tr><td>${fmtDate(i.date)}</td><td>${i.time}</td><td>${esc(i.med)}</td><td>${esc(i.dosage)}</td><td>${stMap[i.status]}</td></tr>`).join('');
  const vrows = r.vit.map(v => { const t = VITAL_TYPES[v.type]; const val = v.type === 'bp' ? v.values[0] + '/' + v.values[1] : v.values[0]; return `<tr><td>${fmtDate(v.date)}</td><td>${v.time}</td><td>${t.name}</td><td>${val} ${t.unit}</td><td>${esc(v.note || '')}</td></tr>`; }).join('');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Отчёт МедТрекер</title>
  <style>body{font-family:Arial,sans-serif;color:#16263d;max-width:760px;margin:24px auto;padding:0 16px}
  h1{font-size:20px}h2{font-size:15px;margin-top:24px;border-bottom:2px solid #1fd1b2;padding-bottom:4px}
  table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px}
  th,td{border:1px solid #cbd6e6;padding:6px 8px;text-align:left}th{background:#eef4fb}
  .kpi{display:inline-block;background:#eafaf6;border:1px solid #bfe9df;border-radius:10px;padding:10px 16px;font-size:15px;margin:8px 0}
  .muted{color:#6f87ab;font-size:12px}</style></head><body>
  <h1>МедТрекер — отчёт для врача</h1>
  <div class="muted">Пациент: <b>${esc(r.user?.name || '—')}</b> · Пол: ${SEX_LABEL[r.user?.sex || ''] || 'не указан'} · Период: ${fmtDate(r.from)} — ${fmtDate(r.to)}</div>
  <div class="kpi">Приверженность лечению: <b>${r.adher}%</b> &nbsp;(принято ${r.taken} из ${r.total})</div>
  <h2>Приём лекарств</h2>
  <table><thead><tr><th>Дата</th><th>Время</th><th>Препарат</th><th>Дозировка</th><th>Статус</th></tr></thead><tbody>${rows || '<tr><td colspan=5>нет данных</td></tr>'}</tbody></table>
  <h2>Жизненные показатели</h2>
  <table><thead><tr><th>Дата</th><th>Время</th><th>Показатель</th><th>Значение</th><th>Заметка</th></tr></thead><tbody>${vrows || '<tr><td colspan=5>нет данных</td></tr>'}</tbody></table>
  <p class="muted" style="margin-top:24px">Сформировано в приложении МедТрекер. Не является медицинским заключением.</p>
  </body></html>`;
}

function sendReportEmail() {
  const from = $('#repFrom').value, to = $('#repTo').value, email = $('#repEmail').value.trim();
  if (!from || !to) { toast('Укажите период'); return; }
  if (!validEmail(email)) { $('#sendReport').closest('.card').querySelector('.field').classList.add('invalid'); toast('Введите email врача'); return; }
  const r = gatherReport(from, to);
  const subject = `Отчёт МедТрекер — ${r.user?.name || 'пациент'} (${fmtDate(from)}–${fmtDate(to)})`;
  const body = reportText(r);
  // mailto имеет лимит длины — обрежем при необходимости и приложим файл
  const mailto = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.slice(0, 1500))}`;
  // также сохраним полный HTML-файл, чтобы прикрепить
  downloadReportFile(r);
  location.href = mailto;
  toast('Открываю почту. Отчёт-файл скачан — прикрепите его к письму.');
}
function downloadReportFile(r) {
  const blob = new Blob([reportHTML(r)], { type: 'text/html;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = `medtracker_report_${r.from}_${r.to}.html`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ============================================================
   10. NAV + EVENTS
   ============================================================ */
function go(page) {
  $$('.page').forEach(p => p.classList.toggle('on', p.id === 'page-' + page));
  $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.page === page));
  if (page === 'today') renderToday();
  if (page === 'meds') renderMeds();
  if (page === 'vitals') renderVitals();
  if (page === 'stats') renderStats();
  if (page === 'settings') renderSettings();
  if (page === 'report') { if (!$('#repFrom').value) { const d = new Date(); d.setDate(d.getDate() - 14); $('#repFrom').value = todayISO(d); $('#repTo').value = todayISO(); } }
  window.scrollTo(0, 0);
}
function renderSettings() {
  const u = Session.user; $('#set-name').textContent = u?.name || '—'; $('#set-email').textContent = u?.email || '—';
  const sex = u?.sex || '';
  $$('#set-sex .chip').forEach(c => c.classList.toggle('on', c.dataset.sex === sex));
  $('#tg-notif').classList.toggle('on', SETTINGS.notif && Notification.permission === 'granted');
  $('#tg-sound').classList.toggle('on', SETTINGS.sound);
}
const SEX_LABEL = { female: 'женский', male: 'мужской', '': 'не указан' };
async function setSex(sex) {
  const u = Session.user || {}; u.sex = sex; Session.set(u);
  // обновляем сохранённый аккаунт
  if (u.email) {
    const accounts = JSON.parse(localStorage.getItem('mt_accounts') || '{}');
    if (accounts[u.email]) { accounts[u.email].sex = sex; localStorage.setItem('mt_accounts', JSON.stringify(accounts)); }
  }
  renderSettings();
  toast('Пол сохранён: ' + SEX_LABEL[sex]);
}
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function bindEvents() {
  $$('.tab').forEach(t => t.onclick = () => go(t.dataset.page));
  $('#goSettings').onclick = () => go('settings');

  // today actions
  $('#todayList').addEventListener('click', async e => {
    const take = e.target.dataset.take, skip = e.target.dataset.skip;
    if (take) { await idb.put('logs', { id: uid(), key: take, status: 'taken', date: take.split('_')[0], ts: Date.now() }); }
    if (skip) { await idb.put('logs', { id: uid(), key: skip, status: 'missed', date: skip.split('_')[0], ts: Date.now() }); }
    if (take || skip) {
      // decrement stock on take
      if (take) { const medId = take.split('_')[1]; const m = MEDS.find(x => x.id === medId); if (m && m.stock != null && m.stock > 0) { m.stock--; await idb.put('meds', m); } }
      await loadAll(); renderToday(); scheduleNotifications();
      toast(take ? 'Отмечено: принято' : 'Отмечено: пропуск');
    }
  });

  $('#addMedBtn').onclick = () => medSheet(null);
  $('#medsList').addEventListener('click', e => { const id = e.target.dataset.editmed; if (id) medSheet(MEDS.find(m => m.id === id)); });
  $('#addVitalBtn').onclick = vitalSheet;
  $('#vitalsList').addEventListener('click', async e => { const id = e.target.dataset.delvital; if (id && confirm('Удалить запись?')) { await idb.del('vitals', id); await loadAll(); renderVitals(); renderStats(); toast('Удалено'); } });

  $('#chartVital').onchange = drawCombo; $('#chartRange').onchange = drawCombo;

  // report
  $('#sendReport').onclick = sendReportEmail;
  $('#downloadReport').onclick = () => { const f = $('#repFrom').value, t = $('#repTo').value; if (!f || !t) return toast('Укажите период'); downloadReportFile(gatherReport(f, t)); toast('Отчёт скачан'); };
  $('#previewReport').onclick = () => { const f = $('#repFrom').value, t = $('#repTo').value; if (!f || !t) return toast('Укажите период'); const w = window.open('', '_blank'); w.document.write(reportHTML(gatherReport(f, t))); w.document.close(); };

  // notifications
  $('#enableNotif').onclick = requestNotif;
  $('#tg-notif').onclick = async () => { if (SETTINGS.notif) { SETTINGS.notif = false; await saveSettings(); scheduleNotifications(); renderSettings(); } else requestNotif(); };
  $('#tg-sound').onclick = async () => { SETTINGS.sound = !SETTINGS.sound; await saveSettings(); renderSettings(); };
  $$('#set-sex .chip').forEach(c => c.onclick = () => setSex(c.dataset.sex));

  // data
  $('#exportData').onclick = async () => {
    const data = { meds: MEDS, logs: LOGS, vitals: VITALS, settings: SETTINGS, exported: new Date().toISOString() };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'medtracker_backup.json'; a.click();
  };
  $('#importData').onclick = () => $('#importFile').click();
  $('#importFile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      for (const m of data.meds || []) await idb.put('meds', m);
      for (const l of data.logs || []) await idb.put('logs', l);
      for (const v of data.vitals || []) await idb.put('vitals', v);
      if (data.settings) { SETTINGS = { ...SETTINGS, ...data.settings }; await saveSettings(); }
      await loadAll(); go('today'); toast('Данные импортированы');
    } catch { toast('Не удалось прочитать файл'); }
  };
  $('#wipeData').onclick = async () => {
    if (!confirm('Удалить ВСЕ данные о лекарствах, приёмах и показателях? Действие необратимо.')) return;
    await Promise.all([idb.clear('meds'), idb.clear('logs'), idb.clear('vitals')]);
    await loadAll(); go('today'); toast('Данные удалены');
  };
  $('#logout').onclick = () => { Session.clear(); location.reload(); };

  // online/offline
  const updNet = () => { $('#offlineBanner').style.display = navigator.onLine ? 'none' : 'flex'; };
  window.addEventListener('online', updNet); window.addEventListener('offline', updNet); updNet();

  window.addEventListener('resize', () => { if ($('#page-stats').classList.contains('on')) renderStats(); });
}

/* ============================================================
   11. AUTH UI
   ============================================================ */
function bindAuth() {
  let mode = 'login';
  let sex = '';
  $$('#a-sex .chip').forEach(c => c.onclick = () => {
    sex = c.dataset.sex;
    $$('#a-sex .chip').forEach(x => x.classList.toggle('on', x === c));
  });
  $$('#authSeg button').forEach(b => b.onclick = () => {
    mode = b.dataset.mode; $$('#authSeg button').forEach(x => x.classList.toggle('on', x === b));
    $('#f-name').style.display = mode === 'register' ? 'block' : 'none';
    $('#f-sex').style.display = mode === 'register' ? 'block' : 'none';
    $('#authSubmit').textContent = mode === 'register' ? 'Создать аккаунт' : 'Войти';
    $('#a-pass').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  });
  $('#authSubmit').onclick = async () => {
    const email = $('#a-email').value.trim().toLowerCase();
    const pass = $('#a-pass').value;
    const name = $('#a-name').value.trim();
    let ok = true;
    $('#f-email').classList.toggle('invalid', !validEmail(email)); if (!validEmail(email)) ok = false;
    $('#f-pass').classList.toggle('invalid', pass.length < 6); if (pass.length < 6) ok = false;
    if (mode === 'register') { $('#f-name').classList.toggle('invalid', !name); if (!name) ok = false; }
    if (!ok) return;
    const accounts = JSON.parse(localStorage.getItem('mt_accounts') || '{}');
    const ph = await hash(pass);
    if (mode === 'register') {
      if (accounts[email]) { toast('Аккаунт уже существует — войдите'); return; }
      accounts[email] = { name, email, ph, sex };
      localStorage.setItem('mt_accounts', JSON.stringify(accounts));
      Session.set({ name, email, sex });
      toast('Аккаунт создан');
    } else {
      const acc = accounts[email];
      if (!acc || acc.ph !== ph) { toast('Неверный email или пароль'); $('#f-pass').classList.add('invalid'); return; }
      Session.set({ name: acc.name, email: acc.email, sex: acc.sex || '' });
    }
    enterApp();
  };
}

/* ============================================================
   12. BOOT
   ============================================================ */
async function enterApp() {
  $('#auth').hidden = true; $('#app').hidden = false;
  await loadAll();
  go('today');
  scheduleNotifications();
  // периодически пересобираем уведомления (на случай долгого открытого приложения)
  setInterval(() => { if (SETTINGS.notif) scheduleNotifications(); renderToday(); }, 60000);
}

let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredPrompt = e; $('#installBtn').style.display = 'grid'; });
function bindInstall() {
  $('#installBtn').onclick = async () => { if (!deferredPrompt) { toast('Откройте меню браузера → «Установить приложение»'); return; } deferredPrompt.prompt(); await deferredPrompt.userChoice; deferredPrompt = null; $('#installBtn').style.display = 'none'; };
}

async function boot() {
  await openDB();
  bindAuth(); bindEvents(); bindInstall();
  if (Session.user) enterApp(); else { $('#auth').hidden = false; }
  if ('serviceWorker' in navigator) {
    try { await navigator.serviceWorker.register('sw.js'); } catch (e) { console.warn('SW reg failed', e); }
  }
}
boot();
