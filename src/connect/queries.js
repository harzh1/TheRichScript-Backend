import { requireValid } from '../services/accounting.service.js';

const page = ({ limit, offset }) => ({ take: limit, skip: offset, orderBy: { id: 'asc' } });
function range(b) {
    const gte = new Date(b.from), lt = new Date(b.until);
    requireValid(lt > gte && lt - gte <= 366 * 86400000, 'Use a positive interval up to 366 days');
    return { gte, lt };
}
const list = (model, select, active = false) => ({ tx, userId }, b) =>
    tx[model].findMany({ where: { userId, ...(active && { deletedAt: null }) }, ...page(b), select });
const summary = async ({ tx, userId }, b, byCategory = false) => {
    const totals = await tx.transaction.groupBy({
        by: byCategory ? ['categoryId','currency'] : ['type','currency'],
        where: { userId, date: range(b), deletedAt: null, linkedDebtId: null, goalId: null,
            type: byCategory ? 'EXPENSE' : { in: ['EXPENSE','INCOME'] } },
        _sum: { amount: true }, _count: true,
        orderBy: byCategory ? [{ currency:'asc' },{ categoryId:'asc' }] : [{ currency:'asc' },{ type:'asc' }],
        take: 101
    });
    requireValid(totals.length <= 100, 'Too many groups. Narrow the interval.');
    const names = byCategory ? await tx.userCategory.findMany({
        where: { userId, id: { in: totals.map(t => t.categoryId).filter(Boolean) } }, select: { id:true,name:true }
    }) : [];
    return totals.map(t => ({ currency: t.currency, amount: t._sum.amount, count: t._count,
        ...(byCategory ? { category: names.find(c => c.id === t.categoryId)?.name ?? null } : { type: t.type }) }));
};

export const queries = {
    list_accounts: list('asset', { id:true, name:true, currency:true, value:true }, true),
    search_transactions: async ({ tx, userId }, b) => {
        requireValid(Boolean(b.from) === Boolean(b.until), 'Provide both dates');
        return tx.transaction.findMany({
            where: { userId, deletedAt:null, type:b.type, date:b.from ? range(b) : undefined,
                AND: [ ...(b.assetId ? [{ OR: [{assetId:b.assetId},{toAssetId:b.assetId}] }] : []),
                    ...(b.search ? [{ OR: [{ description:{contains:b.search,mode:'insensitive'} },
                        {category:{name:{contains:b.search,mode:'insensitive'}}}] }] : []) ] },
            ...page(b), orderBy:[{ date:'desc' },{ id:'desc' }],
            select: { id:true, type:true, amount:true, currency:true, targetAmount:true, assetId:true, toAssetId:true,
                date:true, description:true, category:{select:{name:true}} }
        });
    },
    get_cash_flow: summary,
    get_spending_breakdown: (ctx,b) => summary(ctx,b,true),
    compare_periods: async (ctx,b) => ({ first:await summary(ctx,b.first),second:await summary(ctx,b.second) }),
    list_goals: list('goal', { id:true,name:true,targetAmount:true,currentAmount:true,
        expectedDate:true,currency:true,targetAssetId:true }, true),
    list_debts: list('debt', { id:true,type:true,personName:true,status:true,
        currency:true,amount:true,settledAmount:true,dueDate:true }, true),
    list_schedules: list('plannedExpense', { id:true,name:true,
        type:true,txType:true,frequency:true,amount:true,currency:true,nextDueDate:true,assetId:true,targetAssetId:true }),
    list_income_sources: list('incomeSource', { id:true,name:true,type:true,isActive:true }),
    list_budgets: list('userCategory', { id:true,name:true,monthlyLimit:true,yearlyLimit:true }),
    get_request: async ({ tx, connection }, b) => {
        const item = await tx.agentAction.findUnique({ where:{ connectionId_requestId:{
            connectionId:connection.id, requestId:b.requestId } } });
        requireValid(item, 'Unknown request',404);
        return receipt(item);
    }
};

export function receipt(item) {
    const status = item.status === 'PENDING' && item.expiresAt <= new Date() ? 'EXPIRED' : item.status;
    return { requestId:item.requestId, status, result:item.result,
        ...(status === 'PENDING' && { expiresAt:item.expiresAt, next:'Review in RichScript Settings → Connected apps.' }) };
}
