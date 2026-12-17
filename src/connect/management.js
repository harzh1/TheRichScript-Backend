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
        select:{id:true,clientId:true,clientName:true,redirectUri:true,resource:true,expiresAt:true}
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
    return {revision:(last?.id || '')+'-'+ids.length,postedRevision:posted?.id || '',pending};
};

export function management(cfg) {
    const router = express.Router();
    router.use(protect);
    const own = fn => async (req,res) => {
        const data = await runFinancial(req.user.userId, ctx => fn(ctx,req));
        res.json({success:true,data});
    };
    router.get('/changes',async (req,res) => res.json({success:true,data:await changes(req.user.userId,cfg)}));
    router.get('/',own(async ({tx,userId}) => {
        const active = {userId,revokedAt:null,activatedAt:{not:null},expiresAt:{gt:new Date()}};
        const grants = await tx.agentConnection.findMany({where:active,orderBy:{createdAt:'desc'}});
        const connections = grants.filter(g=>allowed(cfg,g)).map(({id,clientName,scopes,activatedAt,expiresAt,policy}) =>
            ({id,clientName,scopes,activatedAt,expiresAt,policy}));
        const pending = await tx.agentAction.findMany({where:{connectionId:{in:connections.map(c=>c.id)},
            status:'PENDING',expiresAt:{gt:new Date()}},orderBy:{createdAt:'desc'},
            select:{id:true,tool:true,connectionId:true,preview:true,expiresAt:true,fingerprint:true}});
        const history = await tx.agentActivity.findMany({where:{connection:{userId}},take:40,
            select:{connection:{select:{clientName:true}},tool:true,event:true,createdAt:true,actionId:true},
            orderBy:{createdAt:'desc'}});
        return {connections,pending,history,permissions:scopes,resource:cfg.resource};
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
            requireValid(next.includes('entries:write') && money(policy.perExpense).lte(policy.daily),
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
