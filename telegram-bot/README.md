# SONÉ Telegram Channel Publisher

Private admin-only Telegram product publisher for SONÉ beauty and wear.

## Flow
1. Admin sends a product photo.
2. Bot asks for the product name in Russian.
3. Bot asks for the manual price in RUB.
4. Bot publishes the photo and Russian caption to the configured Telegram channel.

## Requirements
- Node.js 20+
- Telegram bot token
- Telegram channel where the bot is an administrator with permission to post
- Numeric Telegram admin user ID
- Numeric channel chat ID (usually starts with -100)

## Environment variables
- BOT_TOKEN
- ADMIN_ID
- CHANNEL_ID
- WEBHOOK_SECRET (random, private string used to protect webhook route)

Never commit secrets to Git.

## Deploy
Build command: `npm ci`
Start command: `npm start`
Set Render Root Directory to `telegram-bot`.
Set `WEBHOOK_SECRET` as a long random string before deployment.
After deployment, open:
`https://<service-host>/setup-webhook?secret=<WEBHOOK_SECRET>`
Then verify Telegram webhook status at Bot API getWebhookInfo (never share the bot token).
