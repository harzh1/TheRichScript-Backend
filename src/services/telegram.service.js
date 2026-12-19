import { post, runFinancial } from './accounting.service.js';
import { resolveCategoryId } from '../controllers/category.controller.js';
import { Bot } from 'node-telegram-bot-api';
import { config } from '../config/config.js';
import prisma from '../config/db.js';

export const initTelegramBot = () => {
    if (!config.telegramToken || /^your_telegram_(bot_)?token$/i.test(config.telegramToken)) {
        console.warn('⚠️ Telegram Token not configured. Bot is disabled.');
        return;
    }

    const bot = createTelegramBot(config.telegramToken);
    bot.startPolling().catch(()=>console.error('[Telegram] Polling stopped'));
    return bot;
};

export function createTelegramBot(token,options) {
    const bot = new Bot(token,options);
    bot.catch(()=>console.error('[Telegram] Update failed'));
    bot.hears(/(spent|earned)\s+(\d+)\s+(on|for|from)\s+(.+)/i, async ({message:msg,match}) => {
        if (!msg?.chat || !match) return;
        const send = text => bot.api.sendMessage({chat_id:msg.chat.id,text});
        const chatId = msg.chat.id;
        const action = match[1].toLowerCase();
        const amount = match[2];
        const description = match[4];

        const type = action === 'spent' ? 'EXPENSE' : 'INCOME';

        try {
            const user = await prisma.user.findFirst({ 
                where: { telegramChatId: chatId.toString(), isActive: true, deletedAt: null, role: "USER" }
            });
            
            if (!user) {
                return send("⚠️ Please link your Telegram account to the platform first.");
            }

            // Find a default asset to attach the transaction to
            const asset = await prisma.asset.findFirst({
                where: { userId: user.id, deletedAt: null }
            });

            if (!asset) {
                return send("⚠️ Please create at least one Asset in FinSpace before logging transactions via Telegram.");
            }

            await runFinancial(user.id, async ctx => {
                const categoryId = await resolveCategoryId(ctx.tx, user.id, 'MISCELLANEOUS');
                return post(ctx, { assetId: asset.id, amount, type, categoryId, description });
            }, { key: 'telegram:' + chatId + ':' + msg.message_id, fingerprint: String(msg.message_id) });

            return send('Logged ' + type + ' ' + amount + ' ' + asset.currency);
        } catch (err) {
            console.error('[Telegram Service Error]', err.code || err.name);
            return send("❌ Error logging transaction. Please try again later.");
        }
    });
    return bot;
}
