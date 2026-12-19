import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { positive } from '../src/validations/money.js';
import { advance } from '../src/services/cron.service.js';

test('decimal validation preserves strings and rejects excess scale', () => {
    assert.equal(positive.parse('999999999999999.9999'), '999999999999999.9999');
    for (const v of [0, -2, '1.00001', 'Infinity', true]) assert.equal(positive.safeParse(v).success, false);
});
test('monthly schedule clamps to leap day', () => {
    assert.equal(advance(new Date('2024-01-31'), 'MONTHLY').toISOString().slice(0,10), '2024-02-29');
});

test('PostgreSQL accounting API', { skip: !process.env.LEDGER_TEST_URL }, async t => {
    const url = new URL(process.env.LEDGER_TEST_URL);
    assert.ok(['localhost','127.0.0.1'].includes(url.hostname) && url.pathname.startsWith('/ledger'));
    process.env.DATABASE_URL = process.env.DIRECT_URL = url.href;
    process.env.TELEGRAM_BOT_TOKEN = '';
    process.env.JWT_SECRET = randomUUID();
    const { default: app } = await import('../src/app.js');
    const { default: db } = await import('../src/config/db.js');
    const { runAllCronJobs } = await import('../src/services/cron.service.js');
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => { server.close(); await db.$disconnect(); });
    const createUser = async () => (await db.user.create({ data: {
        email: randomUUID() + '@example.invalid', firstName: 'test', passwordHash: '-'
    } })).id;
    const userId = await createUser();
    const other = await createUser();
    async function api(path, body, method = 'POST', key, owner = userId) {
        const headers = { Authorization: 'Bearer ' + jwt.sign({ userId: owner }, process.env.JWT_SECRET, { expiresIn: '5m' }),
            'Content-Type': 'application/json' };
        if (key) headers['Idempotency-Key'] = key;
        const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path,
            { method, headers, body: JSON.stringify(body) });
        const json = await r.json();
        if (!r.ok) throw Object.assign(new Error(json.error), { status: r.status });
        return json.data;
    }
    await t.test('public reference data, country defaults and validated overrides', async () => {
        const base = 'http://127.0.0.1:' + server.address().port + '/api/';
        const res = await fetch(base + 'reference-data');
        assert.equal(res.status, 200);
        const { countries, currencies } = (await res.json()).data;
        assert.ok(countries.length > 190 && currencies.length > 140);
        const currency = code => currencies.find(c => c.code === code);
        assert.ok(countries.every(c => c.currencyCodes.includes(c.defaultCurrencyCode) && c.currencyCodes.every(currency)));
        assert.equal(countries.find(c => c.code === 'IN').defaultCurrencyCode, 'INR');
        assert.equal(currency('INR').symbol, String.fromCodePoint(8377));
        assert.equal(currency('JPY').decimals, 0);
        assert.equal(currency('KWD').decimals, 3);
        for (const [path, list] of [['countries',countries], ['currencies',currencies]]) {
            assert.deepEqual((await (await fetch(base + path)).json()).data, list);
        }
        const register = async (country, currency) => fetch(base + 'auth/register', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: randomUUID() + '@example.org', firstName: 'Test', password: randomUUID(), country, currency })
        });
        const uk = (await (await register('UK')).json()).user;
        assert.equal(uk.country, 'GB');
        assert.equal(uk.currency, 'GBP');
        assert.equal((await (await register('JP', 'EUR')).json()).user.currency, 'EUR');
        assert.equal((await register('ZZ')).status, 400);
        assert.equal((await register('IN','ZZZ')).status, 400);
        await assert.rejects(api('user/settings', { country: 'ZZ' }, 'PUT'), { status: 400 });
        await assert.rejects(api('auth/profile', { currency: 'ZZZ' }, 'PUT'), { status: 400 });
    });
    const asset = async (value, currency = 'INR', owner) =>
        (await api('assets', { name: randomUUID(), value, currency, type: 'BANK' }, 'POST', null, owner)).id;
    const balance = async id => (await db.asset.findUnique({ where: { id } })).value.toString();
    const a = await asset(100), b = await asset(50);
    const date = '2026-01-01';
    await t.test('transfer, metadata edit, correction, reversal and retry', async () => {
        const body = { assetId: a, toAssetId: b, type: 'TRANSFER', amount: 10, date };
        const [first, retry] = await Promise.all([1,2].map(() => api('transactions', body, 'POST', 'key1')));
        assert.equal(first.id, retry.id);
        await assert.rejects(api('transactions', { ...body, amount: 20 }, 'POST', 'key1'), { status: 409 });
        const route = 'transactions/' + first.id;
        await api(route, { description: 'note' }, 'PUT');
        assert.deepEqual(await Promise.all([balance(a),balance(b)]), ['90','60']);
        await api(route, { amount: 15 }, 'PUT');
        assert.deepEqual(await Promise.all([balance(a),balance(b)]), ['85','65']);
        await api(route, {}, 'DELETE');
        await assert.rejects(api(route, {}, 'DELETE'), { status: 404 });
        assert.deepEqual(await Promise.all([balance(a),balance(b)]), ['100','50']);
        assert.equal((await api('transactions', undefined, 'GET')).length, 0);
    });
    await t.test('concurrent debits cannot overdraft', async () => {
        const results = await Promise.allSettled([1,2].map(() => api('transactions',
            { type: 'EXPENSE', assetId: a, amount: 80, date })));
        assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
        assert.equal(await balance(a), '20');
    });
    await t.test('FX clearing and exact reversal', async () => {
        const usd = await asset(0, 'USD');
        const record = await api('assets/transfer', { fromAssetId: b, toAssetId: usd, amount: '42.5', destinationAmount: '0.5' });
        assert.equal(await balance(usd), '0.5');
        await api('transactions/' + record.id, {}, 'DELETE');
        assert.equal(await balance(usd), '0');
        assert.equal(await balance(b), '50');
        const rounded = await api('assets/transfer', { fromAssetId: b, toAssetId: usd, amount: '42.5',
            exchangeRate: '0.01207', destinationAmount: '0.51' });
        await api('transactions/' + rounded.id, {}, 'DELETE');
        assert.equal(await balance(b), '50');
    });
    await t.test('foreign assets cannot fund debts or plans', async () => {
        const foreign = await asset(100, 'INR', other);
        await assert.rejects(api('debts', { assetId: foreign, type: 'LENT', amount: 10, person: 'A' }), { status: 404 });
        await assert.rejects(api('plans', { assetId: a, targetAssetId: foreign, amount: 1, name: 'plan', category: 'misc', type: 'MANUAL' }), { status: 404 });
        assert.equal(await balance(foreign), '100');
    });
    await t.test('debt and goal movements reconcile', async () => {
        const debt = await api('debts', { assetId: b, type: 'LENT', amount: '12.4', person: 'test' });
        await api('debts/' + debt.id + '/settle', { amount: '12.4', assetId: b }, 'PUT');
        const goal = await api('goals', { assetId: b, initialDeposit: '1.2', targetAmount: 5, expectedDate: date, name: 'goal' });
        assert.equal(await balance(b), '48.8');
        await api('goals/' + goal.id, { refundAssetId: b }, 'DELETE');
        assert.equal(await balance(b), '50');
    });
    await t.test('two workers commit one occurrence', async () => {
        const plan = await api('plans', { assetId: b, name: 'test', amount: '0.0001', type: 'RECURRING',
            frequency: 'MONTHLY', category: 'test', nextDueDate: date });
        await Promise.all([1,2].map(() => runAllCronJobs(userId, new Date(date))));
        assert.equal(await db.scheduleOccurrence.count({ where: { scheduleId: plan.id } }), 1);
        assert.equal(await balance(b), '49.9999');
        assert.equal(await db.notification.count({ where: { userId } }), 1);
    });
    await t.test('failed correction rolls back journal, header and both balances', async () => {
        const record = await api('transactions', { assetId: b, toAssetId: a, type: 'TRANSFER', amount: 1, date });
        const before = await db.journal.count({ where: { userId } });
        await assert.rejects(api('transactions/' + record.id, { amount: 500 }, 'PUT'), { status: 409 });
        assert.equal(await db.journal.count({ where: { userId } }), before);
        assert.equal(await balance(a), '21');
        assert.equal(await balance(b), '48.9999');
        await api('transactions/' + record.id, {}, 'DELETE');
    });
    await t.test('scheduled goal credits once and never backfills from creation', async () => {
        const goal = await api('goals', { sourceAssetId: b, recurringAmount: 2, recurringFrequency: 'DAILY',
            targetAmount: 12, expectedDate: '2030-12-01', name: 'recurring' });
        const now = new Date(date);
        await Promise.all([1,2].map(() => runAllCronJobs(userId, now)));
        assert.equal(await balance(b), '47.9999');
        await api('goals/' + goal.id, { refundAssetId: b }, 'DELETE');
        assert.equal(await balance(b), '49.9999');
    });
    await t.test('opening balances, adjustments and archival preserve postings', async () => {
        const id = await asset('0.1234');
        await assert.rejects(api('assets/' + id, {}, 'DELETE'), { status: 409 });
        await api('assets/' + id, { value: 0 }, 'PUT');
        await api('assets/' + id, {}, 'DELETE');
        assert.equal(await db.ledgerEntry.count({ where: { assetId: id } }), 2);
        assert.equal((await api('assets', undefined, 'GET')).some(a => a.id === id), false);
    });
    await t.test('database rejects direct mutations and incomplete journals', async () => {
        await assert.rejects(db.asset.update({ where: { id: a }, data: { value: 500 } }), /Balance changes require/);
        const { runFinancial } = await import('../src/services/accounting.service.js');
        await assert.rejects(runFinancial(userId, async ({ tx }) => {
            const journal = await tx.journal.create({ data: { userId, kind: 'EXPENSE' } });
            await tx.ledgerEntry.create({ data: { userId, journalId: journal.id, line: 0, account: 'ASSET',
                assetId: a, amount: -1, currency: 'INR' } });
        }));
        assert.equal(await balance(a), '20');
        await assert.rejects(db.ledgerEntry.deleteMany({ where: { userId } }), /immutable/);
        assert.equal(await db.journal.count({ where: { userId } }), await db.auditLog.count({ where: { userId, entityType: 'Journal' } }));
    });
});
