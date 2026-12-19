import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { get } from 'node:https';
import { z } from 'zod';
import { config } from '../config/config.js';
import db from '../config/db.js';
import { throttle } from './security.js';

const blocked = new BlockList();
for (const cidr of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8',
    '169.254.0.0/16','172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24',
    '192.168.0.0/16','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3',
    '168.63.129.16/32']) {
    const [ip, bits] = cidr.split('/');
    blocked.addSubnet(ip, Number(bits));
}

export function publicAddress(ip) {
    return isIP(ip) === 4 && !blocked.check(ip);
}

function endpoint(value, document = false) {
    if (typeof value !== 'string' || value.length > 1024 || !URL.canParse(value)) return;
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || value.includes('#') ||
        u.href !== value || isIP(u.hostname) || !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(u.hostname) ||
        /\.(localhost|internal|local|home|arpa)$/.test(u.hostname)) return;
    if (document && (u.pathname === '/' || u.search)) return;
    if (['state','code','iss','error'].some(key=>u.searchParams.has(key))) return;
    return u;
}

const metadata = z.object({
    redirect_uris: z.array(z.string().refine(v=>!!endpoint(v))).min(1).max(5),
    grant_types: z.array(z.enum(['authorization_code','refresh_token'])).max(2)
        .refine(v=>v.includes('authorization_code')).default(['authorization_code','refresh_token']),
    response_types: z.tuple([z.literal('code')]).default(['code']),
    token_endpoint_auth_method: z.literal('none').default('none'),
    client_secret: z.never().optional()
});

// IDs bind each exact callback to this issuer. No public registration table to flood.
// The client name is never trusted, and IDs alone confer no access.
function signature(origin, nonce, redirect) {
    return createHmac('sha256',config.jwtSecret)
        .update(JSON.stringify(['richscript-dcr-v1',origin,nonce,redirect])).digest('base64url');
}

export function register(origin, input) {
    const parsed = metadata.safeParse(input);
    if (!parsed.success) return null;
    const nonce = randomBytes(16).toString('base64url');
    const tags = parsed.data.redirect_uris.map(uri=>signature(origin,nonce,uri));
    return {...parsed.data,client_id:['rs1',nonce,...tags].join('.'),client_id_issued_at:Math.floor(Date.now()/1000)};
}

function signed(origin,id,redirect) {
    if (!/^rs1\.[\w-]{22}(?:\.[\w-]{43}){1,5}$/.test(id)) return false;
    const [,nonce,...tags] = id.split('.');
    const expected = Buffer.from(signature(origin,nonce,redirect));
    return tags.some(tag=>timingSafeEqual(Buffer.from(tag),expected));
}

// Resolve once and connect to that exact public address. Keep TLS hostname validation.
// No redirects, cookies, proxy, compression or connection reuse.
async function fetchDocument(url) {
    const resolver = new Resolver({timeout:1500,tries:1});
    const ips = await resolver.resolve4(url.hostname);
    if (!ips.length || !ips.every(publicAddress)) throw Error('Unsupported network');
    return new Promise((resolve,reject)=>{
        const req = get(url,{agent:false,family:4,lookup:(_host,_opts,done)=>done(null,ips[0],4),
            signal:AbortSignal.timeout(3000),headers:{Accept:'application/json'}}, res=>{
            if (res.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(res.headers['content-type'] || '')) {
                res.destroy();
                return reject(Error('Invalid metadata response'));
            }
            const chunks=[];
            let size=0;
            res.on('error',reject);
            res.on('data',chunk=>{
                size+=chunk.length;
                if (size>16384) res.destroy(Error('Metadata too large'));
                else chunks.push(chunk);
            });
            res.on('end',()=>{
                try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
                catch (error) { reject(error); }
            });
        });
        req.on('error',reject);
    });
}

export function dynamicIdentity(cfg,id,redirect) {
    if (!cfg.discovery) return;
    const callback=endpoint(redirect);
    if (!callback || callback.origin===cfg.origin) return;
    const doc=endpoint(id,true);
    if (doc ? doc.origin!==callback.origin : !signed(cfg.origin,id,redirect)) return;
    return {id,name:callback.hostname,redirects:[redirect],unverified:true,doc};
}

export async function resolveClient(cfg,id,redirect,load=fetchDocument) {
    if (cfg.clients.has(id)) return cfg.clients.get(id);
    const client=dynamicIdentity(cfg,id,redirect);
    if (!client?.doc) return client;
    try {
        const body=await load(client.doc);
        if (body.client_id!==id || !metadata.parse(body).redirect_uris.includes(redirect)) return;
        return client;
    } catch { return; }
}

export function registrationRoutes(router,cfg,scopes) {
    if (!cfg.discovery) return;
    router.post('/oauth/register',throttle('registration',12),throttle('registration-global',120,()=>cfg.origin),
        async (req,res)=>{
            const registration=register(cfg.origin,req.body);
            if (!registration || registration.redirect_uris.some(uri=>new URL(uri).origin===cfg.origin))
                return res.status(400).json({error:'invalid_client_metadata'});
            const policies=await db.clientReview.findMany({where:{callback:{in:registration.redirect_uris}}});
            if(policies.some(p=>p.status==='BLOCKED')) return res.status(400).json({error:'invalid_redirect_uri'});
            const granted=registration.redirect_uris.length===1 && policies[0]?.status==='VERIFIED'
                ? policies[0].scopes : Object.keys(scopes).filter(k=>k.endsWith(':read'));
            res.status(201).json({...registration,scope:granted.join(' ')});
        });
    router.all('/oauth/authorize',(req,res,next)=>{
        if (typeof req.query.client_id!=='string' || !endpoint(req.query.client_id,true)) return next();
        return throttle('metadata',16)(req,res,()=>throttle('metadata-global',60,()=>cfg.origin)(req,res,next));
    });
}
