import { account, money, post, requireValid } from './accounting.service.js';

export async function fund(ctx, goal, input, dueAt) {
    const pool = !goal.targetAssetId;
    const holding = await account(ctx, goal.targetAssetId || input.assetId);
    requireValid(goal.currency === holding.currency, 'Holding currency must equal goal currency');
    const transaction = await post(ctx, {
        assetId: input.assetId, toAssetId: goal.targetAssetId, type: 'TRANSFER',
        amount: input.amount, targetAmount: input.destinationAmount, exchangeRate: input.exchangeRate,
        description: 'Goal funding: ' + goal.name, date: dueAt
    }, { goalId: goal.id, pool });
    const currentAmount = money(transaction.targetAmount ?? transaction.amount).plus(goal.currentAmount);
    requireValid(currentAmount.lte(goal.targetAmount), 'Funding exceeds remaining goal');
    const updated = await ctx.tx.goal.update({ where: { id: goal.id }, data: { currentAmount, lastFundedAt: dueAt } });
    return { goal: updated, transaction };
}
