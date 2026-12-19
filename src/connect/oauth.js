import { dynamicIdentity, registrationRoutes, resolveClient } from './registration.js';
import { notify } from './changes.js';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import { throttle, alert } from './security.js';
import { z } from 'zod';
import prisma from '../config/db.js';
import { runFinancial, requireValid } from '../services/accounting.service.js';

export const scopes = {
    'accounts:read': 'View accounts and balances',
    'transactions:read': 'Read transaction history, descriptions and categories',
    'analytics:read': 'View spending and income summaries',
    'planning:read': 'View budgets, goals, debts, income sources and schedules',
    'entries:write': 'Propose expense and income entries',
    'transfers:write': 'Propose transfers between your accounts',
    'corrections:write': 'Propose changes and reversals',
    'planning:write': 'Propose budgets, goals, debts, accounts, income sources and recurring entries'
};

const random = () => randomBytes(32).toString('base64url');
export const hash = s => createHash('sha256').update(s).digest('hex');
export const activity = (tx, connectionId, tool, event, actionId) =>
    tx.agentActivity.create({ data: { connectionId, tool, event, actionId } });
const validUrl = (s, callback = false) => {
    const url = new URL(s);
    return !url.username && !url.password && !url.hash && !s.includes('#') &&
        (url.protocol === 'https:' || ((callback || process.env.NODE_ENV !== 'production') &&
            url.protocol === 'http:' && url.hostname === '127.0.0.1'));
};

export function settings(origin, registrations) {
    if (!validUrl(origin) || origin !== new URL(origin).origin) throw Error('Invalid CONNECT_ORIGIN');
    const discovery = process.env.CONNECT_DISCOVERY === 'true' ||
        (process.env.RICHSCRIPT_ENV === 'staging' && process.env.CONNECT_DISCOVERY !== 'false');
    const clients = z.array(z.strictObject({
        id: z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/),
        name: z.string().trim().min(1).regex(/^[A-Za-z0-9 ._-]{1,64}$/),
        redirects: z.array(z.string().url().refine(s => validUrl(s,true))).min(1)
    })).min(discovery ? 0 : 1).parse(registrations);
    if (process.env.NODE_ENV === 'production' && Buffer.byteLength(process.env.JWT_SECRET || '') < 32)
        throw Error('Production Connect requires a strong JWT_SECRET of at least 32 bytes');
    const byId = new Map(clients.map(c => [c.id, c]));
    if (byId.size !== clients.length) throw Error('Duplicate Connect client');
    if (discovery && Buffer.byteLength(process.env.JWT_SECRET || '') < 32) throw Error('Discovery requires a strong JWT_SECRET');
    return { origin, resource: origin + '/mcp', clients: byId, discovery };
}

export function allowed(cfg, grant) {
    if (!grant || grant.revokedAt || grant.expiresAt <= new Date() || grant.resource !== cfg.resource) return false;
    const client = cfg.clients.get(grant.clientId) ?? dynamicIdentity(cfg,grant.clientId,grant.redirectUri);
    return client?.name === grant.clientName && client.redirects.includes(grant.redirectUri) &&
        (!client.unverified || (!grant.policy && ((grant.verifiedCallback && grant.clientId.startsWith('rs1.')) || grant.scopes.every(s=>Object.hasOwn(scopes,s) && s.endsWith(':read')))));
}

export async function revoke(tx, id) {
    const { count } = await tx.agentConnection.updateMany({ where: { id, revokedAt: null },
        data: { revokedAt: new Date(), codeHash: null, challenge: null } });
    if (count) {
        await tx.agentAction.updateMany({ where: { connectionId: id, status: 'PENDING' },
            data: { status: 'CANCELLED', decidedAt: new Date() } });
        await activity(tx, id, 'connection', 'REVOKED');
    }
}

const request = z.object({
    response_type: z.literal('code'), client_id: z.string(), redirect_uri: z.string(),
    resource: z.string(), code_challenge: z.string().regex(/^[\w-]{43}$/),
    code_challenge_method: z.literal('S256'), state: z.string().max(1024).optional(),
    scope: z.string().max(512).default('accounts:read')
});
const verifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);
const grantSchema = z.discriminatedUnion('grant_type', [
    z.object({ grant_type: z.literal('authorization_code'), client_id: z.string(), resource: z.string(),
        code: z.string().length(43), redirect_uri: z.string(), code_verifier: verifier }),
    z.object({ grant_type: z.literal('refresh_token'), client_id: z.string(), resource: z.string().optional(),
        refresh_token: z.string().length(43), scope: z.string().optional() })
]);

async function exchange(cfg, input) {
    const initial = input.grant_type === 'authorization_code';
    const lookup = initial ? { codeHash: hash(input.code) } :
        { tokens: { some: { refreshHash: hash(input.refresh_token) } } };
    const grant = await prisma.agentConnection.findFirst({ where: { ...lookup, clientId: input.client_id } });
    if (!allowed(cfg, grant) || (input.resource && input.resource !== cfg.resource)) return;
    const result = await runFinancial(grant.userId, async ({ tx }) => {
        const current = await tx.agentConnection.findUnique({ where: { id: grant.id } });
        if (!allowed(cfg, current)) return null;
        if (initial) {
            if (current.codeHash !== lookup.codeHash || current.redirectUri !== input.redirect_uri ||
                current.challenge !== createHash('sha256').update(input.code_verifier).digest('base64url')) return null;
            await tx.agentConnection.update({ where: { id: grant.id }, data: {
                codeHash: null, challenge: null, activatedAt: new Date(), expiresAt: new Date(Date.now()+30*86400000)
            } });
            await activity(tx, grant.id, 'connection', 'CONNECTED');
        } else {
            const token = await tx.agentToken.findUnique({ where: { refreshHash: hash(input.refresh_token) } });
            if (!token || token.connectionId !== grant.id) return null;
            if (token.rotatedAt) {
                // Commit the family revocation even though the exchange fails.
                alert('refresh_replay',1);
                await revoke(tx, grant.id);
                return null;
            }
            if (input.scope && input.scope !== current.scopes.join(' ')) return null;
            await tx.agentToken.update({ where: { accessHash: token.accessHash }, data: { rotatedAt: new Date() } });
        }
        const access = random(), refresh = random();
        await tx.agentToken.create({ data: { connectionId: grant.id, accessHash: hash(access),
            refreshHash: hash(refresh), expiresAt: new Date(Date.now() + 600000) } });
        return { access_token: access, refresh_token: refresh, token_type: 'Bearer',
            expires_in: 600, scope: current.scopes.join(' ') };
    });
    if (initial || !result) notify(grant.userId);
    return result;
}

export async function authenticate(tx, cfg, digest) {
    const token = await tx.agentToken.findUnique({ where: { accessHash: digest }, include: {
        connection: { include: { user: { select: { isActive: true, deletedAt: true } } } }
    } });
    const c = token?.connection;
    if (!allowed(cfg, c) || !c.activatedAt || !c.user.isActive || c.user.deletedAt ||
        token.rotatedAt || token.expiresAt <= new Date()) return null;
    return c;
}

function page(title,body) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title} · RichScript Connect</title><style>
    :root{color-scheme:light dark;--bg:#f2f5f6;--panel:white;--accent:#006a70;--muted:#495960;--line:#d9e2e4}
    @media(prefers-color-scheme:dark){:root{--bg:#191b1d;--panel:#25282b;--accent:#8ce0e0;--muted:#c0cace;--line:#45494d}}
    *{box-sizing:border-box}body{margin:0;background:var(--bg);font:15px/1.5 "Segoe UI",system-ui,sans-serif}
    main{max-width:32rem;margin:clamp(12px,4vh,48px) auto;padding:clamp(16px,4vw,30px);border:1px solid var(--line);background:var(--panel);border-radius:16px}
    strong{color:var(--accent)}h1{font-size:1.5rem;line-height:1.2;overflow-wrap:anywhere}p{color:var(--muted)}
    fieldset{border:none;padding:0;margin:18px 0}legend{font-weight:600}label{display:block;margin:9px 0}
    input{accent-color:var(--accent)}input[type=checkbox]{width:18px;height:18px;vertical-align:middle;margin:0 8px 2px 0}
    input:not([type=checkbox]),button{font:inherit;padding:10px;border:1px solid var(--line);border-radius:7px;width:100%}
    button{margin-top:10px}button[value=allow]{background:var(--accent);color:var(--panel);font-weight:600}
    :focus-visible{outline:3px solid var(--accent);outline-offset:2px}
    </style></head><body><main><strong>RichScript Connect</strong><h1>${title}</h1>${body}</main></body></html>`;
}

function consentPage(client,requested,csrf) {
    const group=(write,title)=>{
        const fields=requested.filter(s=>s.endsWith(write ? ':write' : ':read')).map(s=>
            `<label><input type="checkbox" name="permission" value="${s}" ${write || client.unverified ? '' : 'checked'}>${scopes[s]}</label>`).join('');
        return fields ? `<fieldset><legend>${title}</legend>${fields}</fieldset>` : '';
    };
    const notice = client.unverified
        ? '<p role="alert"><b>Unverified app · Read only</b><br>Only continue if you recognize this domain. Select the information you want to share. No changes are allowed.</p>'
        : client.verifiedCallback ? '<p>Callback reviewed by RichScript. Each change requires your approval.</p>' : '<p>Registered by RichScript</p>';
    return page('Connect '+client.name+'?',`${notice}<p>Access lasts 30 days. You can disconnect in Settings → Connected apps. This app may keep data you share.</p>
    <form method="post"><input type="hidden" name="csrf" value="${csrf}">
    ${group(false,'View your data')}${group(true,'Propose changes')}
    ${requested.some(s=>s.endsWith(':write')) ? '<p>Review changes in RichScript before they are recorded. Automatic expense recording is off by default.</p>' : ''}
    <label>Email<input type="email" autocomplete="username" name="email" required></label>
    <label>Password<input type="password" autocomplete="current-password" name="password" required></label>
    <button name="decision" value="allow">Sign in and allow</button>
    <button name="decision" value="deny" formnovalidate>Cancel</button></form>`);
}

export function oauthRoutes(router, cfg) {
    const { origin, resource } = cfg;
    const dummyHash = bcrypt.hash(random(), 10);
    const metadata = { resource, authorization_servers: [origin], scopes_supported: Object.keys(scopes),
        bearer_methods_supported: ['header'], resource_name: 'RichScript Connect' };
    router.get(['/.well-known/oauth-protected-resource/mcp','/.well-known/oauth-protected-resource'],
        (_, res) => res.json(metadata));
    router.get('/.well-known/oauth-authorization-server', (_, res) => res.json({
        ...(cfg.discovery ? {registration_endpoint:origin+'/oauth/register',client_id_metadata_document_supported:true} : {}),
        issuer: origin, authorization_endpoint: origin + '/oauth/authorize', token_endpoint: origin + '/oauth/token',
        revocation_endpoint: origin + '/oauth/revoke', response_types_supported: ['code'],
        grant_types_supported: ['authorization_code','refresh_token'], scopes_supported: Object.keys(scopes),
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256']
    }));
    router.use('/oauth', express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 24 }),
        throttle('oauth',100));
    registrationRoutes(router,cfg,scopes);
    router.post('/oauth/authorize', throttle('consent',24),
        throttle('login',12,req=>String(req.body?.email||'').trim().toLowerCase()));
    router.all('/oauth/authorize', async (req, res) => {
        res.set({ 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
        const q = request.parse(req.query);
        requireValid(q.resource === resource && q.client_id.length<=1024, 'Invalid authorization request');
        const client = await resolveClient(cfg,q.client_id,q.redirect_uri);
        requireValid(client?.redirects.includes(q.redirect_uri), 'Unknown client or callback');
        const policy = client.unverified && !client.doc ? await prisma.clientReview.findUnique({where:{callback:q.redirect_uri}}) : null;
        requireValid(policy?.status!=='BLOCKED','Client blocked',403);
        if(policy?.status==='VERIFIED'){
            client.unverified=false;
            client.verifiedCallback=true;
        }
        const supplied = [...new Set(q.scope.split(' ').filter(Boolean))];
        requireValid(supplied.every(k=>Object.hasOwn(scopes,k)), 'Invalid authorization request');
        const requested = supplied.filter(k=>client.verifiedCallback ? policy.scopes.includes(k) : !client.unverified || k.endsWith(':read'));
        requireValid(requested.length>0,'No supported permissions requested');
        const secure = origin.startsWith('https:');
        const cookie = (secure ? '__Host-rsconsent-' : 'rsconsent-') + hash(JSON.stringify(q)).slice(0,20);
        const bind = nonce => createHmac('sha256', nonce).update(JSON.stringify([q,client.name,requested,policy?.updated])).digest('base64url');
        if (req.method === 'GET') {
            // A no-referrer document makes native HTML form POSTs send Origin: null.
            // Send only the origin, never OAuth parameters. Keep no-referrer on redirects.
            res.set('Referrer-Policy', 'strict-origin');
            const nonce = random();
            res.cookie(cookie, nonce, { httpOnly: true, secure, sameSite: 'strict', path: '/', maxAge: 300000 });
            return res.type('html').send(consentPage(client, requested, bind(nonce)));
        }
        const nonce = req.get('Cookie')?.split(/;\s*/).find(v => v.startsWith(cookie+'='))?.slice(cookie.length+1);
        const b = req.body;
        if (req.method !== 'POST' || !req.is('application/x-www-form-urlencoded') ||
            req.get('Origin') !== origin || !nonce || b?.csrf !== bind(nonce))
            return res.status(403).type('html').send(page('Sign-in session unavailable',
                '<p>Request a fresh link from your agent. Open it in one browser and complete the form within five minutes.</p>'));
        const callback = new URL(q.redirect_uri);
        if (q.state) callback.searchParams.set('state', q.state);
        callback.searchParams.set('iss', origin);
        if (b.decision === 'deny') callback.searchParams.set('error', 'access_denied');
        else {
            const permissions = [...new Set([b.permission].flat())];
            if(b.decision !== 'allow' || !permissions.length || !permissions.every(p => requested.includes(p)))
                return res.status(400).type('html').send(page('Select a permission','<p>Go back and choose what you want to share, or cancel.</p>'));
            const email = z.string().email().max(254).parse(b.email);
            const password = z.string().min(1).max(256).parse(b.password);
            const user = await prisma.user.findUnique({ where: { email } });
            const matches = await bcrypt.compare(password, user?.passwordHash || await dummyHash);
            if (!user?.isActive || user.role !== 'USER' || user.deletedAt || !matches)
                return res.status(401).type('html').send(page('Could not sign in','<p>Check your email and password. Go back to try again.</p>'));
            const code = random();
            await runFinancial(user.id, async ({tx}) => {
                const current = await tx.user.findUnique({where:{id:user.id},select:{passwordHash:true,email:true}});
                requireValid(current.passwordHash === user.passwordHash && current.email === email,'Sign in again',401);
                if(client.unverified || client.verifiedCallback){
                    const live=await tx.clientReview.findUnique({where:{callback:q.redirect_uri}});
                    requireValid(!live || (live.status!=='BLOCKED' && live.updated.getTime()===policy?.updated.getTime()),'Access changed. Reconnect.',409);
                }
                await tx.agentConnection.create({ data: { verifiedCallback:!!client.verifiedCallback,userId: user.id, clientId: client.id, clientName: client.name,
                    scopes: permissions, codeHash: hash(code), challenge: q.code_challenge, redirectUri: q.redirect_uri,
                    resource, expiresAt: new Date(Date.now()+90000) } });
            });
            callback.searchParams.set('code', code);
        }
        res.clearCookie(cookie, { path: '/', secure, httpOnly: true, sameSite: 'strict' });
        res.redirect(303, callback.href);
    });
    router.post('/oauth/token', async (req, res) => {
        const input = grantSchema.safeParse(req.body);
        if (!input.success || !req.is('application/x-www-form-urlencoded') || req.get('Authorization'))
            return res.status(400).json({ error: 'invalid_request' });
        const tokens = await exchange(cfg, input.data);
        if (!tokens) return res.status(400).json({ error: 'invalid_grant' });
        res.json(tokens);
    });
    router.post('/oauth/revoke', async (req, res) => {
        const { token, client_id } = z.object({ token: z.string().max(512), client_id: z.string() }).parse(req.body);
        const digest = hash(token);
        const c = await prisma.agentConnection.findFirst({ where: { clientId: client_id,
            tokens: { some: { OR: [{ accessHash: digest }, { refreshHash: digest }] } } } });
        if (c) {
            await runFinancial(c.userId, ({ tx }) => revoke(tx, c.id));
            notify(c.userId);
        }
        res.sendStatus(200);
    });
}
