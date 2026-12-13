import { deliverNotifications } from './outbox.service.js';
import prisma from '../config/db.js';
import { D, account, post, requireValid, runFinancial } from './accounting.service.js';
import { fund } from './funding.service.js';

export function advance(date, frequency) {
    const next = new Date(date);
    if (frequency === 'DAILY' || frequency === 'WEEKLY') {
        next.setUTCDate(next.getUTCDate() + (frequency === 'DAILY' ? 1 : 7));
    } else {
        requireValid(['MONTHLY','YEARLY'].includes(frequency), 'Missing frequency');
        const day = next.getUTCDate();
        next.setUTCDate(1);
        next.setUTCMonth(next.getUTCMonth() + (frequency === 'MONTHLY' ? 1 : 12));
        const end = new Date(next);
        end.setUTCMonth(end.getUTCMonth() + 1, 0);
        next.setUTCDate(Math.min(day, end.getUTCDate()));
    }
    return next;
}

async function processOne(ctx, kind, scheduleId, now) {
    const { tx, userId } = ctx;
    const where = { id: scheduleId, userId };
    let dueAt, transaction;
    if (kind === 'GOAL') {
        const goal = await tx.goal.findUnique({ where: { ...where, deletedAt: null } });
        if (!goal?.sourceAssetId || !goal.recurringFrequency || !goal.recurringAmount?.gt(0)
            || goal.currentAmount.gte(goal.targetAmount)) return false;
        dueAt = goal.lastFundedAt ? advance(goal.lastFundedAt, goal.recurringFrequency) : now;
        if (dueAt > now) return false;
        const source = await account(ctx, goal.sourceAssetId);
        requireValid(source.currency === goal.currency, 'Automatic funding requires a source in goal currency');
        const amount = D.min(goal.recurringAmount, goal.targetAmount.minus(goal.currentAmount));
        ({ transaction } = await fund(ctx, goal, { amount, assetId: source.id }, dueAt));
    } else {
        const plan = await tx.plannedExpense.findUnique({ where });
        if (plan?.type !== 'RECURRING' || !plan.nextDueDate || plan.nextDueDate > now) return false;
        dueAt = plan.nextDueDate;
        transaction = await post(ctx, {
            assetId: plan.assetId, toAssetId: plan.targetAssetId, categoryId: plan.categoryId,
            type: plan.targetAssetId ? 'TRANSFER' : plan.txType, amount: plan.amount,
            date: dueAt, description: plan.name
        });
        await tx.plannedExpense.update({ where, data: { lastFundedAt: dueAt, nextDueDate: advance(dueAt, plan.frequency) } });
    }
    await tx.scheduleOccurrence.create({ data: { userId, kind, scheduleId, dueAt, transactionId: transaction.id } });
    await tx.outboxEvent.create({ data: {
        eventKey: 'scheduled:' + transaction.id,
        payload: { userId, kind, scheduleId, transactionId: transaction.id }
    } });
    return true;
}

export async function runAllCronJobs(userId, now = new Date()) {
    const select = { id: true, userId: true };
    const goals = await prisma.goal.findMany({ select, where: {
        userId, deletedAt: null, recurringAmount: { gt: 0 }, recurringFrequency: { not: null }, sourceAssetId: { not: null }
    } });
    const plans = await prisma.plannedExpense.findMany({ select, where: {
        userId, type: 'RECURRING', nextDueDate: { lte: now }
    } });
    const errors = [];
    for (const [kind, schedules] of [['GOAL', goals], ['PLAN', plans]]) {
        for (const item of schedules) {
            try {
                for (let i = 0; i < 365; i++) {
                    const posted = await runFinancial(item.userId, ctx => processOne(ctx, kind, item.id, now));
                    if (!posted) break;
                }
            } catch (error) {
                console.error('Schedule failed', kind, item.id, error.code || error.name);
                errors.push(error);
            }
        }
    }
    // Drain the backlog in bounded batches, including events from previous runs.
    while (await deliverNotifications(userId) === 100) { /* continue */ }
    if (errors.length) throw new AggregateError(errors, 'Some scheduled postings failed');
}
