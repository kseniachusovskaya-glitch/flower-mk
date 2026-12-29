// Cloudflare Worker для записи на мастер-классы.
//  POST /        — заявка с сайта → сохраняется и пересылается в Telegram
//  GET  /slots   — сколько мест занято по датам (сайт показывает «осталось N мест»)
//  POST /tg      — webhook Telegram: команды бота /list, /add, /cancel и кнопки
//  GET  /setup?key=TG_SECRET — один раз подключить webhook и меню команд
//
// Переменные (Settings → Variables and Secrets):
//   BOT_TOKEN      — секрет, токен от @BotFather
//   CHAT_ID        — секрет, id чата(ов) администраторов через запятую: туда идут заявки, только они могут давать команды
//   TG_SECRET      — секрет, любая длинная строка из латиницы и цифр (защищает webhook)
//   ALLOWED_ORIGIN — адрес сайта, например https://username.github.io
// Привязка KV (Settings → Bindings → KV namespace): имя переменной DB.

// ======== НАСТРОЙКИ — должны совпадать с CONFIG на сайте ========
const SEATS = 5;
const DATES = [
  { id: "2026-12-20", day: 20, title: "20 декабря (вс), 12:00" },
  { id: "2026-12-27", day: 27, title: "27 декабря (вс), 12:00" },
  { id: "2026-12-30", day: 30, title: "30 декабря (ср), 12:00" },
  { id: "2027-01-04", day: 4, title: "4 января (пн), 12:00" },
];
const COMPS = [
  { key: ["стакан", "cup"], title: "Композиция в стаканчике — 1 500 ₽" },
  { key: ["короб", "шляп", "box"], title: "В шляпной коробке — 2 700 ₽" },
  { key: ["ёлоч", "елоч", "ёлк", "елк", "tree"], title: "Ёлочка 30 см — 3 000 ₽" },
];
// ================================================================

const MAX = { name: 80, phone: 30, date: 60, dateId: 20, comp: 80, comment: 500, stage: 20, id: 10 };
const STATUS = {
  new: "⏳ ждём предоплату",
  client_paid: "💳 клиент отметил оплату",
  paid: "✅ оплата подтверждена",
  store: "🏬 записан(а) в магазине",
  cancelled: "❌ отменена",
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const admins = env => String(env.CHAT_ID || "").split(",").map(s => s.trim()).filter(Boolean);
const newId = () => Math.random().toString(36).slice(2, 7).toUpperCase();

// ---------- Telegram API с повторами ----------
async function tg(env, method, payload) {
  const waits = [0, 500, 1500, 3000];
  for (let i = 0; i < waits.length; i++) {
    if (waits[i]) await sleep(waits[i]);
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload), // без parse_mode — текст клиента не ломает разметку
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) return true;
      if (r.status === 429) {
        const j = await r.json().catch(() => ({}));
        await sleep(Math.min(10, j?.parameters?.retry_after || 2) * 1000);
        continue;
      }
      if (r.status >= 400 && r.status < 500) return false; // неверный chat_id и т.п. — повтор не поможет
    } catch { /* сеть / таймаут — пробуем ещё */ }
  }
  return false;
}
const say = (env, chat_id, text, extra = {}) => tg(env, "sendMessage", { chat_id, text, ...extra });

// ---------- Хранилище (KV): ключ b:<id>, копия записи в metadata для быстрого списка ----------
async function getB(env, id) { return env.DB ? await env.DB.get("b:" + id, "json") : null; }
async function putB(env, b) {
  if (!env.DB) return;
  const meta = { ...b, comment: (b.comment || "").slice(0, 120) };
  await env.DB.put("b:" + b.id, JSON.stringify(b), { metadata: meta });
}
async function allB(env) {
  if (!env.DB) return [];
  const out = []; let cursor;
  do {
    const r = await env.DB.list({ prefix: "b:", cursor });
    for (const k of r.keys) if (k.metadata) out.push(k.metadata);
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return out;
}
const active = b => b.status !== "cancelled";
function taken(list) {
  const m = Object.fromEntries(DATES.map(d => [d.id, 0]));
  for (const b of list) if (active(b) && b.dateId in m) m[b.dateId] += b.qty || 1;
  return m;
}

function card(b, head) {
  return [
    `${head} · №${b.id}`,
    `Дата: ${b.date}`,
    `Композиция: ${b.comp || "—"}`,
    `Участников: ${b.qty}`,
    `Имя: ${b.name}`,
    `Телефон: ${b.phone || "—"}`,
    b.comment && `Комментарий: ${b.comment}`,
    `Статус: ${STATUS[b.status] || b.status}`,
  ].filter(Boolean).join("\n");
}
const buttons = b => ({
  reply_markup: { inline_keyboard: [[
    { text: "✅ Оплата пришла", callback_data: "pay:" + b.id },
    { text: "❌ Отменить", callback_data: "cxl:" + b.id },
  ]] },
});

// ---------- Календарь ----------
const EVENT = {
  title: "Новогодний мастер-класс по флористике",
  location: "Москва, ул. Руставели, 12/7к А, цветочный магазин",
  phone: "+7 995 505-79-85",
  hour: 12, minutes: 0, durationH: 2, tz: 3, // 12:00 по Москве (UTC+3), около 2 часов
};
const icsStamp = dt => dt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
function icsFor(d, comp) {
  const [y, m, day] = d.id.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, day, EVENT.hour - EVENT.tz, EVENT.minutes));
  const end = new Date(start.getTime() + EVENT.durationH * 3600e3);
  const desc = (comp ? `Композиция: ${comp}\\n` : "") + `Вопросы и перенос: ${EVENT.phone} (Дарья)`;
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//flower-mk//RU", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:mk-${d.id}-${Math.random().toString(36).slice(2)}@flower-mk`,
    `DTSTAMP:${icsStamp(new Date())}`,
    `DTSTART:${icsStamp(start)}`, `DTEND:${icsStamp(end)}`,
    `SUMMARY:${EVENT.title}`, `LOCATION:${EVENT.location.replace(/,/g, "\\,")}`, `DESCRIPTION:${desc}`,
    "BEGIN:VALARM", "TRIGGER:-P1D", "ACTION:DISPLAY", "DESCRIPTION:Завтра мастер-класс в 12:00", "END:VALARM",
    "BEGIN:VALARM", "TRIGGER:-PT2H", "ACTION:DISPLAY", "DESCRIPTION:Через 2 часа мастер-класс", "END:VALARM",
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
}

// ---------- CORS ----------
function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim()).filter(Boolean);
  const ok = allowed.length === 0 || allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin || "*" : allowed[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

// ---------- Заявка с сайта ----------
async function handleBooking(request, env, reply) {
  let d;
  try { d = await request.json(); } catch { return reply(400, { ok: false }); }
  if (d.website) return reply(200, { ok: true }); // honeypot

  const f = {};
  for (const k of Object.keys(MAX)) f[k] = String(d[k] ?? "").trim().slice(0, MAX[k]);
  const qty = Math.min(10, Math.max(1, parseInt(d.qty, 10) || 1));
  if (!f.name || f.phone.replace(/\D/g, "").length < 10 || !f.date || !f.comp)
    return reply(400, { ok: false, error: "fields" });
  const id = /^[A-Z0-9]{4,10}$/.test(f.id) ? f.id : newId();
  const base = { id, dateId: f.dateId, date: f.date, comp: f.comp, qty, name: f.name, phone: f.phone, comment: f.comment, source: "site", created: Date.now() };

  const existing = await getB(env, id);
  let b;
  if (f.stage === "paid") {
    b = existing || { ...base, status: "new" };
    if (b.status === "paid") return reply(200, { ok: true, id });
    if (b.status !== "cancelled") b.status = "client_paid";
  } else {
    if (existing) return reply(200, { ok: true, id }); // повтор той же заявки — уже записана
    const dd = DATES.find(x => x.id === f.dateId);
    if (dd) { const [y, mo, da] = dd.id.split("-").map(Number);
      if (Date.now() >= Date.UTC(y, mo - 1, da, EVENT.hour - EVENT.tz, EVENT.minutes)) return reply(409, { ok: false, error: "past" }); }
    if (env.DB && DATES.some(x => x.id === f.dateId)) {
      const left = SEATS - taken(await allB(env))[f.dateId];
      if (left < qty) return reply(409, { ok: false, error: "full", left: Math.max(0, left) });
    }
    b = { ...base, status: "new" };
  }
  await putB(env, b);

  const head = (f.stage === "paid" ? "💳 Клиент отметил, что внёс предоплату" : "🌲 Новая заявка с сайта")
    + (d.resent ? " (дослана повторно)" : "");
  const extra = env.DB ? buttons(b) : {};
  const results = await Promise.all(admins(env).map(c => say(env, c, card(b, head), extra)));
  return results.length && results.every(Boolean) ? reply(200, { ok: true, id }) : reply(502, { ok: false });
}

// ---------- Команды бота ----------
const HELP = `Команды:
/list — занятые дни и кто записан
/add 20 Ирина +79001234567 ёлочка 2 — записать человека вручную
   дата: ${DATES.map(d => d.day).join(" или ")}; композиция: стаканчик / коробка / ёлочка;
   число в конце — сколько человек (по умолчанию 1); телефон и композицию можно не писать
/cancel ABC12 — отменить запись по номеру
/pay — текущая ссылка на оплату. Чтобы заменить её на сайте, просто пришлите боту новую ссылку https://qr.nspk.ru/…
/help — эта подсказка

Под каждой заявкой с сайта есть кнопки «✅ Оплата пришла» и «❌ Отменить».`;

// ---------- Ссылка на оплату (меняется из бота) ----------
const PAY_RE = /https:\/\/qr\.nspk\.ru\/[A-Za-z0-9]{10,64}(\?[A-Za-z0-9=&%._-]{0,200})?/;
async function getPay(env) { return env.DB ? await env.DB.get("cfg:pay", "json") : null; }
const mskTime = ts => new Date(ts).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

async function cmdList(env) {
  const list = (await allB(env)).filter(active).sort((a, b) => a.created - b.created);
  const t = taken(list);
  const parts = DATES.map(d => {
    const rows = list.filter(b => b.dateId === d.id).map(b =>
      ` • ${b.name} ×${b.qty} — ${(b.comp || "").split(" — ")[0] || "композиция не указана"}; ${STATUS[b.status]}; ${b.phone || "без телефона"} · №${b.id}`);
    const free = SEATS - t[d.id];
    return `📅 ${d.title} — занято ${t[d.id]} из ${SEATS}` + (free <= 0 ? " · МЕСТ НЕТ" : ` · свободно ${free}`)
      + "\n" + (rows.join("\n") || " — пока никого");
  });
  const other = list.filter(b => !DATES.some(d => d.id === b.dateId));
  if (other.length) parts.push("Прочие даты:\n" + other.map(b => ` • ${b.date}: ${b.name} ×${b.qty} · №${b.id}`).join("\n"));
  return parts.join("\n\n");
}

function parseAdd(text) {
  const tokens = text.replace(/^\/add(@\w+)?/i, "").trim().split(/\s+/).filter(Boolean);
  let date = null, phone = "", comp = "", qty = 1; const name = [];
  for (const t of tokens) {
    const low = t.toLowerCase();
    const dm = low.match(/^(\d{1,2})(?:[.\/]\d{1,2})?$/);
    const qm = low.match(/^(?:x|х|×)?(\d)(?:чел\.?)?$/);
    if (!date && dm && DATES.some(d => d.day === +dm[1])) { date = DATES.find(d => d.day === +dm[1]); continue; }
    if (t.replace(/\D/g, "").length >= 10) { phone = t; continue; }
    const c = COMPS.find(c => c.key.some(k => low.startsWith(k)));
    if (c && !comp) { comp = c.title; continue; }
    if (date && qm) { qty = Math.min(10, +qm[1] || 1); continue; }
    name.push(t);
  }
  return { date, phone, comp, qty, name: name.join(" ").slice(0, 80) };
}

async function handleUpdate(u, env) {
  // нажатие кнопки под заявкой
  if (u.callback_query) {
    const q = u.callback_query, chat = String(q.message?.chat?.id);
    if (!admins(env).includes(chat)) return;
    const [act, id] = String(q.data || "").split(":");
    const b = await getB(env, id);
    if (!b) { await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Запись не найдена" }); return; }
    b.status = act === "pay" ? "paid" : "cancelled";
    await putB(env, b);
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: act === "pay" ? "Оплата отмечена" : "Запись отменена" });
    await tg(env, "editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, text: card(b, "Заявка") });
    return;
  }

  const m = u.message;
  if (!m || !m.text) return;
  const chat = String(m.chat.id);
  if (!admins(env).includes(chat)) { await say(env, chat, `Это служебный бот мастер-классов. Записаться можно на сайте.\n\nВаш id: ${chat} — если вы администратор, впишите его в CHAT_ID в настройках воркера.`); return; }
  if (!env.DB) { await say(env, chat, "Хранилище не подключено: добавьте KV-привязку DB в настройках воркера."); return; }

  const text = m.text.trim(), cmd = text.split(/\s+/)[0].replace(/@\w+$/, "").toLowerCase();
  if (cmd === "/list") {
    const pay = await getPay(env);
    const payLine = pay ? `\n\n💳 Ссылка на оплату обновлена ${mskTime(pay.ts)}` : "";
    return say(env, chat, (await cmdList(env)) + payLine);
  }

  // новая ссылка на оплату: просто сообщение со ссылкой qr.nspk.ru (или /pay <ссылка>)
  const payMatch = text.match(PAY_RE);
  if (payMatch) {
    const pay = { url: payMatch[0], ts: Date.now(), by: m.from?.first_name || "" };
    await env.DB.put("cfg:pay", JSON.stringify(pay));
    return say(env, chat, `✅ Ссылка на оплату обновлена:\n${pay.url}\n\nКнопка и QR-код на сайте поменяются в течение минуты. Чтобы проверить — откройте сайт и обновите страницу.`);
  }
  if (cmd === "/pay") {
    const pay = await getPay(env);
    return say(env, chat, pay
      ? `Сейчас на сайте ссылка:\n${pay.url}\nобновлена ${mskTime(pay.ts)}.\n\nЧтобы заменить — пришлите новую ссылку https://qr.nspk.ru/…`
      : "Ссылка из бота ещё не задавалась — на сайте стоит та, что вписана в код. Пришлите новую ссылку https://qr.nspk.ru/…, и она появится на сайте.");
  }

  if (cmd === "/add") {
    const p = parseAdd(text);
    if (!p.date || !p.name) return say(env, chat, "Не понял запись. Пример:\n/add 20 Ирина +79001234567 ёлочка 2\n\n" + HELP);
    const left = SEATS - taken(await allB(env))[p.date.id];
    const b = { id: newId(), dateId: p.date.id, date: p.date.title, comp: p.comp, qty: p.qty, name: p.name, phone: p.phone, comment: "", source: "manual", status: "store", created: Date.now() };
    await putB(env, b);
    const warn = left < p.qty ? `\n\n⚠️ Свободных мест было ${Math.max(0, left)} — группа переполнена.` : `\nСвободно на эту дату: ${left - p.qty}`;
    return say(env, chat, card(b, "➕ Добавлено вручную") + warn + "\nОтменить: /cancel " + b.id);
  }

  if (cmd === "/cancel") {
    const id = (text.split(/\s+/)[1] || "").replace(/^№/, "").toUpperCase();
    const b = id && await getB(env, id);
    if (!b) return say(env, chat, "Запись не найдена. Номер есть в /list, например: /cancel ABC12");
    b.status = "cancelled"; await putB(env, b);
    return say(env, chat, card(b, "Отменено"));
  }

  return say(env, chat, HELP);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const headers = { ...corsHeaders(origin, env), "Content-Type": "application/json" };
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers });

    // webhook Telegram
    if (url.pathname === "/tg" && request.method === "POST") {
      if (!env.TG_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TG_SECRET)
        return new Response("forbidden", { status: 403 });
      const u = await request.json().catch(() => null);
      if (u) ctx.waitUntil(handleUpdate(u, env).catch(() => {}));
      return new Response("ok");
    }

    // одноразовая настройка webhook и меню команд
    if (url.pathname === "/setup") {
      const txt = (t, status = 200) => new Response(t, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      const key = url.searchParams.get("key") || "";
      if (!env.TG_SECRET) return txt("Переменная TG_SECRET не найдена в воркере. Добавьте её в Settings → Variables and Secrets (тип Secret) и подождите минуту.", 403);
      if (!env.BOT_TOKEN) return txt("Переменная BOT_TOKEN не найдена в воркере.", 403);
      if (key !== env.TG_SECRET) return txt(`Пароль в ссылке не совпадает с TG_SECRET (в ссылке ${key.length} символов, в настройках ${env.TG_SECRET.length}). Проверьте пробелы в начале/конце и регистр букв.`, 403);
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(env.TG_SECRET)) return txt("TG_SECRET содержит недопустимые символы: Telegram разрешает только латинские буквы, цифры, _ и -. Задайте новый пароль без других символов.", 400);
      const hook = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: `${url.origin}/tg`, secret_token: env.TG_SECRET, allowed_updates: ["message", "callback_query"] }),
      }).then(r => r.json()).catch(e => ({ ok: false, error: String(e) }));
      const cmdsOk = await tg(env, "setMyCommands", { commands: [
        { command: "list", description: "Занятые дни и кто записан" },
        { command: "add", description: "Записать человека вручную" },
        { command: "cancel", description: "Отменить запись по номеру" },
        { command: "pay", description: "Ссылка на оплату на сайте" },
        { command: "help", description: "Подсказка" },
      ] });
      const kv = env.DB ? "" : "\n⚠️ KV-хранилище DB не подключено — /list и /add работать не будут.";
      const menu = cmdsOk ? "\nМеню команд обновлено (list, add, cancel, pay, help). Если в Telegram его не видно — закройте чат с ботом и откройте заново или перезапустите приложение." : "\n⚠️ Меню команд обновить не удалось — попробуйте открыть эту ссылку ещё раз.";
      return new Response((hook.ok ? "Готово! Напишите боту /list" : "Ошибка: " + JSON.stringify(hook)) + menu + kv,
        { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }

    if (request.method === "OPTIONS") return new Response(null, { headers });

    // Файл календаря с напоминаниями (iPhone / Mac / Outlook открывают его сразу)
    if (url.pathname === "/ics" && request.method === "GET") {
      const d = DATES.find(x => x.id === url.searchParams.get("d"));
      if (!d) return new Response("unknown date", { status: 404 });
      const comp = (url.searchParams.get("c") || "").replace(/[\r\n;,\\]/g, " ").slice(0, 80);
      return new Response(icsFor(d, comp), { headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": `inline; filename="master-class-${d.id}.ics"`,
        "Access-Control-Allow-Origin": "*",
      } });
    }

    if (url.pathname === "/config" && request.method === "GET") {
      const pay = await getPay(env);
      return new Response(JSON.stringify({ ok: true, payUrl: pay?.url || null, payTs: pay?.ts || null }),
        { headers: { ...headers, "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/slots" && request.method === "GET") {
      if (!env.DB) return reply(200, { ok: true, enabled: false });
      return reply(200, { ok: true, enabled: true, seats: SEATS, taken: taken(await allB(env)) });
    }

    if (request.method !== "POST") return reply(405, { ok: false });
    const allowed = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(origin)) return reply(403, { ok: false });
    return handleBooking(request, env, reply);
  },
};
