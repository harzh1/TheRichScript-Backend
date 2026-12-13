import prisma from '../config/db.js';

// Keep the legacy UK input alias while storing only canonical country codes.
export const validateRegion = (register = false) => async (req, res, next) => {
    const body = req.body || {};
    if (register || body.country !== undefined) {
        const input = register && body.country === undefined ? 'IN' : body.country;
        const code = typeof input === 'string' ? input.trim().toUpperCase() : '';
        const country = await prisma.country.findUnique({ where: { code: code === 'UK' ? 'GB' : code } });
        if (!country) return res.status(400).json({ success: false, error: 'Unknown country' });
        body.country = country.code;
        if (register && body.currency === undefined) body.currency = country.defaultCurrencyCode;
    }
    if (body.currency !== undefined) {
        const code = typeof body.currency === 'string' ? body.currency.trim().toUpperCase() : '';
        if (!await prisma.currency.findUnique({ where: { code } }))
            return res.status(400).json({ success: false, error: 'Unknown currency' });
        body.currency = code;
    }
    next();
};
