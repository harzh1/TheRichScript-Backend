import { z } from 'zod';
import { account, money, requireValid } from '../services/accounting.service.js';
import { createTransaction, updateTransaction, deleteTransaction } from '../services/transaction.service.js';
import { createAsset } from '../services/asset.service.js';
import { createGoal, addFundsToGoal } from '../services/goal.service.js';
import { createDebt, settleDebt } from '../services/debt.service.js';
import { save } from '../services/plan.service.js';
import { resolveCategoryId } from '../services/classification.service.js';
import { activity, hash } from './oauth.js';
import { receipt } from './queries.js';

const id = z.uuid();
const label = z.string().trim().min(1).max(120).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const currency = z.string().regex(/^[A-Z]{3}$/);
const amount = z.string().regex(/^(?:0|[1-9]\d{0,14})(?:\.\d{1,4})?$/).refine(v => money(v,true).gt(0));
const date = z.iso.datetime({ offset:true });
const payment = { assetId:id, amount, currency };
const entry = { ...payment, date, description:label, category:label };
const frequency = z.enum(['DAILY','WEEKLY','MONTHLY','YEARLY']);
export const policySchema = z.strictObject({ assetId:id, currency, perExpense:amount, daily:amount });
const propose = (scope, description, shape, execute) => ({ scope, description,
    schema:z.strictObject({ requestId:id, ...shape }), execute });
const plan = (description, shape, execute) => propose('planning:write',description,shape,execute);
const single = fn => async (ctx,b) => [(await fn(ctx,{body:b, params:{id:b.id}})).id];
const book = (ctx,b,type) => createTransaction(ctx,{body:{ ...b,type }});
const corrections = (description,shape,fn) => propose('corrections:write',description,{id,...shape},single(fn));
export const actions = {
    record_expense: propose('entries:write','Record a single expense from an explicit account.',entry,
        async (ctx,b) => [(await book(ctx,b,'EXPENSE')).id]),
    record_income: propose('entries:write','Record a single income entry.',{...entry,incomeSource:label.optional()},
        async (ctx,b) => [(await book(ctx,b,'INCOME')).id]),
    record_transactions_batch: propose('entries:write','Propose up to 20 expenses and incomes as one atomic batch.',
        { entries:z.array(z.strictObject({...entry,type:z.enum(['EXPENSE','INCOME'])})).min(1).max(20) },
        async (ctx,b) => {
            const ids = [];
            for (const row of b.entries) ids.push((await book(ctx,row,row.type)).id);
            return ids;
        }),
    record_receipt: propose('entries:write','Propose one receipt total extracted by the client. Never submit both total and lines.',
        { ...entry, receiptReference:label }, async (ctx,b) =>
            [(await book(ctx,{...b,description:b.description+' · '+b.receiptReference},'EXPENSE')).id]),
    record_transfer: propose('transfers:write','Record a same-currency transfer, without sending money.',
        {...payment,toAssetId:id,description:label,date},async (ctx,b) => [(await book(ctx,b,'TRANSFER')).id]),
    update_transaction: corrections('Correct a description or category without changing balances.',
        { description:label, category:label },updateTransaction),
    reverse_transaction: corrections('Reverse an unlinked transaction using its original ledger entries.',{},deleteTransaction),
    create_account: plan('Create a financial account with an opening balance.',
        { name:label,type:label,currency,value:z.union([z.literal('0'),amount]) },single(createAsset)),
    create_goal: plan('Create a savings goal.',{ name:label,currency,targetAmount:amount,expectedDate:date },single(createGoal)),
    fund_goal: plan('Record funding of a savings goal.',{ id,...payment },single(addFundsToGoal)),
    record_debt: plan('Record a loan and its opening movement.',{ ...payment,type:z.enum(['LENT','BORROWED']),
        personName:label,dueDate:date.optional() },single(createDebt)),
    settle_debt: plan('Record a partial or complete repayment.',{id,...payment},single(settleDebt)),
    create_subscription: plan('Create a recurring expense. Future entries run automatically when scheduling is enabled.',
        {...payment,name:label,category:label,frequency,nextDueDate:date},
        (ctx,b) => single(save)(ctx,{...b,type:'RECURRING',txType:'EXPENSE'})),
    create_scheduled_transaction: plan('Schedule recurring entries. Future entries run automatically.',
        {...payment,name:label,category:label,frequency,nextDueDate:date,txType:z.enum(['INCOME','EXPENSE','TRANSFER']),
            targetAssetId:id.optional()},(ctx,b) => single(save)(ctx,{...b,type:'RECURRING'})),
    set_budget: plan('Set a monthly category budget in reporting currency.',{category:label,currency,monthlyLimit:amount},
        async ({tx,userId},b) => {
            const categoryId = await resolveCategoryId(tx,userId,b.category);
            await tx.userCategory.update({where:{id:categoryId,userId},data:{monthlyLimit:b.monthlyLimit}});
            return [categoryId];
        }),
    create_income_source: plan('Create an income source.',{name:label,type:z.enum(['PASSIVE','ACTIVE']),isFixed:z.boolean()},
        async ({tx,userId},b) => [(await tx.incomeSource.create({ data:{userId,name:b.name,type:b.type,isFixed:b.isFixed} })).id])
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
        }
        const targetId = row.toAssetId || row.targetAssetId;
        if (targetId) {
            const target = await account(ctx,targetId);
            requireValid(target.id !== row.assetId && target.currency === row.currency,'Use two different same-currency accounts');
            item.destination = target.name;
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
        }
        if (actions[tool].scope === 'corrections:write') {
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

async function execute(ctx,item,automaticSpend = null) {
    const definition = actions[item.tool];
    requireValid(definition && ctx.connection.scopes.includes(definition.scope),'Permission revoked',403);
    const b = definition.schema.parse(item.payload);
    requireValid(fingerprint([item.tool,b]) === item.fingerprint &&
        fingerprint(await review(ctx,item.tool,b)) === fingerprint(item.preview),'Details changed. Request a fresh review.',409);
    ctx.agentActionId = item.id;
    const ids = await definition.execute(ctx,b);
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
