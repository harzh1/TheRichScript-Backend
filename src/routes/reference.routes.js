import { Router } from 'express';
import prisma from '../config/db.js';

const router = Router();

const listCountries = async () => {
    const rows = await prisma.country.findMany({
        orderBy: { name: 'asc' },
        include: { currencies: { select: { currencyCode: true }, orderBy: { currencyCode: 'asc' } } }
    });
    return rows.map(({ currencies, ...country }) => ({
        ...country, currencyCodes: [...new Set([country.defaultCurrencyCode, ...currencies.map(c => c.currencyCode)])]
    }));
};
const listCurrencies = () => prisma.currency.findMany({ orderBy: { code: 'asc' } });

function send(res, data) {
    res.set('Cache-Control', 'public, max-age=3600').json({ success: true, data });
}
router.get('/reference-data', async (req, res) => {
    const [countries, currencies] = await Promise.all([listCountries(), listCurrencies()]);
    send(res, { countries, currencies });
});
router.get('/countries', async (req, res) => send(res, await listCountries()));
router.get('/currencies', async (req, res) => send(res, await listCurrencies()));

export default router;
