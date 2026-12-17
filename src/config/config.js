import dotenv from 'dotenv';

dotenv.config();
if (!process.env.JWT_SECRET?.trim()) throw new Error('JWT_SECRET is required');

export const config = {
    port: process.env.PORT || 8080,
    jwtSecret: process.env.JWT_SECRET,
    jwtAccessExpiration: process.env.JWT_ACCESS_EXPIRATION || '7d',
    jwtRefreshExpirationDays: parseInt(process.env.JWT_REFRESH_EXPIRATION_DAYS || '30', 10),
    telegramToken: process.env.TELEGRAM_TOKEN || process.env.TELEGRAM_BOT_TOKEN || 'YOUR_TELEGRAM_BOT_TOKEN',
};
