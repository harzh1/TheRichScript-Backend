import { post, runFinancial } from './accounting.service.js';
import { resolveCategoryId } from '../controllers/category.controller.js';
import TelegramBot from 'node-telegram-bot-api';
import { config } from '../config/config.js';
import prisma from '../config/db.js';

export const initTelegramBot = () => {
    if (!config.telegramToken || config.telegramToken === 'YOUR_TELEGRAM_BOT_TOKEN') {
        console.warn('⚠️ Telegram Token not configured. Bot is disabled.');
        return;
    }

    const bot = new TelegramBot(config.telegramToken, { polling: true });
    console.log('🤖 Telegram Bot initialized and polling...');

    bot.onText(/(spent|earned)\s+(\d+)\s+(on|for|from)\s+(.+)/i, async (msg, match) => {
        const chatId = msg.chat.id;
        const action = match[1].toLowerCase();
        const amount = match[2];
        const description = match[4];

        const type = action === 'spent' ? 'EXPENSE' : 'INCOME';

        try {
            const user = await prisma.user.findFirst({ 
                where: { telegramChatId: chatId.toString() } 
            });
            
            if (!user) {
                return bot.sendMessage(chatId, "⚠️ Please link your Telegram account to the platform first.");
            }

            // Find a default asset to attach the transaction to
            const asset = await prisma.asset.findFirst({
                where: { userId: user.id, deletedAt: null }
            });

            if (!asset) {
                return bot.sendMessage(chatId, "⚠️ Please create at least one Asset in FinSpace before logging transactions via Telegram.");
            }

            await runFinancial(user.id, async ctx => {
                const categoryId = await resolveCategoryId(ctx.tx, user.id, 'MISCELLANEOUS');
                return post(ctx, { assetId: asset.id, amount, type, categoryId, description });
            }, { key: 'telegram:' + chatId + ':' + msg.message_id, fingerprint: String(msg.message_id) });

            bot.sendMessage(chatId, 'Logged ' + type + ' ' + amount + ' ' + asset.currency);
        } catch (err) {
            console.error('[Telegram Service Error]', err);
            bot.sendMessage(chatId, "❌ Error logging transaction. Please try again later.");
        }
    });
};