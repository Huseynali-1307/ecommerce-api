const express = require("express");
const { Telegraf } = require("telegraf");

const required = ["BOT_TOKEN", "ADMIN_ID", "CHANNEL_ID", "WEBHOOK_SECRET"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID);
const CHANNEL_ID = process.env.CHANNEL_ID;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || "";
const SONE_ADMIN_SECRET = process.env.SONE_ADMIN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const SUPABASE_FUNCTION_URL = SUPABASE_URL ? SUPABASE_URL + "/functions/v1/sone-catalog" : "";
const PORT = Number(process.env.PORT || 10000);
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || "https://sone-telegram-publisher-fixed.onrender.com";

const bot = new Telegraf(BOT_TOKEN);
const app = express();
app.use(express.json({ limit: "1mb" }));
const sessions = new Map();
const history = new Map();
const fallbackCatalog = new Map();
const catalogEnabled = Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY && SONE_ADMIN_SECRET);
async function catalogRequest(payload) {
  if (!catalogEnabled) throw new Error("Supabase catalog API is not configured");
  const response = await fetch(SUPABASE_FUNCTION_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "apikey": SUPABASE_PUBLISHABLE_KEY, "x-sone-admin": SONE_ADMIN_SECRET },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Catalog API HTTP ${response.status}: ${(await response.text()).slice(0,180)}`);
  return response.json();
}
function isAdmin(ctx) { return String(ctx.from?.id || "") === ADMIN_ID; }
function isPrivate(ctx) { return ctx.chat?.type === "private"; }

function formatRubles(raw) {
  const normalized = String(raw).trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return null;
  return new Intl.NumberFormat("ru-RU", { minimumFractionDigits: Number.isInteger(amount) ? 0 : 2, maximumFractionDigits: 2 }).format(amount);
}
function priceNumber(raw) { return Number(String(raw).replace(/\s/g, "").replace(",", ".")); }
async function getCatalog() {
  if (catalogEnabled) {
    const result = await catalogRequest({ action: "list" });
    return result.data || [];
  }
  return [...fallbackCatalog.values()];
}
async function catalogText() {
  const products = await getCatalog();
  if (!products.length) return "Каталог пока не заполнен. Уточняйте наличие у менеджера.";
  return products.map((p, i) => `${i + 1}. ${p.name} — ${formatRubles(p.price)} ₽; наличие: ${p.stock}; ${p.details || "без дополнительных сведений"}`).join("\n");
}
async function saveProduct(name, priceRaw, stock, details) {
  const row = { name, price: priceNumber(priceRaw), stock, details };
  if (catalogEnabled) await catalogRequest({ action: "upsert", product: row });
  else fallbackCatalog.set(name.toLocaleLowerCase("ru-RU"), row);
}
async function tellAdmin(ctx, reason) {
  const u = ctx.from || {};
  const who = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Клиент";
  const username = u.username ? `@${u.username}` : "без username";
  const chatId = String(ctx.chat.id);
  await bot.telegram.sendMessage(ADMIN_ID, `📩 SONÉ — требуется менеджер\nКлиент: ${who} (${username})\nChat ID: ${chatId}\nПричина: ${reason}\nОтвет: /reply ${chatId} текст`);
  if (ctx.message?.message_id) await bot.telegram.copyMessage(ADMIN_ID, ctx.chat.id, ctx.message.message_id);
}
async function askGemini(question, chatId) {
  if (!GEMINI_API_KEY) return null;
  const previous = history.get(chatId) || [];
  const system = [
    "Ты — вежливый русскоязычный консультант магазина SONÉ beauty and wear.",
    "Отвечай кратко и доброжелательно. Используй только факты из каталога ниже. Не выдумывай цены, остатки, оттенки, состав, оригинальность или сроки доставки.",
    "Если данных недостаточно, начни ответ строго с NEED_MANAGER и скажи, что уточнишь у менеджера.",
    "Не обещай наличие при нулевом или неизвестном остатке.",
    "Каталог SONÉ:\n" + await catalogText(),
    "Доставка и её стоимость согласуются с менеджером; не называй сроки и тарифы без подтверждения."
  ].join("\n\n");
  const contents = [...previous.slice(-8), { role: "user", parts: [{ text: question }] }];
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { temperature: 0.25, maxOutputTokens: 350 } }),
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) {
    const body = await response.text();
    const err = new Error(`Gemini API ${response.status}: ${body.slice(0, 250)}`);
    err.status = response.status;
    throw err;
  }
  const data = await response.json();
  const answer = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
  if (!answer) throw new Error("Gemini returned an empty response");
  history.set(chatId, [...contents, { role: "model", parts: [{ text: answer }] }].slice(-10));
  return answer;
}
async function answerCustomer(ctx, question) {
  try {
    const answer = await askGemini(question, String(ctx.chat.id));
    if (!answer) {
      await tellAdmin(ctx, "Gemini API ключ не настроен; требуется ответ менеджера.");
      await ctx.reply("Спасибо за сообщение! 🤍 Я передала вопрос менеджеру SONÉ. Мы скоро ответим вам здесь.");
      return;
    }
    if (answer.startsWith("NEED_MANAGER")) {
      await tellAdmin(ctx, question);
      await ctx.reply(answer.replace(/^NEED_MANAGER\s*/, "") || "Уточню эту информацию у менеджера и вернусь к вам. 🤍");
      return;
    }
    await ctx.reply(answer);
  } catch (error) {
    console.error("Gemini error:", error?.message || error);
    await tellAdmin(ctx, `Gemini временно недоступен (HTTP ${error.status || "network"}).`);
    await ctx.reply("Извините, сейчас уточню информацию у менеджера SONÉ. 🤍");
  }
}

bot.start(async ctx => {
  if (!isPrivate(ctx)) return;
  if (isAdmin(ctx)) {
    await ctx.reply("✨ SONÉ — панель администратора\nФото → название → цена: публикация в канале.\n/addproduct название | цена | остаток | описание — сохранить товар в постоянном каталоге.\n/products — показать каталог.\n/reply CHAT_ID текст — ответить клиенту.\n/orders — новые заявки.\n/cancel — отменить публикацию.");
  } else {
    await ctx.reply("Здравствуйте! 🤍 Вы написали в SONÉ beauty and wear. Чем могу помочь? Напишите название товара или задайте вопрос о заказе.");
  }
});
bot.command("help", async ctx => {
  if (isPrivate(ctx) && !isAdmin(ctx)) await ctx.reply("Напишите название товара или задайте вопрос о заказе. Для заявки используйте /order. Если потребуется, менеджер подключится к диалогу. 🤍");
});
bot.command("products", async ctx => {
  if (!isAdmin(ctx)) return;
  try { await ctx.reply(await catalogText()); } catch (e) { console.error(e.message); await ctx.reply("Не удалось загрузить каталог из базы."); }
});
bot.command("addproduct", async ctx => {
  if (!isAdmin(ctx)) return;
  const raw = ctx.message.text.replace(/^\/addproduct(?:@\w+)?\s*/i, "");
  const parts = raw.split("|").map(s => s.trim());
  if (parts.length < 3 || !parts[0] || !formatRubles(parts[1]) || !parts[2]) {
    await ctx.reply("Формат:\n/addproduct Название | Цена | Остаток | Описание\nПример: /addproduct NARS Orgasm | 2399 | 4 шт. | Румяна");
    return;
  }
  try {
    await saveProduct(parts[0], parts[1], parts[2], parts[3] || "");
    await ctx.reply(`✅ Сохранено в ${catalogEnabled ? "постоянном каталоге" : "временной памяти"}:\n${parts[0]} — ${formatRubles(parts[1])} ₽\nОстаток: ${parts[2]}`);
  } catch (error) { console.error("Save product failed:", error.message); await ctx.reply("❌ Не удалось сохранить товар в каталог."); }
});
bot.command("setstock", async ctx => {
  if (!isAdmin(ctx)) return;
  const raw = ctx.message.text.replace(/^\/setstock(?:@\w+)?\s*/i, "");
  const [name, ...rest] = raw.split("|").map(s => s.trim());
  const stock = rest[0];
  if (!name || stock === undefined) return ctx.reply("Формат: /setstock Название товара | Остаток");
  try {
    if (catalogEnabled) await catalogRequest({ action: "update_stock", name, stock });
    else {
      const key = name.toLocaleLowerCase("ru-RU"), old = fallbackCatalog.get(key);
      if (!old) return ctx.reply("Товар не найден.");
      old.stock = stock;
    }
    await ctx.reply("✅ Остаток обновлён.");
  } catch (error) { console.error(error.message); await ctx.reply("Не удалось изменить остаток."); }
});
bot.command("order", async ctx => {
  if (!isPrivate(ctx) || isAdmin(ctx)) return;
  sessions.set(ctx.from.id, { kind: "order", step: "product", order: { telegram_chat_id: String(ctx.chat.id) } });
  await ctx.reply("🛍 Оформим заявку SONÉ. Напишите название товара:");
});
bot.command("cancelorder", async ctx => {
  if (!isPrivate(ctx) || isAdmin(ctx)) return;
  const current = sessions.get(ctx.from.id);
  if (current?.kind !== "order") return ctx.reply("Сейчас нет активной заявки.");
  sessions.delete(ctx.from.id);
  await ctx.reply("Заявка отменена. Если понадобится помощь, просто напишите нам. 🤍");
});
bot.command("orders", async ctx => {
  if (!isAdmin(ctx)) return;
  if (!catalogEnabled) return ctx.reply("База заказов не подключена.");
  try {
    const { data } = await catalogRequest({ action: "orders" });
    if (!data?.length) return ctx.reply("Новых заявок пока нет.");
    for (const o of data) await ctx.reply(`🧾 Заявка #${o.id}\nКлиент: ${o.customer_name || "не указано"}\nТелефон: ${o.phone || "не указан"}\nТовар: ${o.product_name || "не указан"}\nКоличество: ${o.quantity || "не указано"}\nАдрес: ${o.delivery_address || "не указан"}\nКомментарий: ${o.note || "—"}\nChat ID: ${o.telegram_chat_id}\nЗакрыть: /done ${o.id}`);
  } catch (error) { console.error(error.message); await ctx.reply("Не удалось загрузить заявки."); }
});
bot.command("done", async ctx => {
  if (!isAdmin(ctx) || !catalogEnabled) return;
  const id = Number(ctx.message.text.split(/\s+/)[1]);
  if (!Number.isInteger(id)) return ctx.reply("Формат: /done ID заявки");
  try { await catalogRequest({ action: "done", id }); }
  catch { return ctx.reply("Не удалось закрыть заявку."); }
  await ctx.reply("✅ Заявка закрыта.");
});
bot.command("reply", async ctx => {
  if (!isAdmin(ctx)) return;
  const raw = ctx.message.text.replace(/^\/reply(?:@\w+)?\s*/i, "");
  const match = raw.match(/^(\d+)\s+([\s\S]+)$/);
  if (!match) return ctx.reply("Формат: /reply CHAT_ID текст ответа");
  try { await bot.telegram.sendMessage(match[1], match[2]); await ctx.reply("✅ Ответ отправлен клиенту."); }
  catch (error) { console.error("Reply failed:", error?.response?.description || error.message); await ctx.reply("❌ Не удалось отправить ответ клиенту."); }
});
bot.command("cancel", async ctx => {
  if (!isAdmin(ctx)) return;
  sessions.delete(ctx.from.id);
  await ctx.reply("Публикация отменена.");
});
bot.on("photo", async ctx => {
  if (!isPrivate(ctx)) return;
  if (!isAdmin(ctx)) {
    await tellAdmin(ctx, "Клиент отправил фото товара.");
    await ctx.reply("Спасибо! 🤍 Фото передано менеджеру SONÉ.");
    return;
  }
  const photo = ctx.message.photo.at(-1).file_id;
  sessions.set(ctx.from.id, { photo, step: "name" });
  await ctx.reply("🛍 Введите название товара:");
});
bot.on("text", async ctx => {
  if (!isPrivate(ctx)) return;
  if (!isAdmin(ctx)) {
    const text = ctx.message.text.trim();
    const current = sessions.get(ctx.from.id);
    if (current?.kind === "order") {
      if (text.startsWith("/")) return;
      const o = current.order;
      if (current.step === "product") { o.product_name = text.slice(0,180); current.step = "quantity"; return ctx.reply("Количество товара:"); }
      if (current.step === "quantity") {
        const qty = Number(text);
        if (!Number.isInteger(qty) || qty < 1 || qty > 99) return ctx.reply("Укажите количество целым числом от 1 до 99.");
        o.quantity = qty; current.step = "customer_name"; return ctx.reply("Ваше имя и фамилия:");
      }
      if (current.step === "customer_name") { o.customer_name = text.slice(0,120); current.step = "phone"; return ctx.reply("Номер телефона для связи:"); }
      if (current.step === "phone") {
        if (text.length < 5 || text.length > 40) return ctx.reply("Пожалуйста, укажите корректный номер телефона.");
        o.phone = text; current.step = "delivery_address"; return ctx.reply("Адрес доставки (если самовывоз — напишите «самовывоз»):");
      }
      if (current.step === "delivery_address") { o.delivery_address = text.slice(0,300); current.step = "note"; return ctx.reply("Комментарий к заявке или «нет»:"); }
      if (current.step === "note") {
        o.note = text.slice(0,500) === "нет" ? "" : text.slice(0,500);
        try {
          const saved = await catalogRequest({ action: "new_order", order: o });
          sessions.delete(ctx.from.id);
          await bot.telegram.sendMessage(ADMIN_ID, "🧾 Новая заявка SONÉ #" + saved.id + "\nКлиент: " + o.customer_name + "\nТелефон: " + o.phone + "\nТовар: " + o.product_name + "\nКоличество: " + o.quantity + "\nАдрес: " + o.delivery_address + "\nКомментарий: " + (o.note || "—") + "\nChat ID: " + o.telegram_chat_id + "\nЗакрыть: /done " + saved.id);
          return ctx.reply("✅ Ваша заявка принята! Менеджер SONÉ свяжется с вами для подтверждения наличия, стоимости и доставки. 🤍");
        } catch (error) {
          console.error("Order save failed:", error.message);
          sessions.delete(ctx.from.id);
          await tellAdmin(ctx, "Клиент пытался оформить заявку, но база временно недоступна. Данные: " + JSON.stringify(o));
          return ctx.reply("Извините, сейчас не удалось сохранить заявку автоматически. Я передала ваши данные менеджеру, он свяжется с вами здесь. 🤍");
        }
      }
      return;
    }
    if (text.startsWith("/")) return;
    await answerCustomer(ctx, text);
    return;
  }
  const session = sessions.get(ctx.from.id);
  if (!session) return;
  const value = ctx.message.text.trim();
  if (!value || value.startsWith("/")) return;
  if (session.step === "name") {
    if (value.length > 180) return ctx.reply("Название слишком длинное. Введите до 180 символов.");
    session.name = value;
    session.step = "price";
    return ctx.reply("💰 Введите цену в рублях (например, 4500):");
  }
  if (session.step === "price") {
    const formatted = formatRubles(value);
    if (!formatted) return ctx.reply("Введите корректную цену, например 4500.");
    try {
      await bot.telegram.sendPhoto(CHANNEL_ID, session.photo, { caption: `✨ ${session.name}\n\n💰 Цена: ${formatted} ₽\n\n🛍 SONÉ beauty and wear` });
      sessions.delete(ctx.from.id);
      if (catalogEnabled) {
        try { await saveProduct(session.name, formatted, "уточняйте", "Опубликовано в канале"); }
        catch (e) { console.error("Catalog sync after publish failed:", e.message); }
      }
      await ctx.reply("✅ Товар опубликован в канале SONÉ!");
    } catch (error) { console.error("Publish failed:", error?.response?.description || error.message); await ctx.reply("❌ Не удалось опубликовать товар. Проверьте права бота в канале."); }
  }
});
bot.on("message", async ctx => {
  if (!isPrivate(ctx) || isAdmin(ctx) || ctx.message?.text || ctx.message?.photo) return;
  await tellAdmin(ctx, "Клиент отправил вложение.");
  await ctx.reply("Спасибо! 🤍 Передала сообщение менеджеру SONÉ.");
});
bot.catch(err => console.error("Telegram update error:", err?.message || err));

app.get("/", (_req, res) => res.json({ status: "ok", service: "sone-gemini-sales-assistant", geminiConfigured: Boolean(GEMINI_API_KEY), catalogStorage: catalogEnabled ? "supabase-edge" : "memory" }));
app.get("/healthz", (_req, res) => res.status(200).send("ok"));
app.post("/telegram-webhook", async (req, res) => {
  if (req.get("X-Telegram-Bot-Api-Secret-Token") !== WEBHOOK_SECRET) return res.sendStatus(403);
  try { await bot.handleUpdate(req.body); res.sendStatus(200); }
  catch (error) { console.error("Webhook failed:", error?.message || error); res.sendStatus(500); }
});
const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log("SONÉ Gemini sales assistant starting.");
  try {
    const me = await bot.telegram.getMe();
    console.log(`Telegram authenticated as @${me.username}`);
    const webhookUrl = `${PUBLIC_URL}/telegram-webhook`;
    await bot.telegram.setWebhook(webhookUrl, { secret_token: WEBHOOK_SECRET, allowed_updates: ["message"] });
    const info = await bot.telegram.getWebhookInfo();
    if (info.url !== webhookUrl) throw new Error("Webhook verification failed");
    console.log("Telegram webhook verified.");
    console.log(GEMINI_API_KEY ? `Gemini configured: ${GEMINI_MODEL}` : "Gemini key missing; safe manager handoff enabled.");
    console.log(catalogEnabled ? "Supabase persistent catalog connected through Edge Function." : "Supabase catalog env missing; using memory fallback.");
  } catch (error) { console.error("Startup verification failed:", error?.response?.description || error.message); }
});
function shutdown(signal) { console.log(`Received ${signal}; shutting down.`); server.close(() => process.exit(0)); }
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
