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

const DATA_FILE = path.join(__dirname, 'data.json');
const TELEGRAM_MSG_LIMIT = 3900;
const pending = new Map();
const bot = new Telegraf(TOKEN);

// ===== DU LIEU =====

const emptyData = () => ({ debts: [], investments: [] });

const save = (d) => {
  const tmpFile = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(d, null, 2), 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
};

const load = () => {
  if (!fs.existsSync(DATA_FILE)) {
    const initial = emptyData();
    try {
      save(initial);
    } catch (e) {
      console.error('Initial save error:', e.message || e);
    }
    return initial;
  }

  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      debts: Array.isArray(parsed.debts) ? parsed.debts : [],
      investments: Array.isArray(parsed.investments) ? parsed.investments : []
    };
  } catch (e) {
    console.error('load() JSON parse/read error:', e.message || e);
    try {
      const corruptPath = path.join(
        __dirname,
        `data.corrupt.${Date.now()}.json`
      );
      fs.copyFileSync(DATA_FILE, corruptPath);
      console.error('Backed up corrupt data to:', corruptPath);
    } catch (_) {}
    return emptyData();
  }
};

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

  const blocks = content.split('\n\n');
  const chunks = [];
  let buf = '';

  for (const b of blocks) {
    const next = buf ? `${buf}\n\n${b}` : b;
    if (next.length > TELEGRAM_MSG_LIMIT) {
      if (buf) chunks.push(buf);
      buf = b.slice(0, TELEGRAM_MSG_LIMIT);
    } else {
      buf = next;
    }
  }
  if (buf) chunks.push(buf);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await sendHtml(ctx, chunks[i], isLast ? extra : {});
  }
}

// ===== XU LY TIEN =====

function amt(t) {
  if (t === undefined || t === null) return null;
  const s = String(t).trim().toLowerCase();
  if (!s) return null;

  let m = s.match(/^(\d+)tr(\d{1,3})$/);
  if (m) return Number(m[1]) * 1000000 + Number(m[2].padEnd(3, '0')) * 1000;

  m = s.match(/^(\d+(?:[.,]\d+)?)tr$/);
  if (m) return Math.round(Number(m[1].replace(',', '.')) * 1000000);

  m = s.match(/^(\d+(?:[.,]\d+)?)k$/);
  if (m) return Math.round(Number(m[1].replace(',', '.')) * 1000);

  const plain = s.replace(/[.,\s]/g, '');
  return /^\d+$/.test(plain) && Number(plain) > 0 ? Number(plain) : null;
}

// ===== XU LY NGAY =====

function currentMonthVN() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  return `${y}-${m}`;
}

function dateVN(s) {
  if (!s) return null;
  const p = String(s).trim().replace(/\\/g, '/').split('/');
  if (p.length < 2 || p.length > 3) return null;

  const day = Number(p[0]);
  const month = Number(p[1]);
  let year = p[2] ? Number(p[2]) : new Date().getFullYear();
  if (year < 100) year += 2000;

  if (!Number.isInteger(day) || !Number.isInteger(month) || !Number.isInteger(year)) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1) return null;

  const check = new Date(year, month - 1, day);
  if (
    check.getFullYear() !== year ||
    check.getMonth() !== month - 1 ||
    check.getDate() !== day
  ) {
    return null;
  }

  if (!p[2] && month < new Date().getMonth() + 1) year += 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const fmtDate = (iso) => (iso ? iso.split('-').reverse().join('/') : 'Khong han');

const toTimestamp = (iso) => {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ts = new Date(`${iso}T00:00:00`).getTime();
  return Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
};

const diffDays = (iso) => {
  if (!iso) return null;
  const t = new Date();
  t.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${iso}T00:00:00`) - t) / 864e5);
};

const tag = (n) =>
  n === null ? '' : n < 0 ? `Tre ${-n}n` : n === 0 ? 'Hom nay' : `Con ${n}n`;

// ===== MENU =====

const menuKb = () =>
  Markup.inlineKeyboard([
    [Markup.button.callback('Tong hop', 'tong'), Markup.button.callback('Lich', 'lich')],
    [Markup.button.callback('No', 'ask_no'), Markup.button.callback('Thieu', 'ask_thieu')],
    [Markup.button.callback('Von', 'ask_von'), Markup.button.callback('Chot', 'pick_settle')],
    [
      Markup.button.callback('Lai thang', 'lai'),
      Markup.button.callback('Lich su', 'lichsu')
    ],
    [Markup.button.callback('Xoa nhanh', 'pick_del'), Markup.button.callback('Backup', 'backup')]
  ]);

// ===== THEM DU LIEU =====

function addDebt(type, raw) {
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
    status: 'open'
  };

  d.debts.push(item);
  save(d);
  return item;
}

function addInv(raw) {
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
    investedDate: new Date().toISOString().slice(0, 10),
    status: 'active'
  };

  d.investments.push(item);
  save(d);
  return item;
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
  const net = sRec + sCap + sPro - sOwe;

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
      `#${x.id} <b>${esc(x.item)}</b> · <code>${money(x.capital)}</code> · <i>${fmtDate(x.collectDate)}</i>`
  );

  return [
    '<b>📊 TỔNG HỢP TÀI CHÍNH</b>',
    block(`🔴 <b>Nợ phải trả</b> — <code>${money(sOwe)}</code>`, oweRows),
    block(`🟢 <b>Tiền thiếu</b> — <code>${money(sRec)}</code>`, recRows),
    block(
      `💼 <b>Vốn đang chạy</b> — <code>${money(sCap)}</code> <i>(lãi dự kiến ${money(sPro)})</i>`,
      invRows
    ),
    `📈 <b>Lời đã thu (${esc(ym)}):</b> <code>${money(pStats.monthProfit)}</code> <i>(${pStats.count} đơn · tổng ${money(pStats.allProfit)})</i>`,
    `💰 <b>Dòng tiền ròng:</b> <code>${money(net)}</code>`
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
  const parts = String(rawText || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let month = null;
  let limit = 20;

  for (const p of parts) {
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) {
      month = p;
    } else if (/^\d+$/.test(p)) {
      limit = Math.min(Math.max(Number(p), 1), 100);
    }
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
    .filter(
      (x) => x.status === 'paid' && x.type === 'receivable' && matchMonth(x.paidDate)
    )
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
  const message = reminderTextHtml(leadDays);
  if (!message) return;
  await bot.telegram.sendMessage(ALLOWED, message, { parse_mode: 'HTML' });
}

async function sendBackup(target) {
  load();
  const fn = `backup-${new Date().toISOString().slice(0, 10)}.json`;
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
  return next();
});

// ===== LENH BOT =====

bot.start(async (ctx) => {
  await ctx.reply(
    'Chitieubot v3 Pro\nMau: no TinDung 30tr 25/12 | thieu Nam 5tr 30/12 | von VGA 30tr 1tr 10/01',
    menuKb()
  );
});

bot.command('menu', async (ctx) => ctx.reply('Menu', menuKb()));
bot.command('tong', async (ctx) => replyLongHtml(ctx, summaryTextHtml(), menuKb()));
bot.command('lich', async (ctx) => replyLongHtml(ctx, scheduleTextHtml(), menuKb()));

bot.command('nhac', async (ctx) => {
  const message = reminderTextHtml(3);
  if (!message) return ctx.reply('Khong co no/von sap den han', menuKb());
  await replyLongHtml(ctx, message, menuKb());
});

bot.command('lai', async (ctx) => replyLongHtml(ctx, profitTextHtml(), menuKb()));
bot.command('backup', async (ctx) => sendBackup(ctx));

bot.command('lichsu', async (ctx) => {
  const raw = ctx.message.text.replace(/^\/lichsu\s*/i, '').trim();
  const { month, limit } = parseHistoryArgs(raw);

  if (raw && !month && !/^\d+$/.test(raw.split(/\s+/)[0])) {
    return ctx.reply(
      'Dung: /lichsu [YYYY-MM] [gioi_han]\nVi du: /lichsu 2026-12 hoac /lichsu 2026-12 10',
      menuKb()
    );
  }

  await replyLongHtml(ctx, historyTextHtml({ month, limitPerGroup: limit }), menuKb());
});

bot.command('no', async (ctx) => {
  const e = addDebt('owe', ctx.message.text.replace(/^\/no\s*/i, ''));
  await ctx.reply(e ? `Da ghi #${e.id} ${e.person}` : 'Sai mau', menuKb());
});

bot.command('thieu', async (ctx) => {
  const e = addDebt('receivable', ctx.message.text.replace(/^\/thieu\s*/i, ''));
  await ctx.reply(e ? `Da ghi #${e.id} ${e.person}` : 'Sai mau', menuKb());
});

bot.command('von', async (ctx) => {
  const e = addInv(ctx.message.text.replace(/^\/von\s*/i, ''));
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
  const listKey = kind === 'no' ? 'debts' : 'investments';
  const target = d[listKey].find((x) => Number(x.id) === id);
  if (!target) {
    return ctx.reply(`Khong tim thay ${kind} #${id}`, menuKb());
  }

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
  pending.set(ctx.from.id, 'no');
  await ctx.reply('Nhap: <nguon> <tien> [dd/mm]');
});

bot.action('ask_thieu', async (ctx) => {
  await ack(ctx);
  pending.set(ctx.from.id, 'thieu');
  await ctx.reply('Nhap: <ten> <tien> [dd/mm]');
});

bot.action('ask_von', async (ctx) => {
  await ack(ctx);
  pending.set(ctx.from.id, 'von');
  await ctx.reply('Nhap: <mon> <von> <loi> <dd/mm> [nguon]');
});

bot.action('pick_settle', async (ctx) => {
  await ack(ctx);
  const d = load();
  const b = [];

  d.debts
    .filter((x) => x.status === 'open')
    .slice(0, 20)
    .forEach((x) =>
      b.push([Markup.button.callback(`Chot #${x.id} ${x.person}`, `sd_${x.id}`)])
    );

  d.investments
    .filter((x) => x.status === 'active')
    .slice(0, 20)
    .forEach((x) =>
      b.push([Markup.button.callback(`Thu #${x.id} ${x.item}`, `si_${x.id}`)])
    );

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
    .forEach((x) =>
      b.push([Markup.button.callback(`Xoa #${x.id} ${x.person}`, `dd_${x.id}`)])
    );

  d.investments
    .filter((x) => x.status === 'active')
    .slice(0, 20)
    .forEach((x) =>
      b.push([Markup.button.callback(`Xoa #${x.id} ${x.item}`, `di_${x.id}`)])
    );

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
  x.paidDate = new Date().toISOString().slice(0, 10);
  save(d);
  await ctx.reply(`Da chot #${id} (${money(x.amount)})`, menuKb());
});

bot.action(/^si_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const x = d.investments.find((i) => Number(i.id) === id);

  if (!x) return ctx.reply(`Khong tim thay von #${id}`, menuKb());

  x.status = 'collected';
  x.collectedDate = new Date().toISOString().slice(0, 10);
  save(d);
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

  save(d);
  await ctx.reply(`Da xoa no #${id}`, menuKb());
});

bot.action(/^confirm_di_(\d+)$/, async (ctx) => {
  await ack(ctx);
  const id = Number(ctx.match[1]);
  const d = load();
  const before = d.investments.length;
  d.investments = d.investments.filter((i) => Number(i.id) !== id);

  if (d.investments.length === before) return ctx.reply(`Khong tim thay von #${id}`, menuKb());

  save(d);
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
    const e = addDebt('owe', t.replace(/^no\s+/i, ''));
    return ctx.reply(e ? `#${e.id} ${e.person}` : 'Sai mau', menuKb());
  }

  if (/^thieu\s+/i.test(t)) {
    const e = addDebt('receivable', t.replace(/^thieu\s+/i, ''));
    return ctx.reply(e ? `#${e.id} ${e.person}` : 'Sai mau', menuKb());
  }

  if (/^von\s+/i.test(t)) {
    const e = addInv(t.replace(/^von\s+/i, ''));
    return ctx.reply(e ? `#${e.id} ${e.item}` : 'Sai mau', menuKb());
  }

  const mode = pending.get(ctx.from.id);
  if (!mode) return;
  pending.delete(ctx.from.id);

  const e =
    mode === 'no'
      ? addDebt('owe', t)
      : mode === 'thieu'
      ? addDebt('receivable', t)
      : addInv(t);

  await ctx.reply(e ? `#${e.id} ${e.person || e.item}` : 'Sai mau', menuKb());
});

// ===== CRON NHAC HAN & BACKUP =====

if (HAS_ALLOWED) {
  cron.schedule(
    '0 8 * * *',
    () => {
      sendDueReminders(3).catch((e) => console.error('Reminder error:', e));
    },
    { timezone: 'Asia/Ho_Chi_Minh' }
  );

  cron.schedule(
    '5 8 * * 0',
    () => {
      sendBackup(ALLOWED).catch((e) => console.error('Backup error:', e));
    },
    { timezone: 'Asia/Ho_Chi_Minh' }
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
  while (true) {
    if (launching) return;
    launching = true;
    try {
      await bot.launch();
      console.log('Chitieubot v3 Pro running');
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
