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

const bot = new Telegraf(BOT_TOKEN);
const app = express();
app.use(express.json({ limit: "1mb" }));

const sessions = new Map();

function isAdmin(ctx) {
  return String(ctx.from?.id || "") === ADMIN_ID;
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

bot.start(async (ctx) => {
  if (!isAdmin(ctx)) return;
  sessions.delete(ctx.from.id);
  await ctx.reply(
    "✨ Добро пожаловать в SONÉ beauty and wear!\n\n" +
    "Отправьте фотографию товара, чтобы подготовить публикацию.\n\n" +
    "Для отмены используйте /cancel."
  );
});

bot.command("cancel", async (ctx) => {
  if (!isAdmin(ctx)) return;
  sessions.delete(ctx.from.id);
  await ctx.reply("❌ Публикация отменена. Отправьте новое фото, чтобы начать заново.");
});

bot.on("photo", async (ctx) => {
  if (!isAdmin(ctx)) return;

  const photos = ctx.message.photo;
  const photo = photos[photos.length - 1].file_id;

  sessions.set(ctx.from.id, {
    photo,
    step: "name"
  });

  await ctx.reply("🛍 Введите название товара:");
});

bot.on("text", async (ctx) => {
  if (!isAdmin(ctx)) return;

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

    const caption =
      `✨ ${session.name}\n\n` +
      `💰 Цена: ${formatted} ₽\n\n` +
      "🛍 SONÉ beauty and wear";

    try {
      await bot.telegram.sendPhoto(CHANNEL_ID, session.photo, {
        caption,
        protect_content: false
      });

      sessions.delete(ctx.from.id);
      await ctx.reply("✅ Товар успешно опубликован в канале SONÉ!");
    } catch (error) {
      console.error("Telegram publish failed:", error?.response?.description || error.message);
      await ctx.reply(
        "❌ Не удалось опубликовать товар. Проверьте, что бот добавлен в канал как администратор и имеет право публиковать сообщения."
      );
    }
  }
});

bot.catch((error) => {
  console.error("Telegram update error:", error?.message || error);
});

app.get("/", (_req, res) => {
  res.status(200).json({ status: "ok", service: "sone-telegram-publisher" });
});

app.get("/healthz", (_req, res) => {
  res.status(200).send("ok");
});

app.get("/setup-webhook", async (req, res) => {
  if (req.query.secret !== WEBHOOK_SECRET) {
    return res.status(403).send("Forbidden");
  }

  try {
    const webhookUrl = `${req.protocol}://${req.get("host")}/telegram-webhook`;
    await bot.telegram.setWebhook(webhookUrl, {
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });

    const info = await bot.telegram.getWebhookInfo();
    return res.status(200).json({
      ok: true,
      webhook: info.url,
      pending_update_count: info.pending_update_count
    });
  } catch (error) {
    console.error("Webhook setup failed:", error?.response?.description || error.message);
    return res.status(500).json({ ok: false, error: "Webhook setup failed. Check server logs." });
  }
});

app.post("/telegram-webhook", async (req, res) => {
  const secret = req.get("X-Telegram-Bot-Api-Secret-Token");
  if (secret !== WEBHOOK_SECRET) {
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

const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || "https://sone-telegram-publisher-fixed.onrender.com";

const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log(`SONÉ Telegram publisher listening on port ${PORT}`);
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

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  server.close(() => process.exit(0));
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
