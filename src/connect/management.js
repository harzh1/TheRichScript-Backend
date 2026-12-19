import { notify, subscribe } from './changes.js';
import express from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { protect } from '../middlewares/auth.middleware.js';
import { account, money, requireValid, runFinancial } from '../services/accounting.service.js';
import { activity, allowed, revoke, scopes } from './oauth.js';
import { policySchema } from '../../connect/contracts.js';
import { decide, precision } from './actions.js';
import prisma from '../config/db.js';

const changes = async (userId,cfg) => {
    const active = await prisma.agentConnection.findMany({
        where:{userId,revokedAt:null,activatedAt:{not:null},expiresAt:{gt:new Date()}},
        select:{id:true,verifiedCallback:true,clientId:true,clientName:true,redirectUri:true,resource:true,expiresAt:true,scopes:true,policy:true}
    });
    const ids = active.filter(c => allowed(cfg,c)).map(c=>c.id);
    const latest = events => prisma.agentActivity.findFirst({
        where:{connection:{userId},event:{in:events}},
        orderBy:[{createdAt:'desc'},{id:'desc'}],select:{id:true}
    });
    // A newer pending request must not hide a posting between two desktop checks.
    const writes = ['POSTED','AUTO_POSTED'];
    const [last,posted,pending] = await Promise.all([
        latest([...writes,'PENDING','REJECTED','REVOKED','CONNECTED','PERMISSIONS']),
        latest(writes),
        prisma.agentAction.count({where:{connectionId:{in:ids},status:'PENDING',expiresAt:{gt:new Date()}}})
    ]);
    return {revision:(last?.id || '')+'-'+ids.length+'-'+pending,supportsWait:true,postedRevision:posted?.id || '',pending};
};

export function management(cfg) {
    const router = express.Router();
    router.use(protect);
    const own = fn => async (req,res) => {
        const data = await runFinancial(req.user.userId, ctx => fn(ctx,req));
        if (req.method !== 'GET') notify(req.user.userId);
        res.json({success:true,data});
    };
    router.get('/changes',async (req,res)=>{
        const {userId} = req.user;
        const since = z.string().min(1).max(96).optional().parse(req.query.since);
        const subscription = since && subscribe(userId,res);
        if (since && !subscription) return res.set('Retry-After','30').sendStatus(429);
        try {
            const data = await changes(userId,cfg);
            if (!subscription || since !== data.revision) return res.json({success:true,data});
            await subscription.ready;
            if (res.destroyed) return;
            let authorized = false;
            await protect(req,res,()=>{ authorized = true; });
            if (authorized) {
                if (req.user.userId !== userId) return res.sendStatus(401);
                res.json({success:true,data:await changes(userId,cfg)});
            }
        } finally { subscription?.close(); }
    });
    router.get('/',own(async ({tx,userId}) => {
        const active = {userId,revokedAt:null,activatedAt:{not:null},expiresAt:{gt:new Date()}};
        const grants = await tx.agentConnection.findMany({where:active,orderBy:{createdAt:'desc'},
            include:{events:{where:{event:{in:['READ','PENDING','AUTO_POSTED']}},orderBy:{createdAt:'desc'},take:1,select:{createdAt:true}}}});
        const connections = grants.filter(g=>allowed(cfg,g)).map(({id,verifiedCallback,clientId,clientName,scopes,activatedAt,expiresAt,policy,events}) =>
            ({id,clientName,registered:verifiedCallback||cfg.clients.has(clientId),scopes,activatedAt,expiresAt,policy,lastUsedAt:events[0]?.createdAt ?? null}));
        const pending = await tx.agentAction.findMany({where:{connectionId:{in:connections.map(c=>c.id)},
            status:'PENDING',expiresAt:{gt:new Date()}},orderBy:{createdAt:'desc'},
            select:{id:true,tool:true,connectionId:true,preview:true,expiresAt:true,fingerprint:true}});
        const history = await tx.agentActivity.findMany({where:{connection:{userId}},take:40,
            select:{connection:{select:{clientName:true}},tool:true,event:true,createdAt:true,actionId:true},
            orderBy:{createdAt:'desc'}});
        const entries = await tx.agentAction.findMany({
            where:{connection:{userId},id:{in:history.map(h=>h.actionId).filter(Boolean)}},
            select:{id:true,preview:true}
        });
        const amounts = new Map(entries.map(({id,preview})=>{
            const [entry] = preview;
            return [id,preview.length===1 && entry.amount && entry.currency ? entry.currency+' '+entry.amount : null];
        }));
        return {connections,pending,history:history.map(h=>({...h,amount:amounts.get(h.actionId)})),permissions:scopes,resource:cfg.resource};
    }));
    router.delete('/:id',own(async ({tx,userId},req) => {
        const c = await tx.agentConnection.findUnique({where:{id:z.uuid().parse(req.params.id),userId}});
        requireValid(c,'Unknown connection',404);
        await revoke(tx,c.id);
        return {revoked:true};
    }));
    // A grant can only lose permissions. Reconnect with consent to add privileges.
    router.put('/:id',own(async (ctx,req) => {
        const {tx,userId} = ctx;
        const c = await tx.agentConnection.findUnique({where:{id:z.uuid().parse(req.params.id),userId}});
        requireValid(allowed(cfg,c) && c.activatedAt,'Unknown connection',404);
        const {scopes:next,policy} = z.strictObject({scopes:z.array(z.string()).min(1).max(8),
            policy:policySchema.nullable().default(null)}).parse(req.body);
        requireValid(new Set(next).size === next.length && next.every(s=>c.scopes.includes(s)), 'Reconnect to grant new permissions',403);
        if (policy) {
            requireValid(cfg.clients.has(c.clientId) && next.includes('entries:write') && money(policy.perExpense).lte(policy.daily),
                'Invalid expense permissions or limits');
            const source = await account(ctx,policy.assetId);
            requireValid(source.currency === policy.currency,'Account currency mismatch');
            await precision(tx,policy.currency,[policy.perExpense,policy.daily]);
        }
        await tx.agentConnection.update({where:{id:c.id},data:{scopes:next,policy:policy ?? Prisma.DbNull}});
        await tx.agentAction.updateMany({where:{connectionId:c.id,status:'PENDING'},
            data:{status:'CANCELLED',decidedAt:new Date()}});
        await activity(tx,c.id,'connection','PERMISSIONS');
        return {updated:true};
    }));
    router.post('/requests/:id',own(async (ctx,req) => {
        const decision = z.strictObject({approve:z.boolean(),fingerprint:z.string().length(64)}).parse(req.body);
        const item = await ctx.tx.agentAction.findFirst({where:{id:z.uuid().parse(req.params.id),
            connection:{userId:ctx.userId}},include:{connection:true}});
        requireValid(item && allowed(cfg,item.connection) && item.connection.activatedAt,'Unknown request',404);
        requireValid(item.fingerprint === decision.fingerprint,'Review changed',409);
        ctx.connection = item.connection;
        return decide(ctx,item,decision.approve);
    }));
    return router;
}
