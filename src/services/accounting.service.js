import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import prisma from '../config/db.js';

export const D = Prisma.Decimal.clone({ precision: 44, rounding: Prisma.Decimal.ROUND_HALF_UP });
export class FinanceError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}
export function requireValid(ok, message, status) {
    if (!ok) throw new FinanceError(message, status);
}

export function money(value, allowZero = false) {
    requireValid(/^\d+(?:\.\d+)?$/.test(String(value)), 'Invalid amount');
    const n = new D(String(value));
    requireValid(n.isFinite() && n.dp() <= 4 && n.lt('1e15') && (allowZero ? n.gte(0) : n.gt(0)), 'Invalid amount');
    return n;
}

export function dateOf(value) {
    const date = new Date(value);
    requireValid(Number.isFinite(date.getTime()), 'Invalid date');
    return date;
}

// Missing quotes abort the transaction. HTTP runs only after releasing the user lock.
class QuoteNeeded extends Error {}
async function fetchRate(pair) {
    const [from, to] = pair.split('/');
    try {
        const response = await fetch('https://api.frankfurter.app/latest?from=' + from + '&to=' + to,
            { signal: AbortSignal.timeout(4000) });
        const quote = await response.json();
        if (response.ok && quote.base === from && Number.isFinite(quote.rates?.[to]) && quote.rates[to] > 0)
            return new D(quote.rates[to]);
    } catch { /* No estimated rates for booked money. */ }
    throw new FinanceError('No confirmed exchange rate for ' + pair, 503);
}

function convert(ctx, amount, from, to, supplied, destination) {
    if (from === to) {
        requireValid((destination == null || amount.eq(destination)) && (supplied == null || new D(supplied).eq(1)),
            'Same currency amounts must match');
        return [amount, new D(1)];
    }
    const pair = from + '/' + to;
    const rate = destination != null ? money(destination).div(amount)
        : supplied != null ? new D(supplied) : ctx.rates.get(pair);
    if (!rate) throw new QuoteNeeded(pair);
    if (destination != null && supplied != null) {
        requireValid(rate.toDP(6).eq(supplied) ||
            [2, 4].some(scale => amount.mul(supplied).toDP(scale).eq(destination)),
            'Destination amount and rate disagree');
    }
    const rounded = rate.toDP(6);
    requireValid(rounded.gt(0) && rounded.lt('1e13'), 'Invalid exchange rate');
    return [money(amount.mul(rate).toDP(4)), rounded];
}

// Serialize writes per owner across web instances and workers. Callbacks must
// only produce database effects using tx, since they may run more than once.
export async function runFinancial(userId, work, operation) {
    const rates = new Map();
    let retries = 0;
    for (;;) {
        try {
            return await prisma.$transaction(async tx => {
                const [user] = await tx.$queryRaw`SELECT currency FROM "User" WHERE id=${userId}
                    AND "isActive" AND "deletedAt" IS NULL FOR UPDATE`;
                requireValid(user, 'Inactive account', 401);
                if (operation) {
                    const prior = await tx.financialOperation.findUnique({
                        where: { userId_key: { userId, key: operation.key } }
                    });
                    if (prior) {
                        requireValid(prior.fingerprint === operation.fingerprint, 'Idempotency key reused with different data', 409);
                        return prior.result;
                    }
                }
                const result = await work({ tx, userId, currency: user.currency, rates });
                if (operation) await tx.financialOperation.create({
                    data: { userId, ...operation, result: JSON.parse(JSON.stringify(result)) }
                });
                // Surface deferred validation errors even on clients that mask COMMIT errors.
                await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
                return result;
            }, { isolationLevel: 'ReadCommitted', timeout: 12000 });
        } catch (err) {
            if (err instanceof QuoteNeeded && rates.size < 4) {
                rates.set(err.message, await fetchRate(err.message));
            } else if (err.code === 'P2034' && retries++ < 3) {
                await new Promise(resolve => setTimeout(resolve, 25 * retries));
            } else throw err;
        }
    }
}

export function endpoint(work, status = 200) {
    return async (req, res, next) => {
        try {
            const key = req.headers?.['idempotency-key'];
            requireValid(key === undefined || /^[\x21-\x7e]{1,128}$/.test(key), 'Invalid Idempotency-Key');
            const fingerprint = createHash('sha256').update(JSON.stringify([
                req.method, req.originalUrl, req.body, req.file?.originalname, req.files?.map(f => f.originalname)
            ])).digest('hex');
            const result = await runFinancial(req.user.userId, ctx => work(ctx, req),
                key ? { key: 'api:' + key, fingerprint } : undefined);
            res.status(status).json({ success: true, data: result });
        } catch (err) {
            if (err instanceof FinanceError) return res.status(err.status).json({ success: false, error: err.message });
            if (['P2003','P2025','P2002'].includes(err.code))
                return res.status(409).json({ success: false, error: 'Invalid or conflicting record' });
            next(err);
        }
    };
}

export async function account({ tx, userId }, id) {
    requireValid(typeof id === 'string' && id.length, 'Asset required');
    const asset = await tx.asset.findUnique({ where: { id, userId, deletedAt: null } });
    requireValid(asset, 'Asset not found', 404);
    return asset;
}

const leg = (account, currency, amount, assetId = null) => ({ account, currency, amount, assetId });

async function journal(ctx, kind, transactionId, entries, reversalOfId) {
    const { tx, userId } = ctx;
    for (const entry of entries) {
        if (entry.assetId && entry.amount.lt(0)) {
            const asset = await account(ctx, entry.assetId);
            requireValid(asset.value.gte(entry.amount.neg()), 'Insufficient funds', 409);
        }
    }
    const snapshot = transactionId && !reversalOfId ? await tx.transaction.findUnique({
        where: { id: transactionId, userId }, select: {
            amount: true, currency: true, exchangeRate: true, targetAmount: true, baseAmount: true,
            reportingCurrency: true, date: true, type: true, linkedDebtId: true, goalId: true
        }
    }) : null;
    const { id } = await tx.journal.create({ data: { userId, kind, transactionId, reversalOfId, lineCount: entries.length,
        snapshot: snapshot ? JSON.parse(JSON.stringify(snapshot)) : undefined } });
    // PostgreSQL applies these lines to Asset.value and checks each currency at commit.
    await tx.ledgerEntry.createMany({ data: entries.map((e, line) => ({ ...e, line, userId, journalId: id })) });
    await tx.auditLog.create({ data: { userId, entityType: 'Journal', entityId: id, action: 'CREATE',
        newValues: { kind, transactionId: transactionId ?? null,
            ...(ctx.agentActionId && {agentActionId:ctx.agentActionId,agentConnectionId:ctx.connection.id}) } } });
}

export async function adjust(ctx, asset, value, kind = 'ADJUSTMENT') {
    const delta = money(value, true).minus(asset.value);
    if (!delta.isZero()) await journal(ctx, kind, null, [
        leg('ASSET', asset.currency, delta, asset.id), leg(kind, asset.currency, delta.neg())
    ]);
}

export async function reverse(ctx, transactionId) {
    const original = await ctx.tx.journal.findFirst({
        where: { transactionId, userId: ctx.userId, reversal: null, kind: { not: 'REVERSAL' } },
        include: { entries: { orderBy: { line: 'asc' } } }
    });
    requireValid(original, 'Pre-ledger or already reversed transaction. Use a balance adjustment.', 409);
    await journal(ctx, 'REVERSAL', transactionId, original.entries.map(e =>
        leg(e.account, e.currency, e.amount.neg(), e.assetId)), original.id);
}

export async function post(ctx, input, options = {}) {
    const { tx, userId } = ctx;
    const source = await account(ctx, input.assetId);
    const target = input.toAssetId ? await account(ctx, input.toAssetId) : null;
    const { type } = input;
    const amount = money(input.amount);
    const currency = input.currency || source.currency;
    requireValid(await tx.currency.findUnique({ where: { code: currency } }), 'Unsupported currency');
    const transfer = type === 'TRANSFER';
    requireValid(transfer ? (target || options.pool) && source.id !== target?.id && currency === source.currency
        : !target && ['INCOME','EXPENSE'].includes(type), 'Invalid transfer accounts or currency');
    const [converted, exchangeRate] = convert(ctx, amount, currency, target?.currency || source.currency,
        input.exchangeRate, input.targetAmount);
    const baseAmount = currency === ctx.currency ? amount
        : (target?.currency || source.currency) === ctx.currency ? converted
        : convert(ctx, amount, currency, ctx.currency)[0];
    const impact = transfer ? amount : converted;
    const signed = type === 'INCOME' || options.refund ? impact : impact.neg();
    const entries = [leg('ASSET', source.currency, signed, source.id)];
    if (target) {
        entries.push(leg('ASSET', target.currency, converted, target.id));
        if (target.currency !== source.currency) entries.push(
            leg('FX', source.currency, amount), leg('FX', target.currency, converted.neg()));
    } else {
        const contra = options.counter || (options.pool ? 'GOAL' : type);
        if (currency === source.currency) entries.push(leg(contra, currency, signed.neg()));
        else {
            const original = signed.gt(0) ? amount : amount.neg();
            entries.push(leg('FX', source.currency, signed.neg()), leg('FX', currency, original),
                leg(contra, currency, original.neg()));
        }
    }
    const data = {
        userId, assetId: source.id, toAssetId: target?.id ?? null, type, amount, currency, exchangeRate,
        targetAmount: target ? converted : null, baseAmount, reportingCurrency: ctx.currency,
        date: dateOf(input.date ?? Date.now()), categoryId: input.categoryId, description: input.description,
        incomeSourceId: input.incomeSourceId, receiptImageUrl: input.receiptImageUrl,
        goalId: options.goalId, linkedDebtId: options.debtId, linkedDebtAction: options.debtAction
    };
    const record = options.replaceId
        ? await tx.transaction.update({ where: { id: options.replaceId, userId, deletedAt: null }, data })
        : await tx.transaction.create({ data });
    await journal(ctx, options.counter || (options.goalId ? 'GOAL' : type), record.id, entries);
    return record;
}
