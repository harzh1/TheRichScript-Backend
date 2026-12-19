import { contracts } from '../../connect/contracts.js';
import { account, money, requireValid } from '../services/accounting.service.js';
import { createTransaction, updateTransaction, deleteTransaction } from '../services/transaction.service.js';
import { createAsset } from '../services/asset.service.js';
import { createGoal, addFundsToGoal } from '../services/goal.service.js';
import { createDebt, settleDebt } from '../services/debt.service.js';
import { save } from '../services/plan.service.js';
import { resolveCategoryId } from '../services/classification.service.js';
import { activity, hash } from './oauth.js';
import { receipt } from './queries.js';

const single = fn => async (ctx,b) => [(await fn(ctx,{body:b, params:{id:b.id}})).id];
const book = (ctx,b,type) => createTransaction(ctx,{body:{ ...b,type }});
export const actions = {
    record_expense: async (ctx,b) => [(await book(ctx,b,'EXPENSE')).id],
    record_income: async (ctx,b) => [(await book(ctx,b,'INCOME')).id],
    record_transactions_batch: async (ctx,b) => {
        const ids = [];
        for (const row of b.entries) ids.push((await book(ctx,row,row.type)).id);
        return ids;
    },
    record_receipt: async (ctx,b) =>
        [(await book(ctx,{...b,description:b.description+' · '+b.receiptReference},'EXPENSE')).id],
    record_transfer: async (ctx,b) => [(await book(ctx,b,'TRANSFER')).id],
    update_transaction: single(updateTransaction),
    reverse_transaction: single(deleteTransaction),
    create_account: single(createAsset),
    create_goal: single(createGoal),
    fund_goal: single(addFundsToGoal),
    record_debt: single(createDebt),
    settle_debt: single(settleDebt),
    create_subscription: (ctx,b) => single(save)(ctx,{...b,type:'RECURRING',txType:'EXPENSE'}),
    create_scheduled_transaction: (ctx,b) => single(save)(ctx,{...b,type:'RECURRING'}),
    set_budget: async ({tx,userId},b) => {
        const categoryId = await resolveCategoryId(tx,userId,b.category);
        await tx.userCategory.update({where:{id:categoryId,userId},data:{monthlyLimit:b.monthlyLimit}});
        return [categoryId];
    },
    create_income_source: async ({tx,userId},b) => [(await tx.incomeSource.create({ data:{userId,name:b.name,type:b.type,isFixed:b.isFixed} })).id]
};

export async function precision(tx, code, values) {
    const unit = await tx.currency.findUnique({where:{code}});
    requireValid(unit && values.every(v => v === undefined || money(v,true).dp() <= unit.decimals),
        'Unknown currency or invalid currency precision');
}

// Rebuild the same review data at approval time. A changed reference requires new consent.
async function review(ctx, tool, b) {
    const { tx, userId } = ctx;
    const rows = [];
    const balances = new Map();
    function movement(asset,amount,incoming) {
        const before = balances.get(asset.id) ?? asset.value;
        const after = incoming ? before.plus(amount) : before.minus(amount);
        balances.set(asset.id,after);
        return {before:before.toFixed(),after:after.toFixed()};
    }
    for (const row of b.entries || [b]) {
        const item = { ...row };
        delete item.requestId;
        if (row.currency) await precision(tx,row.currency,[row.amount,row.targetAmount,row.value,row.monthlyLimit]);
        if (row.txType === 'TRANSFER')
            requireValid(ctx.connection.scopes.includes('transfers:write'),'Transfer permission required',403);
        if (row.txType) requireValid((row.txType === 'TRANSFER') === !!row.targetAssetId,'Invalid scheduled target');
        if (row.nextDueDate) requireValid(new Date(row.nextDueDate) > new Date(),'Due date must be in the future');
        if (row.assetId) {
            const source = await account(ctx,row.assetId);
            requireValid(row.currency === source.currency, 'Account currency mismatch');
            item.account = source.name;
            if (['record_income','record_expense','record_transfer','record_transactions_batch','record_receipt',
                'record_debt','fund_goal'].includes(tool)) {
                const incoming = tool==='record_income' || row.type==='INCOME' || row.type==='BORROWED';
                item.balance = movement(source,row.amount,incoming);
            }
        }
        const targetId = row.toAssetId || row.targetAssetId;
        if (targetId) {
            const target = await account(ctx,targetId);
            requireValid(target.id !== row.assetId && target.currency === row.currency,'Use two different same-currency accounts');
            item.destination = target.name;
            if(tool==='record_transfer') item.destinationBalance = movement(target,row.amount,true);
        }
        if (tool === 'set_budget') {
            requireValid(row.currency === ctx.currency,'Reporting currency mismatch');
            item.previous = (await tx.userCategory.findUnique({where:{userId_name:{userId,name:row.category.toUpperCase()}}}))?.monthlyLimit ?? null;
        }
        if (tool === 'fund_goal' || tool === 'settle_debt') {
            const model = tool === 'fund_goal' ? tx.goal : tx.debt;
            const ref = await model.findUnique({where:{userId,id:row.id,deletedAt:null}});
            requireValid(ref && ref.currency === row.currency,'Invalid reference or currency');
            if (ref.targetAssetId)
                requireValid(ctx.connection.scopes.includes('transfers:write'),'Transfer permission required',403);
            item.record = ref.name || ref.personName;
            item.direction = ref.type || 'GOAL';
            item.holding = ref.targetAssetId ? (await account(ctx,ref.targetAssetId)).name : null;
            item.version = ref.updatedAt;
            if(tool==='settle_debt') item.balance = movement(await account(ctx,row.assetId),row.amount,ref.type==='LENT');
            if(ref.targetAssetId) item.destinationBalance = movement(await account(ctx,ref.targetAssetId),row.amount,true);
        }
        if (contracts[tool].scope === 'corrections:write') {
            const old = await tx.transaction.findUnique({ where:{id:row.id,userId,deletedAt:null},
                select:{type:true,amount:true,currency:true,description:true,assetId:true,toAssetId:true,
                    date:true,updatedAt:true,goalId:true,linkedDebtId:true,targetAmount:true,category:{select:{name:true}}} });
            requireValid(old && !old.goalId && !old.linkedDebtId,'Invalid or linked transaction');
            if (old.type === 'TRANSFER' && tool === 'reverse_transaction')
                requireValid(ctx.connection.scopes.includes('transfers:write'),'Transfer permission required',403);
            item.original = old;
            item.account = (await account(ctx,old.assetId)).name;
            if (old.toAssetId) item.destination = (await account(ctx,old.toAssetId)).name;
        }
        rows.push(item);
    }
    return JSON.parse(JSON.stringify(rows));
}

const canonical = v => Array.isArray(v) ? v.map(canonical) :
    v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])) : v;
const fingerprint = v => hash(JSON.stringify(canonical(v)));

async function requirePosting(tx) {
    const [control] = await tx.$queryRaw`SELECT paused FROM "ConnectControl" WHERE id=1 FOR SHARE`;
    requireValid(control?.paused === false,'Connect writes are paused',403);
}

async function execute(ctx,item,automaticSpend = null) {
    await requirePosting(ctx.tx);
    const definition = contracts[item.tool];
    requireValid(definition && ctx.connection.scopes.includes(definition.scope),'Permission revoked',403);
    const b = definition.schema.parse(item.payload);
    requireValid(fingerprint([item.tool,b]) === item.fingerprint &&
        fingerprint(await review(ctx,item.tool,b)) === fingerprint(item.preview),'Details changed. Request a fresh review.',409);
    ctx.agentActionId = item.id;
    const ids = await actions[item.tool](ctx,b);
    const posted = await ctx.tx.agentAction.update({where:{id:item.id,status:'PENDING'},data:{
        status:'POSTED',decidedAt:new Date(),result:{ids},automaticSpend
    }});
    await activity(ctx.tx,item.connectionId,item.tool,automaticSpend ? 'AUTO_POSTED' : 'POSTED',item.id);
    return receipt(posted);
}

export async function submit(ctx, tool, input) {
    const { tx,connection:c } = ctx;
    const connectionId = c.id;
    const { requestId } = input;
    const digest = fingerprint([tool,input]);
    const prior = await tx.agentAction.findUnique({where:{connectionId_requestId:{connectionId,requestId}}});
    if (prior) {
        requireValid(prior.fingerprint === digest,'Request ID already used for different data',409);
        return receipt(prior);
    }
    await requirePosting(tx);
    // An agent can reconnect after a network failure. Never post the same intent twice,
    // or return a previous grant's data to its replacement.
    const previous = await tx.agentAction.findFirst({where:{requestId,connection:{userId:ctx.userId,clientId:c.clientId}},
        select:{id:true}});
    requireValid(!previous,'This request was submitted on an earlier connection. Check history before retrying.',409);
    const pending = {connectionId,status:'PENDING',expiresAt:{gt:new Date()}};
    requireValid(await tx.agentAction.count({where:pending}) < 25,'Too many pending requests',429);
    const preview = await review(ctx,tool,input);
    const item = await tx.agentAction.create({data:{connectionId,requestId,fingerprint:digest,tool,payload:input,
        preview,expiresAt:new Date(Date.now()+15*60000)}});
    const p = c.policy;
    if (tool === 'record_expense' && p && p.assetId === input.assetId && p.currency === input.currency &&
        money(input.amount).lte(p.perExpense)) {
        const start = new Date();
        start.setUTCHours(0,0,0,0);
        const daily = await tx.agentAction.aggregate({where:{connectionId,decidedAt:{gte:start}},
            _sum:{automaticSpend:true}});
        if (money(input.amount).plus(daily._sum.automaticSpend || 0).lte(p.daily))
            return execute(ctx,item,input.amount);
    }
    await activity(tx,connectionId,tool,'PENDING',item.id);
    return receipt(item);
}

export async function decide(ctx,item,approve) {
    requireValid(item.status === 'PENDING' && item.expiresAt > new Date(),'Request already decided or expired',409);
    if (approve) return execute(ctx,item);
    await ctx.tx.agentAction.update({where:{id:item.id},data:{status:'REJECTED',decidedAt:new Date()}});
    await activity(ctx.tx,item.connectionId,item.tool,'REJECTED',item.id);
    return {status:'REJECTED'};
}
