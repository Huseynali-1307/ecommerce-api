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
const PORT = Number(process.env.PORT || 10000);
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || "https://sone-telegram-publisher-fixed.onrender.com";

const bot = new Telegraf(BOT_TOKEN);
const app = express();
app.use(express.json({ limit: "1mb" }));

const sessions = new Map();
const pendingReplies = new Map();

function isAdmin(ctx) {
  return String(ctx.from?.id || "") === ADMIN_ID;
}

function isPrivate(ctx) {
  return ctx.chat?.type === "private";
}

function formatRubles(raw) {
  const normalized = raw.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return null;
  return new Intl.NumberFormat("ru-RU", {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2
  }).format(amount);
}

function customerWelcome() {
  return [
    "Здравствуйте! 🤍 Вы написали в SONÉ beauty and wear.",
    "",
    "Напишите, какой товар вас интересует. Мы уточним наличие, стоимость и доставку и ответим вам.",
    "Для быстрого ответа можете отправить фото или название товара."
  ].join("\n");
}

async function notifyAdmin(ctx, description) {
  const from = ctx.from || {};
  const chatId = String(ctx.chat.id);
  const label = [from.first_name, from.last_name].filter(Boolean).join(" ") || "Клиент";
  const username = from.username ? `@${from.username}` : "без username";
  const header = [
    "📩 НОВОЕ ОБРАЩЕНИЕ SONÉ",
    `Клиент: ${label} (${username})`,
    `Chat ID: ${chatId}`,
    `Сообщение: ${description}`,
    "",
    `Ответить: /reply ${chatId} текст`
  ].join("\n");
  await bot.telegram.sendMessage(ADMIN_ID, header);
  if (ctx.message?.message_id) {
    await bot.telegram.copyMessage(ADMIN_ID, ctx.chat.id, ctx.message.message_id);
  }
}

bot.start(async (ctx) => {
  if (!isPrivate(ctx)) return;
  if (isAdmin(ctx)) {
    sessions.delete(ctx.from.id);
    await ctx.reply(
      "✨ SONÉ — панель администратора\n\n" +
      "Для публикации отправьте фото товара. Затем введите название и цену.\n" +
      "Для ответа клиенту: /reply CHAT_ID текст\n" +
      "Для отмены публикации: /cancel"
    );
    return;
  }
  await ctx.reply(customerWelcome());
});

bot.command("help", async (ctx) => {
  if (!isPrivate(ctx)) return;
  await ctx.reply(customerWelcome());
});

bot.command("cancel", async (ctx) => {
  if (!isAdmin(ctx)) return;
  sessions.delete(ctx.from.id);
  await ctx.reply("❌ Публикация отменена. Отправьте новое фото, чтобы начать заново.");
});

bot.command("reply", async (ctx) => {
  if (!isAdmin(ctx)) return;
  const raw = ctx.message.text.replace(/^\/reply(?:@\w+)?\s*/i, "");
  const match = raw.match(/^(\d+)\s+([\s\S]+)$/);
  if (!match) {
    await ctx.reply("Формат: /reply CHAT_ID текст ответа");
    return;
  }
  const [, chatId, message] = match;
  try {
    await bot.telegram.sendMessage(chatId, message);
    await ctx.reply("✅ Ответ отправлен клиенту.");
  } catch (error) {
    console.error("Customer reply failed:", error?.response?.description || error.message);
    await ctx.reply("❌ Не удалось отправить ответ. Проверьте Chat ID и доступность чата.");
  }
});

bot.on("photo", async (ctx) => {
  if (!isPrivate(ctx)) return;
  if (!isAdmin(ctx)) {
    try {
      await notifyAdmin(ctx, "Фото товара / изображения");
      await ctx.reply("Спасибо! 🤍 Фото передано нашему менеджеру. Мы скоро ответим.");
    } catch (error) {
      console.error("Admin notification failed:", error?.message || error);
      await ctx.reply("Не удалось передать сообщение. Пожалуйста, попробуйте ещё раз позже.");
    }
    return;
  }

  const photos = ctx.message.photo;
  const photo = photos[photos.length - 1].file_id;
  sessions.set(ctx.from.id, { photo, step: "name" });
  await ctx.reply("🛍 Введите название товара для публикации:");
});

bot.on("text", async (ctx) => {
  if (!isPrivate(ctx)) return;
  if (isAdmin(ctx)) {
    const session = sessions.get(ctx.from.id);
    if (!session) return;
    const value = ctx.message.text.trim();
    if (!value || value.startsWith("/")) return;

    if (session.step === "name") {
      if (value.length > 180) {
        await ctx.reply("Название слишком длинное. Введите не более 180 символов:");
        return;
      }
      session.name = value;
      session.step = "price";
      await ctx.reply("💰 Введите цену товара в рублях (например: 4500):");
      return;
    }

    if (session.step === "price") {
      const formatted = formatRubles(value);
      if (!formatted) {
        await ctx.reply("Введите корректную положительную цену в рублях. Например: 4500 или 4500,50.");
        return;
      }
      const caption = `✨ ${session.name}\n\n💰 Цена: ${formatted} ₽\n\n🛍 SONÉ beauty and wear`;
      try {
        await bot.telegram.sendPhoto(CHANNEL_ID, session.photo, { caption });
        sessions.delete(ctx.from.id);
        await ctx.reply("✅ Товар опубликован в канале SONÉ!");
      } catch (error) {
        console.error("Telegram publish failed:", error?.response?.description || error.message);
        await ctx.reply("❌ Не удалось опубликовать товар. Проверьте права бота администратора канала.");
      }
    }
    return;
  }

  const text = ctx.message.text.trim();
  if (!text || text.startsWith("/")) {
    await ctx.reply(customerWelcome());
    return;
  }
  try {
    await notifyAdmin(ctx, text.slice(0, 700));
    await ctx.reply("Спасибо за сообщение! 🤍 Я передала его менеджеру SONÉ. Мы ответим вам здесь.");
  } catch (error) {
    console.error("Admin notification failed:", error?.message || error);
    await ctx.reply("Сейчас не удалось передать сообщение менеджеру. Пожалуйста, попробуйте позже.");
  }
});

bot.on("message", async (ctx) => {
  if (!isPrivate(ctx) || isAdmin(ctx)) return;
  try {
    await notifyAdmin(ctx, "Сообщение / вложение от клиента");
    await ctx.reply("Спасибо! 🤍 Ваше сообщение передано менеджеру SONÉ. Мы скоро ответим.");
  } catch (error) {
    console.error("Admin notification failed:", error?.message || error);
    await ctx.reply("Не удалось передать сообщение менеджеру. Попробуйте ещё раз позже.");
  }
});

bot.catch((error) => {
  console.error("Telegram update error:", error?.message || error);
});

app.get("/", (_req, res) => {
  res.status(200).json({ status: "ok", service: "sone-telegram-sales-assistant" });
});

app.get("/healthz", (_req, res) => {
  res.status(200).send("ok");
});

app.get("/setup-webhook", async (req, res) => {
  if (req.query.secret !== WEBHOOK_SECRET) return res.status(403).send("Forbidden");
  try {
    const webhookUrl = `${req.protocol}://${req.get("host")}/telegram-webhook`;
    await bot.telegram.setWebhook(webhookUrl, {
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await bot.telegram.getWebhookInfo();
    return res.status(200).json({ ok: true, webhook: info.url, pending_update_count: info.pending_update_count });
  } catch (error) {
    console.error("Webhook setup failed:", error?.response?.description || error.message);
    return res.status(500).json({ ok: false, error: "Webhook setup failed. Check server logs." });
  }
});

app.post("/telegram-webhook", async (req, res) => {
  if (req.get("X-Telegram-Bot-Api-Secret-Token") !== WEBHOOK_SECRET) {
    return res.status(403).send("Forbidden");
  }
  try {
    await bot.handleUpdate(req.body);
    return res.sendStatus(200);
  } catch (error) {
    console.error("Webhook handler failed:", error?.message || error);
    return res.sendStatus(500);
  }
});

const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log("SONÉ Telegram sales assistant listening.");
  try {
    const me = await bot.telegram.getMe();
    console.log(`Telegram authenticated as @${me.username}`);
    const webhookUrl = `${PUBLIC_URL}/telegram-webhook`;
    await bot.telegram.setWebhook(webhookUrl, {
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await bot.telegram.getWebhookInfo();
    if (info.url !== webhookUrl) throw new Error("Telegram webhook URL verification failed");
    console.log("Telegram webhook configured and verified.");
  } catch (error) {
    console.error("Telegram startup verification failed:", error?.response?.description || error.message);
  }
});

function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  server.close(() => process.exit(0));
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
