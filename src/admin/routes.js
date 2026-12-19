import express from 'express';
import {z} from 'zod';
import db from '../config/db.js';
import {authenticated} from '../middlewares/auth.middleware.js';
import {throttle} from '../connect/security.js';
import {scopes,revoke} from '../connect/oauth.js';
import {dynamicIdentity} from '../connect/registration.js';
import {changePassword,digest,unlock} from './security.js';

const router=express.Router();
router.use((req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.get('Origin')) return res.sendStatus(403);
    next();
},authenticated,(req,res,next)=>req.user.role==='ADMIN'?next():res.sendStatus(403));
router.post('/unlock',throttle('admin',5,req=>req.user.userId,300),async(req,res)=>{
    const body=z.strictObject({password:z.string().max(128),code:z.string().regex(/^\d{6}$/)}).parse(req.body);
    const token=await unlock(req.user.userId,body.password,body.code,req.get("Authorization"));
    if(!token){
        await db.adminAudit.create({data:{actor:req.user.userId,action:'DENIED',target:'unlock'}});
        return res.sendStatus(403);
    }
    res.json({token});
});
router.use(async(req,res,next)=>{
    const token=req.get('X-Admin-Session');
    if(!token || !await db.adminSession.findFirst({where:{digest:digest(token+req.get("Authorization")),userId:req.user.userId,
        expires:{gt:new Date()}}}))return res.sendStatus(403);
    next();
});
router.post('/password',throttle('admin-password',5,req=>req.user.userId,300),async(req,res)=>{
    const session=digest(req.get('X-Admin-Session')+req.get('Authorization'));
    const changed=await changePassword(req.user.userId,session,req.body);
    res.sendStatus(changed?204:400);
});
router.post('/lock',async(req,res)=>{
    await db.adminSession.deleteMany({where:{digest:digest(req.get('X-Admin-Session')+req.get('Authorization'))}});
    res.sendStatus(204);
});
router.get('/overview',async(req,res)=>{
    const [[counts],recent,trend]=await Promise.all([
        db.$queryRaw`
            SELECT count(*)::int AS users, count(*) FILTER(WHERE NOT "isActive")::int AS suspended,
              (SELECT count(*)::int FROM "AgentConnection" WHERE "revokedAt" IS NULL AND "activatedAt" IS NOT NULL AND "expiresAt" > (now() AT TIME ZONE 'UTC')) AS connections,
              (SELECT count(*)::int FROM "Journal") AS journals,
              (SELECT count(*)::int FROM "ClientReview" WHERE status='BLOCKED') AS blocked,
              (SELECT paused FROM "ConnectControl" WHERE id=1) AS paused
            FROM "User" WHERE "deletedAt" IS NULL AND role='USER'`,
        db.adminAudit.findMany({orderBy:{id:'desc'},take:5,select:{created:true,action:true,target:true}}),
        db.$queryRaw`
          WITH days AS (
            SELECT (now() AT TIME ZONE 'UTC')::date - n AS day FROM generate_series(0,6) n
          ), signups AS (
            SELECT "createdAt"::date AS day, count(*) AS total FROM "User"
            WHERE role='USER' AND "createdAt">=(SELECT min(day) FROM days) GROUP BY 1
          ), grants AS (
            SELECT "activatedAt"::date AS day, count(*) AS total FROM "AgentConnection"
            WHERE "activatedAt">=(SELECT min(day) FROM days) GROUP BY 1
          )
          SELECT to_char(days.day,'YYYY-MM-DD') AS day, coalesce(signups.total,0)::int AS users,
                 coalesce(grants.total,0)::int AS connections
          FROM days LEFT JOIN signups USING(day) LEFT JOIN grants USING(day) ORDER BY days.day`]);
    res.json({...counts,recent,trend});
});
const offset=req=>z.coerce.number().int().min(0).max(1000000).parse(req.query.offset??0);
const search=req=>z.string().trim().max(128).parse(req.query.search??'');
router.get('/audit',async(req,res)=>{
    const term=search(req);
    // Match the labels displayed in WinUI, including the masked admin target.
    res.json(await db.$queryRaw`
        SELECT action, created, target FROM (
            SELECT id, action, created,
                CASE WHEN action IN ('CREATE_ADMIN','UNLOCK') THEN 'Admin Center' ELSE target END AS target
            FROM "AdminAudit"
        ) AS history
        WHERE strpos(lower(replace(action,'_',' ')),lower(${term})) > 0
           OR strpos(lower(target),lower(${term})) > 0
        ORDER BY id DESC LIMIT 20 OFFSET ${offset(req)}`);
});
const textField=z.string().trim().min(1).max(100).regex(/^[^\p{C}]+$/u);
router.get('/users',async(req,res)=>{
    const filter=z.enum(['all','active','suspended','deleted']).parse(req.query.filter??'all');
    const match={contains:search(req),mode:'insensitive'};
    const users=await db.user.findMany({
        where:{role:'USER',deletedAt:filter==='deleted'?{not:null}:null,
            isActive:filter==='all'?undefined:filter==='active',
            OR:[{email:match},{firstName:match},{lastName:match}]},
        take:20,skip:offset(req),orderBy:[{createdAt:'desc'},{id:'asc'}],
        select:{id:true,email:true,firstName:true,lastName:true,isActive:true,deletedAt:true,lastLoginAt:true}
    });
    res.json(users);
});
const userChange=z.union([
    z.strictObject({id:z.uuid(),active:z.boolean()}).transform(({id,active})=>({id,action:active?'RESTORE':'SUSPEND'})),
    z.strictObject({id:z.uuid(),action:z.enum(['DELETE','RECOVER','REVOKE'])}),
    z.strictObject({id:z.uuid(),action:z.literal('EDIT'),firstName:textField.max(80),lastName:textField.max(80).or(z.literal(''))})
]);
router.post('/users',async(req,res)=>{
    const {id,action,firstName,lastName}=userChange.parse(req.body);
    const invalidates=['DELETE','SUSPEND','REVOKE'].includes(action);
    const data={
        EDIT:{firstName,lastName:lastName||null},
        SUSPEND:{isActive:false},RESTORE:{isActive:true},
        DELETE:{isActive:false,deletedAt:new Date()},
        RECOVER:{isActive:false,deletedAt:null},REVOKE:{}
    }[action];
    if(invalidates)data.authVersion={increment:1};
    await db.$transaction(async tx=>{
        await tx.user.update({where:{id,role:'USER',deletedAt:action==='RECOVER'?{not:null}:null},data});
        if(invalidates){
            await tx.refreshToken.deleteMany({where:{userId:id}});
            const links=await tx.agentConnection.findMany({where:{userId:id,revokedAt:null},select:{id:true}});
            for(const link of links)await revoke(tx,link.id);
        }
        await tx.adminAudit.create({data:{actor:req.user.userId,target:id,action}});
    },{isolationLevel:'Serializable'});
    res.sendStatus(204);
});
router.get('/clients',async(req,res)=>{
    const records=await db.agentConnection.groupBy({by:['redirectUri'],where:{clientId:{startsWith:'rs1.'},activatedAt:{not:null},redirectUri:{contains:search(req),mode:'insensitive'}},
        orderBy:{redirectUri:'asc'},take:20,skip:offset(req)});
    const policies=await db.clientReview.findMany({where:{callback:{in:records.map(r=>r.redirectUri)}}});
    res.json({permissions:scopes,clients:records.map(({redirectUri:callback})=>policies.find(p=>p.callback===callback)
        ??{callback,status:'UNVERIFIED',scopes:[],evidence:''})});
});
router.post('/clients',async(req,res)=>{
    const input=z.strictObject({callback:z.string().max(1024),status:z.enum(['VERIFIED','BLOCKED','UNVERIFIED']),
        scopes:z.array(z.enum(Object.keys(scopes))).max(8),evidence:z.string().trim().min(12).max(500)}).parse(req.body);
    const {callback,status}=input;
    if(status!=='VERIFIED')input.scopes=[];
    if(status==='VERIFIED' && !input.scopes.some(v=>v.endsWith(':read')))return res.sendStatus(400);
    const link=await db.agentConnection.findFirst({where:{redirectUri:callback,clientId:{startsWith:'rs1.'},activatedAt:{not:null}}});
    if(!link || !dynamicIdentity({discovery:true,origin:process.env.CONNECT_ORIGIN},link.clientId,callback))return res.sendStatus(400);
    await db.$transaction(async tx=>{
        await tx.clientReview.upsert({where:{callback},create:input,update:{...input,updated:new Date()}});
        const active=await tx.agentConnection.findMany({where:{redirectUri:callback,clientId:{startsWith:'rs1.'},revokedAt:null},select:{id:true}});
        for(const c of active)await revoke(tx,c.id);
        await tx.adminAudit.create({data:{actor:req.user.userId,action:status,target:callback+' '+input.scopes.join(' ')}});
    },{isolationLevel:'Serializable'});
    res.sendStatus(204);
});
router.get('/control',async(req,res)=>res.json(await db.connectControl.findUniqueOrThrow({where:{id:1}})));
router.post('/control',async(req,res)=>{
    const {paused}=z.strictObject({paused:z.boolean()}).parse(req.body);
    await db.$transaction([
        db.connectControl.update({where:{id:1},data:{paused}}),
        db.adminAudit.create({data:{actor:req.user.userId,action:paused?'PAUSE':'RESUME',target:'Connect writes'}})
    ]);
    res.sendStatus(204);
});
router.get('/health',async(req,res)=>{
    const [stats]=await db.$queryRaw`
        SELECT count(*)::int AS journals,
        count(*) FILTER (WHERE coalesce(lines,0) <> expected)::int AS incomplete,
        count(*) FILTER (WHERE unbalanced)::int AS unbalanced
        FROM (
          SELECT j.id,j."lineCount" AS expected,sum(e.lines) AS lines,bool_or(e.net<>0) AS unbalanced
          FROM "Journal" j LEFT JOIN (
            SELECT "journalId", currency, sum(amount) AS net,count(*) AS lines
            FROM "LedgerEntry" GROUP BY "journalId",currency
          ) e ON e."journalId"=j.id GROUP BY j.id
        ) totals`;
    res.json(stats);
});
for(const [route,field,length] of [['country','name',2],['currency','label',3]]){
    const codeSchema=z.string().length(length).regex(/^[A-Z]+$/).refine(v=>v!=='UK');
    router.get('/'+route,async(req,res)=>{
        const match={contains:search(req),mode:'insensitive'};
        const fields=route==='currency'?['code',field,'symbol']:['code',field];
        res.json(await db[route].findMany({where:{OR:fields.map(key=>({[key]:match}))},
            orderBy:{code:'asc'},take:20,skip:offset(req)}));
    });
    router.post('/'+route,async(req,res)=>{
        const input=z.union([
            z.strictObject({code:codeSchema,label:textField,previous:z.string().max(200)}),
            z.strictObject({code:codeSchema,action:z.literal('DELETE'),previous:z.string().max(200)}),
            route==='country'
                ? z.strictObject({code:codeSchema,action:z.literal('CREATE'),label:textField,defaultCurrencyCode:z.string().regex(/^[A-Z]{3}$/)})
                : z.strictObject({code:codeSchema,action:z.literal('CREATE'),label:textField,symbol:textField.max(16),decimals:z.number().int().min(0).max(4)})
        ]).parse(req.body);
        const {action='RENAME',code,label,previous}=input;
        if(action==='DELETE' && ['IN','INR'].includes(code))return res.sendStatus(409);
        await db.$transaction(async tx=>{
            const where={code,[field]:previous};
            if(action==='CREATE'){
                const data=route==='country'
                    ? {code,name:label,defaultCurrencyCode:input.defaultCurrencyCode,
                        currencies:{create:{currency:{connect:{code:input.defaultCurrencyCode}}}}}
                    : {code,label,symbol:input.symbol,decimals:input.decimals};
                await tx[route].create({data});
            }else if(action==='DELETE'){
                const relations=route==='country'?['users']:
                    ['countries','defaults','users','assets','transactions','reporting','plans','goals','debts','entries'];
                const unused=Object.fromEntries(relations.map(key=>[key,{none:{}}]));
                const result=await tx[route].deleteMany({where:{...where,...unused}});
                if(!result.count)throw Object.assign(new Error('In use or changed'),{code:'P2003'});
            }else{
                await tx[route].update({where,data:{[field]:label}});
            }
            await tx.adminAudit.create({data:{actor:req.user.userId,action,
                target:[route,code,previous,label].filter(Boolean).join(' · ')}});
        });
        res.sendStatus(204);
    });
}
router.use((err,req,res,next)=>{
    const status=err instanceof z.ZodError?400:err.code==='P2025'?404:
        ['P2002','P2003','P2034'].includes(err.code)?409:500;
    res.sendStatus(status);
});
export default router;
