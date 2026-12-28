require('dotenv').config();

const fs = require('fs');
const path = require('path');
const http = require('http');
const { Telegraf, Markup } = require('telegraf');
const cron = require('node-cron');

const TOKEN = (process.env.BOT_TOKEN || '').trim();
if (!TOKEN) {
  console.error('Missing BOT_TOKEN');
  process.exit(1);
}

const rawAllowed = (process.env.ALLOWED_USER_ID || '').trim();
const ALLOWED = rawAllowed ? Number(rawAllowed) : null;
const HAS_ALLOWED =
  typeof ALLOWED === 'number' && Number.isInteger(ALLOWED) && ALLOWED > 0;
if (!HAS_ALLOWED) {
  console.warn('WARN: ALLOWED_USER_ID is not set; bot is not locked to a single user.');
}

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const SUPABASE_TABLE = (process.env.SUPABASE_TABLE || 'bot_state').trim();
const SUPABASE_ROW_ID = (process.env.SUPABASE_ROW_ID || 'chitieubot').trim();
const HAS_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);

const DATA_FILE = path.join(__dirname, 'data.json');
const TELEGRAM_MSG_LIMIT = 3900;
const PENDING_TTL_MS = 3 * 60 * 1000;
const TZ = 'Asia/Ho_Chi_Minh';

const pending = new Map();
const pendingRestore = new Map();
const bot = new Telegraf(TOKEN);

// ===== THOI GIAN VN =====

function vnParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  return {
    year: Number(parts.find((p) => p.type === 'year')?.value),
    month: Number(parts.find((p) => p.type === 'month')?.value),
    day: Number(parts.find((p) => p.type === 'day')?.value)
  };
}

function todayVN() {
  const { year, month, day } = vnParts();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function currentMonthVN() {
  return todayVN().slice(0, 7);
}

// ===== DU LIEU (CACHE + SUPABASE QUEUE) =====

const emptyData = () => ({ debts: [], investments: [] });

const normalizeData = (parsed) => ({
  debts: Array.isArray(parsed?.debts) ? parsed.debts : [],
  investments: Array.isArray(parsed?.investments) ? parsed.investments : []
});

let memoryCache = emptyData();
let cacheLoaded = false;
let supabaseQueue = Promise.resolve();

const writeLocalCache = (d) => {
  const tmpFile = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(d, null, 2), 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
};

const readLocalCache = () => {
  if (!fs.existsSync(DATA_FILE)) {
    const initial = emptyData();
    try {
      writeLocalCache(initial);
    } catch (e) {
      console.error('Initial save error:', e.message || e);
    }
    return initial;
  }

  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return normalizeData(JSON.parse(raw));
  } catch (e) {
    console.error('load() JSON parse/read error:', e.message || e);
    try {
      const corruptPath = path.join(__dirname, `data.corrupt.${Date.now()}.json`);
      fs.copyFileSync(DATA_FILE, corruptPath);
    } catch (_) {}
    return emptyData();
  }
};

const supabaseHeaders = () => ({
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  'Content-Type': 'application/json'
});

async function fetchSupabaseState() {
  const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(
    SUPABASE_TABLE
  )}?id=eq.${encodeURIComponent(SUPABASE_ROW_ID)}&select=data`;

  const res = await fetch(url, { headers: supabaseHeaders() });
  if (!res.ok) {
    throw new Error(`Supabase GET ${res.status}: ${await res.text()}`);
  }
  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return normalizeData(rows[0].data);
}

async function pushSupabaseState(d) {
  const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(
    SUPABASE_TABLE
  )}?on_conflict=id`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...supabaseHeaders(),
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify([
      {
        id: SUPABASE_ROW_ID,
        data: d,
        updated_at: new Date().toISOString()
      }
    ])
  });

  if (!res.ok) {
    throw new Error(`Supabase UPSERT ${res.status}: ${await res.text()}`);
  }
}

function enqueueSupabasePush(d) {
  if (!HAS_SUPABASE) return Promise.resolve();
  const snapshot = JSON.parse(JSON.stringify(d));
  supabaseQueue = supabaseQueue
    .catch(() => {})
    .then(() => pushSupabaseState(snapshot))
    .catch((e) => console.error('Supabase save error:', e.message || e));
  return supabaseQueue;
}

async function syncFromSupabase() {
  if (!HAS_SUPABASE) {
    memoryCache = readLocalCache();
    cacheLoaded = true;
    return memoryCache;
  }

  try {
    const remote = await fetchSupabaseState();
    if (remote) {
      memoryCache = remote;
      cacheLoaded = true;
      try {
        writeLocalCache(remote);
      } catch (_) {}
      return memoryCache;
    }

    const local = readLocalCache();
    await enqueueSupabasePush(local);
    memoryCache = local;
    cacheLoaded = true;
    return memoryCache;
  } catch (e) {
    console.error('Supabase sync error:', e.message || e);
    if (!cacheLoaded) {
      memoryCache = readLocalCache();
      cacheLoaded = true;
    }
    return memoryCache;
  }
}

const load = () => {
  if (!cacheLoaded) {
    memoryCache = readLocalCache();
    cacheLoaded = true;
  }
  return memoryCache;
};

async function saveAndSync(d) {
  const clean = normalizeData(d);
  memoryCache = clean;
  cacheLoaded = true;
  try {
    writeLocalCache(clean);
  } catch (e) {
    console.error('Local cache save error:', e.message || e);
  }
  await enqueueSupabasePush(clean);
}

const save = (d) => {
  void saveAndSync(d);
};

// ===== TIEN & NGAY =====

const money = (n) => `${Number(n || 0).toLocaleString('vi-VN')}đ`;

const ack = async (ctx) => {
  try {
    await ctx.answerCbQuery();
  } catch (_) {}
};

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const sendHtml = (ctx, html, extra = {}) =>
  ctx.reply(html, { parse_mode: 'HTML', ...extra });

const block = (title, rows) => {
  const body = rows.length ? rows.join('\n') : '<i>Trống</i>';
  return `${title}\n<blockquote>${body}</blockquote>`;
};

async function replyLongHtml(ctx, html, extra = {}) {
  const content = html || '<i>Trống</i>';
  if (content.length <= TELEGRAM_MSG_LIMIT) {
    return sendHtml(ctx, content, extra);
  }

  const lines = content.split('\n');
  const chunks = [];
  let buf = '';

  for (const line of lines) {
    const candidate = buf ? `${buf}\n${line}` : line;
    if (candidate.length > TELEGRAM_MSG_LIMIT) {
      if (buf) chunks.push(buf);
      buf = line.slice(0, TELEGRAM_MSG_LIMIT);
    } else {
      buf = candidate;
    }
  }
  if (buf) chunks.push(buf);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await sendHtml(ctx, chunks[i], isLast ? extra : {});
  }
}

function amt(t) {
  if (t === undefined || t === null) return null;
  const s = String(t).trim().toLowerCase();
  if (!s) return null;

  // 1tr5 -> 1.500.000; 1tr05 -> 1.050.000; 1tr250 -> 1.250.000
  let m = s.match(/^(\d+)tr(\d{1,3})$/);
  if (m) {
    const frac = Number(m[2].padEnd(3, '0'));
    return Number(m[1]) * 1000000 + frac * 1000;
  }

  m = s.match(/^(\d+(?:[.,]\d+)?)tr$/);
  if (m) return Math.round(Number(m[1].replace(',', '.')) * 1000000);

  m = s.match(/^(\d+(?:[.,]\d+)?)k$/);
  if (m) return Math.round(Number(m[1].replace(',', '.')) * 1000);

  const plain = s.replace(/[.,\s]/g, '');
  return /^\d+$/.test(plain) && Number(plain) > 0 ? Number(plain) : null;
}

function dateVN(s) {
  if (!s) return null;
  const p = String(s).trim().replace(/\\/g, '/').split('/');
  if (p.length < 2 || p.length > 3) return null;

  const day = Number(p[0]);
  const month = Number(p[1]);
  const vnNow = vnParts();
  let year = p[2] ? Number(p[2]) : vnNow.year;
  if (year < 100) year += 2000;

  if (!Number.isInteger(day) || !Number.isInteger(month) || !Number.isInteger(year)) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1) return null;

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  if (!p[2] && month < vnNow.month) year += 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const fmtDate = (iso) => (iso ? iso.split('-').reverse().join('/') : 'Khong han');

const toTimestamp = (iso) => {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ts = new Date(`${iso}T00:00:00+07:00`).getTime();
  return Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
};

const diffDays = (iso) => {
  if (!iso) return null;
  const todayTs = new Date(`${todayVN()}T00:00:00+07:00`).getTime();
  const targetTs = new Date(`${iso}T00:00:00+07:00`).getTime();
  return Math.round((targetTs - todayTs) / 864e5);
};

const tag = (n) =>
  n === null ? '' : n < 0 ? `Tre ${-n}n` : n === 0 ? 'Hom nay' : `Con ${n}n`;

// ===== PENDING TTL =====

function setPending(userId, mode) {
  pending.set(userId, { mode, expiresAt: Date.now() + PENDING_TTL_MS });
}

function consumePending(userId) {
  const entry = pending.get(userId);
  pending.delete(userId);
  if (!entry || Date.now() > entry.expiresAt) return null;
  return entry.mode;
}

// ===== MENU =====

const menuKb = () =>
  Markup.inlineKeyboard([
    [Markup.button.callback('Tong hop', 'tong'), Markup.button.callback('Lich', 'lich')],
    [Markup.button.callback('No', 'ask_no'), Markup.button.callback('Thieu', 'ask_thieu')],
    [Markup.button.callback('Von', 'ask_von'), Markup.button.callback('Chot', 'pick_settle')],
    [Markup.button.callback('Lai thang', 'lai'), Markup.button.callback('Lich su', 'lichsu')],
    [Markup.button.callback('Xoa nhanh', 'pick_del'), Markup.button.callback('Backup', 'backup')]
  ]);

// ===== THEM / SUA / TIM DU LIEU =====

async function addDebt(type, raw) {
  const tok = raw.trim().split(/\s+/);
  const i = tok.findIndex((x) => amt(x) !== null);
  if (i <= 0) return null;

  const amount = amt(tok[i]);
  if (!amount) return null;

  const d = load();
  const item = {
    id: d.debts.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1,
    type,
    person: tok.slice(0, i).join(' '),
    amount,
    dueDate: dateVN(tok[i + 1]),
    createdDate: todayVN(),
    status: 'open'
  };

  d.debts.push(item);
  await saveAndSync(d);
  return item;
}

async function addInv(raw) {
  const tok = raw.trim().split(/\s+/);
  const i = tok.findIndex((x) => amt(x) !== null);
  if (i <= 0) return null;

  const capital = amt(tok[i]);
  const profit = amt(tok[i + 1]);
  const collectDate = dateVN(tok[i + 2]);
  if (!capital || profit === null || !collectDate) return null;

  const d = load();
  const item = {
    id: d.investments.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1,
    item: tok.slice(0, i).join(' '),
    capital,
    profit,
    collectDate,
    partner: tok.slice(i + 3).join(' ') || 'Tu co',
    investedDate: todayVN(),
    status: 'active'
  };

  d.investments.push(item);
  await saveAndSync(d);
  return item;
}

async function editRecord(kind, id, field, rawValue) {
  const d = load();
  const f = field.toLowerCase();

  if (kind === 'no') {
    const x = d.debts.find((i) => Number(i.id) === id);
    if (!x) return { ok: false, msg: `Khong tim thay no #${id}` };
    if (f === 'ten' || f === 'nguon') {
      if (!rawValue) return { ok: false, msg: 'Thieu ten moi' };
      x.person = rawValue;
    } else if (f === 'tien') {
      const v = amt(rawValue);
      if (!v) return { ok: false, msg: 'So tien khong hop le' };
      x.amount = v;
    } else if (f === 'ngay' || f === 'han') {
      const iso = dateVN(rawValue);
      if (!iso) return { ok: false, msg: 'Ngay khong hop le (dd/mm)' };
      x.dueDate = iso;
    } else {
      return { ok: false, msg: 'Truong hop le: ten | tien | ngay' };
    }
    await saveAndSync(d);
    return { ok: true, msg: `Da sua no #${id}` };
  }

  const x = d.investments.find((i) => Number(i.id) === id);
  if (!x) return { ok: false, msg: `Khong tim thay von #${id}` };
  if (f === 'ten' || f === 'mon') {
    if (!rawValue) return { ok: false, msg: 'Thieu ten moi' };
    x.item = rawValue;
  } else if (f === 'von') {
    const v = amt(rawValue);
    if (!v) return { ok: false, msg: 'Von khong hop le' };
    x.capital = v;
  } else if (f === 'loi') {
    const v = amt(rawValue);
    if (v === null) return { ok: false, msg: 'Loi khong hop le' };
    x.profit = v;
  } else if (f === 'ngay' || f === 'thu') {
    const iso = dateVN(rawValue);
    if (!iso) return { ok: false, msg: 'Ngay thu khong hop le (dd/mm)' };
    x.collectDate = iso;
  } else {
    return { ok: false, msg: 'Truong hop le: ten | von | loi | ngay' };
  }
  await saveAndSync(d);
  return { ok: true, msg: `Da sua von #${id}` };
}

function searchTextHtml(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 'Nhap tu khoa: <code>/tim ten_hoac_id</code>';

  const d = load();
  const idMatch = q.replace(/^#/, '');
  const isId = /^\d+$/.test(idMatch);

  const debts = d.debts.filter((x) =>
    isId
      ? String(x.id) === idMatch
      : String(x.person || '').toLowerCase().includes(q)
  );
  const invs = d.investments.filter((x) =>
    isId
      ? String(x.id) === idMatch
      : String(x.item || '').toLowerCase().includes(q)
  );

  const dRows = debts.map(
    (x) =>
      `#${x.id} [${x.type === 'owe' ? 'Nợ' : 'Thiếu'}/${x.status}] <b>${esc(x.person)}</b> · <code>${money(x.amount)}</code> · <i>${fmtDate(x.dueDate)}</i>`
  );
  const iRows = invs.map(
    (x) =>
      `#${x.id} [${x.status}] <b>${esc(x.item)}</b> · vốn <code>${money(x.capital)}</code> · lời <code>${money(x.profit)}</code> · <i>${fmtDate(x.collectDate)}</i>`
  );

  return [
    `<b>🔎 KẾT QUẢ TÌM: ${esc(query)}</b>`,
    block('Nợ / Thiếu', dRows),
    block('Vốn', iRows)
  ].join('\n\n');
}

// ===== BAO CAO & LICH =====

function collectedProfitStats(month = currentMonthVN()) {
  const d = load();
  const collected = d.investments.filter((x) => x.status === 'collected');
  const monthItems = collected.filter((x) =>
    String(x.collectedDate || x.collectDate || '').startsWith(month)
  );
  const monthProfit = monthItems.reduce((a, b) => a + Number(b.profit || 0), 0);
  const allProfit = collected.reduce((a, b) => a + Number(b.profit || 0), 0);
  return { month, count: monthItems.length, monthProfit, allProfit };
}

function summaryTextHtml() {
  const d = load();
  const owe = d.debts.filter((x) => x.type === 'owe' && x.status === 'open');
  const rec = d.debts.filter((x) => x.type === 'receivable' && x.status === 'open');
  const inv = d.investments.filter((x) => x.status === 'active');

  const sOwe = owe.reduce((a, b) => a + Number(b.amount || 0), 0);
  const sRec = rec.reduce((a, b) => a + Number(b.amount || 0), 0);
  const sCap = inv.reduce((a, b) => a + Number(b.capital || 0), 0);
  const sPro = inv.reduce((a, b) => a + Number(b.profit || 0), 0);
  const netCash = sRec - sOwe;

  const ym = currentMonthVN();
  const pStats = collectedProfitStats(ym);

  const oweRows = owe.map(
    (x) =>
      `#${x.id} <b>${esc(x.person)}</b> · <code>${money(x.amount)}</code> · <i>${fmtDate(x.dueDate)}</i>`
  );
  const recRows = rec.map(
    (x) =>
      `#${x.id} <b>${esc(x.person)}</b> · <code>${money(x.amount)}</code> · <i>${fmtDate(x.dueDate)}</i>`
  );
  const invRows = inv.map(
    (x) =>
      `#${x.id} <b>${esc(x.item)}</b> · vốn <code>${money(x.capital)}</code> · lời <code>${money(x.profit)}</code> · thu <i>${fmtDate(x.collectDate)}</i>`
  );

  return [
    '<b>📊 TỔNG HỢP TÀI CHÍNH</b>',
    block(`🔴 <b>Nợ phải trả</b> — <code>${money(sOwe)}</code>`, oweRows),
    block(`🟢 <b>Tiền thiếu</b> — <code>${money(sRec)}</code>`, recRows),
    block(`💼 <b>Vốn chưa thu lại</b> — <code>${money(sCap)}</code>`, invRows),
    `⏳ <b>Lời dự kiến (đang chạy):</b> <code>${money(sPro)}</code>`,
    `📈 <b>Lời đã thu (${esc(ym)}):</b> <code>${money(pStats.monthProfit)}</code> <i>(${pStats.count} đơn · tổng ${money(pStats.allProfit)})</i>`,
    `💰 <b>Dòng tiền ròng (thiếu - nợ):</b> <code>${money(netCash)}</code>`
  ].join('\n\n');
}

function monthReportHtml(month = currentMonthVN()) {
  const d = load();
  const match = (iso) => String(iso || '').startsWith(month);

  const paidOwe = d.debts.filter(
    (x) => x.type === 'owe' && x.status === 'paid' && match(x.paidDate)
  );
  const paidRec = d.debts.filter(
    (x) => x.type === 'receivable' && x.status === 'paid' && match(x.paidDate)
  );
  const activeInv = d.investments.filter(
    (x) => x.status === 'active' && match(x.investedDate || x.collectDate)
  );
  const colInv = d.investments.filter(
    (x) => x.status === 'collected' && match(x.collectedDate || x.collectDate)
  );

  const sumPaidOwe = paidOwe.reduce((a, b) => a + Number(b.amount || 0), 0);
  const sumPaidRec = paidRec.reduce((a, b) => a + Number(b.amount || 0), 0);
  const sumActiveCap = activeInv.reduce((a, b) => a + Number(b.capital || 0), 0);
  const sumColCap = colInv.reduce((a, b) => a + Number(b.capital || 0), 0);
  const sumColPro = colInv.reduce((a, b) => a + Number(b.profit || 0), 0);

  return [
    `<b>🗓 BÁO CÁO THÁNG ${esc(month)}</b>`,
    `🔴 Nợ đã trả: <code>${money(sumPaidOwe)}</code> <i>(${paidOwe.length} khoản)</i>`,
    `🟢 Thiếu đã thu: <code>${money(sumPaidRec)}</code> <i>(${paidRec.length} khoản)</i>`,
    `💼 Vốn mở trong tháng: <code>${money(sumActiveCap)}</code> <i>(${activeInv.length} khoản)</i>`,
    `✅ Vốn đã thu: <code>${money(sumColCap)}</code> · Lời đã thu: <code>${money(sumColPro)}</code> <i>(${colInv.length} đơn)</i>`
  ].join('\n\n');
}

function profitTextHtml() {
  const d = load();
  const col = d.investments.filter((x) => x.status === 'collected');
  const map = new Map();

  col.forEach((x) => {
    const k = (x.collectedDate || x.collectDate || '').slice(0, 7) || 'KhongRo';
    map.set(k, (map.get(k) || 0) + Number(x.profit || 0));
  });

  const months = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const total = col.reduce((a, b) => a + Number(b.profit || 0), 0);
  const rows = months.map(([k, v]) => `<b>${esc(k)}</b> · <code>${money(v)}</code>`);

  return [
    '<b>📈 LÃI THEO THÁNG</b>',
    block(`Tổng đã thu: <code>${money(total)}</code>`, rows)
  ].join('\n\n');
}

function scheduleTextHtml() {
  const d = load();
  const rows = [];

  d.debts
    .filter((x) => x.status === 'open' && x.dueDate)
    .forEach((x) => {
      rows.push({
        ts: toTimestamp(x.dueDate),
        line: `<i>${fmtDate(x.dueDate)}</i> [${esc(tag(diffDays(x.dueDate)))}] Nợ #${x.id} <b>${esc(x.person)}</b> · <code>${money(x.amount)}</code>`
      });
    });

  d.investments
    .filter((x) => x.status === 'active' && x.collectDate)
    .forEach((x) => {
      rows.push({
        ts: toTimestamp(x.collectDate),
        line: `<i>${fmtDate(x.collectDate)}</i> [${esc(tag(diffDays(x.collectDate)))}] Vốn #${x.id} <b>${esc(x.item)}</b> · <code>${money(x.capital)}</code>`
      });
    });

  rows.sort((a, b) => a.ts - b.ts);
  return [
    '<b>🗓 LỊCH ĐẾN HẠN</b>',
    block('Danh sách sắp xếp theo ngày', rows.map((r) => r.line))
  ].join('\n\n');
}

function parseHistoryArgs(rawText) {
  const parts = String(rawText || '').trim().split(/\s+/).filter(Boolean);
  let month = null;
  let limit = 20;
  for (const p of parts) {
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) month = p;
    else if (/^\d+$/.test(p)) limit = Math.min(Math.max(Number(p), 1), 100);
  }
  return { month, limit };
}

function historyTextHtml({ month = null, limitPerGroup = 20 } = {}) {
  const d = load();
  const matchMonth = (iso) => (!month ? true : String(iso || '').startsWith(month));
  const byDateDesc = (key) => (a, b) => (b[key] || '').localeCompare(a[key] || '');

  const allPaidOwe = d.debts
    .filter((x) => x.status === 'paid' && x.type === 'owe' && matchMonth(x.paidDate))
    .sort(byDateDesc('paidDate'));
  const allPaidRec = d.debts
    .filter((x) => x.status === 'paid' && x.type === 'receivable' && matchMonth(x.paidDate))
    .sort(byDateDesc('paidDate'));
  const allCollectedInv = d.investments
    .filter((x) => x.status === 'collected' && matchMonth(x.collectedDate))
    .sort(byDateDesc('collectedDate'));

  const paidOwe = allPaidOwe.slice(0, limitPerGroup);
  const paidRec = allPaidRec.slice(0, limitPerGroup);
  const collectedInv = allCollectedInv.slice(0, limitPerGroup);

  const sumPaidOwe = allPaidOwe.reduce((a, b) => a + Number(b.amount || 0), 0);
  const sumPaidRec = allPaidRec.reduce((a, b) => a + Number(b.amount || 0), 0);
  const sumCap = allCollectedInv.reduce((a, b) => a + Number(b.capital || 0), 0);
  const sumPro = allCollectedInv.reduce((a, b) => a + Number(b.profit || 0), 0);

  const oweRows = paidOwe.map(
    (x) =>
      `#${x.id} <b>${esc(x.person)}</b> · <code>${money(x.amount)}</code> · <i>${x.paidDate ? fmtDate(x.paidDate) : 'N/A'}</i>`
  );
  const recRows = paidRec.map(
    (x) =>
      `#${x.id} <b>${esc(x.person)}</b> · <code>${money(x.amount)}</code> · <i>${x.paidDate ? fmtDate(x.paidDate) : 'N/A'}</i>`
  );
  const invRows = collectedInv.map(
    (x) =>
      `#${x.id} <b>${esc(x.item)}</b> · vốn <code>${money(x.capital)}</code> · lãi <code>${money(x.profit)}</code> · <i>${x.collectedDate ? fmtDate(x.collectedDate) : 'N/A'}</i>`
  );

  const header = month
    ? `<b>🗂 LỊCH SỬ THÁNG ${esc(month)}</b>`
    : '<b>🗂 LỊCH SỬ ĐÃ CHỐT / ĐÃ THU</b>';

  return [
    header,
    `🔴 Nợ đã trả: <code>${money(sumPaidOwe)}</code> | 🟢 Thiếu đã thu: <code>${money(sumPaidRec)}</code>`,
    block(`Nợ đã trả (${paidOwe.length}/${allPaidOwe.length})`, oweRows),
    block(`Thiếu đã thu (${paidRec.length}/${allPaidRec.length})`, recRows),
    block(
      `Vốn đã thu (${collectedInv.length}/${allCollectedInv.length}) · lãi <code>${money(sumPro)}</code>`,
      invRows
    ),
    `Tổng vốn đã thu: <code>${money(sumCap)}</code>`
  ].join('\n\n');
}

function reminderTextHtml(leadDays = 3) {
  const d = load();
  const rows = [];

  for (const x of d.debts) {
    if (x.status !== 'open' || !x.dueDate) continue;
    const days = diffDays(x.dueDate);
    if (days !== null && days <= leadDays) {
      rows.push({
        days,
        line: `[${esc(tag(days))}] Nợ #${x.id} <b>${esc(x.person)}</b> · <code>${money(x.amount)}</code> · <i>${fmtDate(x.dueDate)}</i>`
      });
    }
  }

  for (const x of d.investments) {
    if (x.status !== 'active' || !x.collectDate) continue;
    const days = diffDays(x.collectDate);
    if (days !== null && days <= leadDays) {
      rows.push({
        days,
        line: `[${esc(tag(days))}] Vốn #${x.id} <b>${esc(x.item)}</b> · <code>${money(x.capital)}</code> · <i>${fmtDate(x.collectDate)}</i>`
      });
    }
  }

  rows.sort((a, b) => a.days - b.days);
  if (!rows.length) return null;
  return ['<b>⏰ NHẮC NỢ & VỐN ĐẾN HẠN</b>', block('Sắp tới / quá hạn', rows.map((r) => r.line))].join(
    '\n\n'
  );
}

async function sendDueReminders(leadDays = 3) {
  if (!HAS_ALLOWED) return;
  await syncFromSupabase();
  const message = reminderTextHtml(leadDays);
  if (!message) return;
  await bot.telegram.sendMessage(ALLOWED, message, { parse_mode: 'HTML' });
}

async function sendBackup(target) {
  await syncFromSupabase();
  const current = load();
  writeLocalCache(current);
  const fn = `backup-${todayVN()}.json`;
  if (typeof target === 'number' || typeof target === 'string') {
    await bot.telegram.sendDocument(target, { source: DATA_FILE, filename: fn });
  } else {
    await target.replyWithDocument({ source: DATA_FILE, filename: fn });
  }
}

// ===== BAO MAT =====

bot.use(async (ctx, next) => {
  if (HAS_ALLOWED && ctx.from?.id !== ALLOWED) {
    if (ctx.callbackQuery) await ack(ctx);
    return ctx.reply('Bot ca nhan');
  }
  if (HAS_SUPABASE && !cacheLoaded) {
    await syncFromSupabase();
  }
  return next();
});

// ===== LENH BOT =====

bot.start(async (ctx) => {
  pending.delete(ctx.from.id);
  await ctx.reply(
    'Chitieubot v4 Pro\nMau: no TinDung 30tr 25/12 | thieu Nam 1tr5 30/12 | von VGA 30tr 1tr 10/01\nLenh: /tim /sua /thang /lichsu /backup',
    menuKb()
  );
});

bot.command('menu', async (ctx) => {
  pending.delete(ctx.from.id);
  return ctx.reply('Menu', menuKb());
});

bot.command('tong', async (ctx) => replyLongHtml(ctx, summaryTextHtml(), menuKb()));
bot.command('lich', async (ctx) => replyLongHtml(ctx, scheduleTextHtml(), menuKb()));
bot.command('lai', async (ctx) => replyLongHtml(ctx, profitTextHtml(), menuKb()));
bot.command('backup', async (ctx) => sendBackup(ctx));

bot.command('thang', async (ctx) => {
  const arg = ctx.message.text.replace(/^\/thang\s*/i, '').trim();
  const ym = /^\d{4}-(0[1-9]|1[0-2])$/.test(arg) ? arg : currentMonthVN();
  await replyLongHtml(ctx, monthReportHtml(ym), menuKb());
});

bot.command('tim', async (ctx) => {
  const q = ctx.message.text.replace(/^\/tim\s*/i, '').trim();
  await replyLongHtml(ctx, searchTextHtml(q), menuKb());
});

bot.command('sua', async (ctx) => {
  const raw = ctx.message.text.replace(/^\/sua\s*/i, '').trim();
  const m = raw.match(/^(no|von)\s+(\d+)\s+(ten|nguon|mon|tien|von|loi|ngay|han|thu)\s+(.+)$/i);
  if (!m) {
    return ctx.reply(
      'Dung: /sua no <id> <ten|tien|ngay> <gia_tri>\nhoac: /sua von <id> <ten|von|loi|ngay> <gia_tri>',
      menuKb()
    );
  }
  const res = await editRecord(m[1].toLowerCase(), Number(m[2]), m[3], m[4].trim());
  await ctx.reply(res.msg, menuKb());
});

bot.command('nhac', async (ctx) => {
  const message = reminderTextHtml(3);
  if (!message) return ctx.reply('Khong co no/von sap den han', menuKb());
  await replyLongHtml(ctx, message, menuKb());
});

bot.command('lichsu', async (ctx) => {
  const raw = ctx.message.text.replace(/^\/lichsu\s*/i, '').trim();
  const { month, limit } = parseHistoryArgs(raw);
  if (raw && !month && !/^\d+$/.test(raw.split(/\s+/)[0])) {
    return ctx.reply('Dung: /lichsu [YYYY-MM] [gioi_han]', menuKb());
  }
  await replyLongHtml(ctx, historyTextHtml({ month, limitPerGroup: limit }), menuKb());
});

bot.command('no', async (ctx) => {
  const e = await addDebt('owe', ctx.message.text.replace(/^\/no\s*/i, ''));
  await ctx.reply(e ? `Da ghi #${e.id} ${e.person}` : 'Sai mau', menuKb());
});

bot.command('thieu', async (ctx) => {
  const e = await addDebt('receivable', ctx.message.text.replace(/^\/thieu\s*/i, ''));
  await ctx.reply(e ? `Da ghi #${e.id} ${e.person}` : 'Sai mau', menuKb());
});

bot.command('von', async (ctx) => {
  const e = await addInv(ctx.message.text.replace(/^\/von\s*/i, ''));
  await ctx.reply(e ? `Da ghi #${e.id} ${e.item}` : 'Sai mau', menuKb());
});

bot.command('xoa', async (ctx) => {
  const parts = ctx.message.text.replace(/^\/xoa\s*/i, '').trim().split(/\s+/);
  const kind = (parts[0] || '').toLowerCase();
  const id = Number(parts[1]);
  if (!['no', 'von'].includes(kind) || !Number.isInteger(id) || id <= 0) {
    return ctx.reply('Sai mau. Dung: /xoa no <id> hoac /xoa von <id>', menuKb());
  }

  const d = load();
  const target = d[kind === 'no' ? 'debts' : 'investments'].find((x) => Number(x.id) === id);
  if (!target) return ctx.reply(`Khong tim thay ${kind} #${id}`, menuKb());

  const label = kind === 'no' ? target.person : target.item;
  const confirmCb = kind === 'no' ? `confirm_dd_${id}` : `confirm_di_${id}`;
  await ctx.reply(
    `Xac nhan xoa ${kind} #${id} (${label})?`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback('Xac nhan xoa', confirmCb),
        Markup.button.callback('Huy', 'cancel_del')
      ]
    ])
  );
});

// ===== KHOI PHUC TU FILE JSON =====

bot.on('document', async (ctx) => {
  const doc = ctx.message.document;
  if (!doc || !/\.json$/i.test(doc.file_name || '')) return;

  try {
    const link = await ctx.telegram.getFileLink(doc.file_id);
    const res = await fetch(link.href);
    const text = await res.text();
    const parsed = JSON.parse(text);
    if (!parsed || (!Array.isArray(parsed.debts) && !Array.isArray(parsed.investments))) {
      return ctx.reply('File JSON khong dung dinh dang backup.', menuKb());
    }
    const clean = normalizeData(parsed);
    pendingRestore.set(ctx.from.id, clean);
    await ctx.reply(
      `Tim thay ${clean.debts.length} no/thieu, ${clean.investments.length} von. Ghi de du lieu hien tai?`,
      Markup.inlineKeyboard([
        [
          Markup.button.callback('Xac nhan khoi phuc', 'confirm_restore'),
          Markup.button.callback('Huy', 'cancel_restore')
        ]
      ])
    );
  } catch (e) {
    await ctx.reply(`Loi doc file backup: ${e.message || e}`, menuKb());
  }
});

bot.action('confirm_restore', async (ctx) => {
  await ack(ctx);
  const data = pendingRestore.get(ctx.from.id);
  pendingRestore.delete(ctx.from.id);
  if (!data) return ctx.reply('Khong co file cho khoi phuc.', menuKb());
  await saveAndSync(data);
  await ctx.reply('Da khoi phuc va dong bo Supabase.', menuKb());
});

bot.action('cancel_restore', async (ctx) => {
  await ack(ctx);
  pendingRestore.delete(ctx.from.id);
  await ctx.reply('Da huy khoi phuc.', menuKb());
});

// ===== MENU & CALLBACK =====

bot.action('tong', async (ctx) => {
  await ack(ctx);
  await replyLongHtml(ctx, summaryTextHtml(), menuKb());
});

bot.action('lich', async (ctx) => {
  await ack(ctx);
  await replyLongHtml(ctx, scheduleTextHtml(), menuKb());
});

bot.action('lai', async (ctx) => {
  await ack(ctx);
  await replyLongHtml(ctx, profitTextHtml(), menuKb());
});

bot.action('lichsu', async (ctx) => {
  await ack(ctx);
  await replyLongHtml(ctx, historyTextHtml({ limitPerGroup: 20 }), menuKb());
});

bot.action('backup', async (ctx) => {
  await ack(ctx);
  await sendBackup(ctx);
});

bot.action('ask_no', async (ctx) => {
  await ack(ctx);
  setPending(ctx.from.id, 'no');
  await ctx.reply('Nhap (het han sau 3 phut): <nguon> <tien> [dd/mm]');
});

bot.action('ask_thieu', async (ctx) => {
  await ack(ctx);
  setPending(ctx.from.id, 'thieu');
  await ctx.reply('Nhap (het han sau 3 phut): <ten> <tien> [dd/mm]');
});

bot.action('ask_von', async (ctx) => {
  await ack(ctx);
  setPending(ctx.from.id, 'von');
  await ctx.reply('Nhap (het han sau 3 phut): <mon> <von> <loi> <dd/mm> [nguon]');
});

bot.action('pick_settle', async (ctx) => {
  await ack(ctx);
  const d = load();
  const b = [];
  d.debts
    .filter((x) => x.status === 'open')
    .slice(0, 20)
    .forEach((x) => b.push([Markup.button.callback(`Chot #${x.id} ${x.person}`, `sd_${x.id}`)]));
  d.investments
    .filter((x) => x.status === 'active')
    .slice(0, 20)
    .forEach((x) => b.push([Markup.button.callback(`Thu #${x.id} ${x.item}`, `si_${x.id}`)]));
  await ctx.reply(
    b.length ? 'Chon (toi da 40 muc):' : 'Trong',
    b.length ? Markup.inlineKeyboard(b) : menuKb()
  );
});

bot.action('pick_del', async (ctx) => {
  await ack(ctx);
  const d = load();
  const b = [];
  d.debts
    .filter((x) => x.status === 'open')
    .slice(0, 20)
    .forEach((x) => b.push([Markup.button.callback(`Xoa #${x.id} ${x.person}`, `dd_${x.id}`)]));
  d.investments
    .filter((x) => x.status === 'active')
    .slice(0, 20)
    .forEach((x) => b.push([Markup.button.callback(`Xoa #${x.id} ${x.item}`, `di_${x.id}`)]));
  await ctx.reply(
    b.length ? 'Chon muc can xoa:' : 'Trong',
    b.length ? Markup.inlineKeyboard(b) : menuKb()
  );
});

bot.action(/^sd_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const x = d.debts.find((i) => Number(i.id) === id);
  if (!x) return ctx.reply(`Khong tim thay no #${id}`, menuKb());
  x.status = 'paid';
  x.paidDate = todayVN();
  await saveAndSync(d);
  await ctx.reply(`Da chot #${id} (${money(x.amount)})`, menuKb());
});

bot.action(/^si_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const x = d.investments.find((i) => Number(i.id) === id);
  if (!x) return ctx.reply(`Khong tim thay von #${id}`, menuKb());
  x.status = 'collected';
  x.collectedDate = todayVN();
  await saveAndSync(d);
  await ctx.reply(`Da thu #${id}`, menuKb());
});

bot.action(/^dd_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const item = d.debts.find((i) => Number(i.id) === id);
  if (!item) return ctx.reply(`Khong tim thay no #${id}`, menuKb());
  await ctx.reply(
    `Xac nhan xoa no #${id} (${item.person} - ${money(item.amount)})?`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback('Xac nhan xoa', `confirm_dd_${id}`),
        Markup.button.callback('Huy', 'cancel_del')
      ]
    ])
  );
});

bot.action(/^di_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const item = d.investments.find((i) => Number(i.id) === id);
  if (!item) return ctx.reply(`Khong tim thay von #${id}`, menuKb());
  await ctx.reply(
    `Xac nhan xoa von #${id} (${item.item} - ${money(item.capital)})?`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback('Xac nhan xoa', `confirm_di_${id}`),
        Markup.button.callback('Huy', 'cancel_del')
      ]
    ])
  );
});

bot.action(/^confirm_dd_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const before = d.debts.length;
  d.debts = d.debts.filter((i) => Number(i.id) !== id);
  if (d.debts.length === before) return ctx.reply(`Khong tim thay no #${id}`, menuKb());
  await saveAndSync(d);
  await ctx.reply(`Da xoa no #${id}`, menuKb());
});

bot.action(/^confirm_di_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const before = d.investments.length;
  d.investments = d.investments.filter((i) => Number(i.id) !== id);
  if (d.investments.length === before) return ctx.reply(`Khong tim thay von #${id}`, menuKb());
  await saveAndSync(d);
  await ctx.reply(`Da xoa von #${id}`, menuKb());
});

bot.action('cancel_del', async (ctx) => {
  await ack(ctx);
  await ctx.reply('Da huy thao tac xoa', menuKb());
});

// ===== NHAN TIN NHAN =====

bot.on('text', async (ctx) => {
  const t = ctx.message.text.trim();
  if (t.startsWith('/')) return;

  if (/^no\s+/i.test(t)) {
    const e = await addDebt('owe', t.replace(/^no\s+/i, ''));
    return ctx.reply(e ? `#${e.id} ${e.person}` : 'Sai mau', menuKb());
  }
  if (/^thieu\s+/i.test(t)) {
    const e = await addDebt('receivable', t.replace(/^thieu\s+/i, ''));
    return ctx.reply(e ? `#${e.id} ${e.person}` : 'Sai mau', menuKb());
  }
  if (/^von\s+/i.test(t)) {
    const e = await addInv(t.replace(/^von\s+/i, ''));
    return ctx.reply(e ? `#${e.id} ${e.item}` : 'Sai mau', menuKb());
  }

  const mode = consumePending(ctx.from.id);
  if (!mode) return;

  const e =
    mode === 'no'
      ? await addDebt('owe', t)
      : mode === 'thieu'
      ? await addDebt('receivable', t)
      : await addInv(t);

  await ctx.reply(e ? `#${e.id} ${e.person || e.item}` : 'Sai mau', menuKb());
});

// ===== CRON NHAC HAN & BACKUP =====

if (HAS_ALLOWED) {
  cron.schedule(
    '0 8 * * *',
    () => sendDueReminders(3).catch((e) => console.error('Reminder error:', e)),
    { timezone: TZ }
  );

  cron.schedule(
    '5 8 * * 0',
    () => sendBackup(ALLOWED).catch((e) => console.error('Backup error:', e)),
    { timezone: TZ }
  );
}

// ===== LOI & KHOI DONG =====

bot.catch((e) => console.error(e));
process.on('unhandledRejection', (e) => console.error(e));

const PORT = Number(process.env.PORT) || 3000;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('OK');
});

server.listen(PORT, () => {
  console.log(`Keep-alive server listening on ${PORT}`);
});

let launching = false;
(async function run() {
  await syncFromSupabase();
  while (true) {
    if (launching) return;
    launching = true;
    try {
      await bot.launch();
      console.log('Chitieubot v4 Pro running');
      break;
    } catch (e) {
      launching = false;
      console.error('Retry in 5s:', e.message || e);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
})();

const shutdown = (sig) => {
  try {
    bot.stop(sig);
  } catch (_) {}
  server.close(() => process.exit(0));
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
