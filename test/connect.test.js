import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

test('RichScript Connect end to end', { skip: !process.env.LEDGER_TEST_URL }, async t => {
    const url = new URL(process.env.LEDGER_TEST_URL);
    assert.ok(['localhost','127.0.0.1'].includes(url.hostname) && url.pathname.startsWith('/ledger'));
    process.env.DATABASE_URL = process.env.DIRECT_URL = url.href;
    process.env.JWT_SECRET = randomUUID();
    process.env.NODE_ENV = 'test';
    process.env.TELEGRAM_BOT_TOKEN = '';
    const origin = process.env.CONNECT_ORIGIN = 'https://connect.example';
    const resource = origin+'/mcp', redirect_uri='https://client.example/callback', client_id='fixture';
    process.env.CONNECT_CLIENTS = JSON.stringify([{id:client_id,name:'Fixture',redirects:[redirect_uri]}]);
    const { default:app } = await import('../src/app.js');
    const { default:db } = await import('../src/config/db.js');
    const server = app.listen(0,'127.0.0.1');
    await new Promise(resolve => server.once('listening',resolve));
    const base = 'http://127.0.0.1:'+server.address().port;
    t.after(async () => {server.close(); await db.$disconnect();});
    await t.test('all five Connect tables are private and readiness checks their protection',async ()=>{
        const {connectReady} = await import('../src/connect/security.js');
        assert.equal(await connectReady(),true);
        const tables = await db.$queryRaw`
            SELECT c.relname FROM pg_class c
            WHERE c.relnamespace='public'::regnamespace AND c.relrowsecurity
              AND c.relname IN ('AgentConnection','AgentToken','AgentAction','AgentActivity','ConnectWindow')
              AND NOT EXISTS (SELECT FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
                  WHERE a.grantee=0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon','authenticated')))`;
        assert.equal(tables.length,5);
        const ready = await (await fetch(base+'/api/ready')).json();
        assert.equal(ready.connect,true);
        assert.equal(ready.status,'ready');
    });
    await t.test('Connect disabled keeps the existing API and hides all Connect endpoints',async () => {
        process.env.CONNECT_ORIGIN = '';
        const {default:disabled} = await import('../src/app.js?connect_off');
        const offline = disabled.listen(0,'127.0.0.1');
        await new Promise(resolve=>offline.once('listening',resolve));
        try {
            const root = 'http://127.0.0.1:'+offline.address().port;
            for (const path of ['/mcp','/api/connect','/oauth/authorize','/.well-known/oauth-authorization-server'])
                assert.equal((await fetch(root+path)).status,404);
            assert.equal((await fetch(root+'/api/ready')).status,200);
        } finally { offline.close(); process.env.CONNECT_ORIGIN = origin; }
    });
    const password = randomUUID();
    const create = async () => db.user.create({data:{email:randomUUID()+'@example.invalid',
        firstName:'Connect',passwordHash:await bcrypt.hash(password,4),currency:'INR'}});
    const owner = await create(), other = await create();
    const token = user => jwt.sign({userId:user.id},process.env.JWT_SECRET,{expiresIn:'5m'});
    const api = async (path,body,auth=token(owner),method=body?'POST':'GET',status=200) => {
        const r = await fetch(base+path,{method,headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},
            body:JSON.stringify(body)});
        const result = await r.json();
        assert.equal(r.status,status,path+' '+JSON.stringify(result));
        return result.data ?? result;
    };
    const form = (path,data,headers={}) => fetch(base+path,{method:'POST',body:new URLSearchParams(data),redirect:'manual',headers});
    const metadata = await (await fetch(base+'/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(metadata.resource,resource);
    const scopes = metadata.scopes_supported;
    const exchange = data => form('/oauth/token',{client_id,resource,...data});
    async function login(permissions) {
        const code_verifier = randomBytes(32).toString('base64url');
        const params = new URLSearchParams({client_id,redirect_uri,response_type:'code',code_challenge_method:'S256',
            code_challenge:createHash('sha256').update(code_verifier).digest('base64url'),resource,state:'roundtrip',
            scope:permissions.join(' ')});
        const path = '/oauth/authorize?'+params;
        const wrong = path.replace(encodeURIComponent(redirect_uri),encodeURIComponent(redirect_uri+'.evil'));
        assert.equal((await fetch(base+wrong)).status,400);
        const r = await fetch(base+path);
        assert.equal(r.status,200);
        assert.equal(r.headers.get('referrer-policy'),'strict-origin');
        const csrf = /name="csrf" value="([^"]+)"/.exec(await r.text())[1];
        const headers = {cookie:r.headers.get('set-cookie').split(';')[0],origin};
        const input = new URLSearchParams({email:owner.email,password,decision:'allow',csrf});
        for (const s of permissions) input.append('permission',s);
        assert.equal((await form(path,input,{...headers,origin:'https://evil.example'})).status,403);
        if (permissions.length === 1) {
            assert.equal((await form(path,input,{...headers,origin:'null'})).status,403);
            assert.equal((await form(path,input,{origin})).status,403);
            const altered = new URLSearchParams(input);
            altered.set('csrf','invalid');
            assert.equal((await form(path,altered,headers)).status,403);
        }
        const redirect = await form(path,input,headers);
        assert.equal(redirect.headers.get('referrer-policy'),'no-referrer');
        assert.equal(redirect.status,303);
        const callback = new URL(redirect.headers.get('location'));
        assert.equal(callback.searchParams.get('state'),'roundtrip');
        const grant = {grant_type:'authorization_code',redirect_uri,code_verifier,code:callback.searchParams.get('code')};
        assert.equal((await exchange({...grant,code_verifier:'a'.repeat(43)})).status,400);
        assert.equal((await exchange({...grant,resource:'https://wrong.example'})).status,400);
        const tokens = await exchange(grant);
        assert.equal(tokens.status,200);
        assert.equal((await exchange(grant)).status,400);
        return tokens.json();
    }
    const source = await api('/api/assets',{name:'Checking',type:'BANK',currency:'INR',value:'1000'},token(owner),'POST',201);
    const destination = await api('/api/assets',{name:'Cash',type:'CASH',currency:'INR',value:'10'},token(owner),'POST',201);
    const foreign = await api('/api/assets',{name:'Private',type:'BANK',currency:'INR',value:'100'},token(other),'POST',201);
    const readOnly = await login(['accounts:read']);
    const tokens = await login(scopes);
    const bearer = tokens.access_token;
    const manage = () => api('/api/connect');
    const tools = (name,b,code=200,auth=bearer) => api('/mcp/tools/'+name,b,auth,'POST',code);
    const expense = {assetId:source.id,amount:'25.50',currency:'INR',category:'Food',date:new Date().toISOString(),
        description:'Lunch',requestId:randomUUID()};
    const balance = async asset => (await db.asset.findUnique({where:{id:asset.id}})).value.toString();
    const review = async (action,approve=true,auth=token(owner),status=200) => api('/api/connect/requests/'+action.id,
        {approve,fingerprint:action.fingerprint},auth,'POST',status);
    const pending = async () => (await manage()).pending[0];
    const accept = async (tool,b) => {
        assert.equal((await tools(tool,{requestId:randomUUID(),...b})).status,'PENDING');
        const result = await review(await pending());
        assert.equal(result.status,'POSTED');
        return result.result.ids[0];
    };
    const grant = (await manage()).connections.find(c=>c.scopes.length>1);
    await t.test('connector discovery does not publish approval operations',async () => {
        const spec = await (await fetch(base+'/mcp/openapi.json')).json();
        assert.equal(spec.openapi,'3.1.0');
        assert.deepEqual(spec.paths['/mcp/tools/record_transfer'].post.security,[{richscript:['transfers:write']}]);
        assert.ok(!Object.keys(spec.paths).some(path=>path.includes('approve')));
        const {tools:available} = await api('/mcp/tools',undefined,readOnly.access_token);
        assert.deepEqual(available.map(t=>t.name).sort(),['get_request','list_accounts']);
        assert.equal((await api('/api/connect/changes')).pending,0);
    });
    await t.test('OAuth and agent tokens are isolated, ACLs are server-side',async () => {
        await api('/api/connect',undefined,bearer,'GET',401);
        await tools('list_accounts',{},401,token(owner));
        await tools('record_expense',expense,403,readOnly.access_token);
        await tools('record_expense',{...expense,userId:other.id},400);
        await tools('record_expense',{...expense,assetId:foreign.id},404);
        await tools('record_expense',{...expense,amount:'1.001'},400);
        await tools('record_expense',{...expense,currency:'USD'},400);
        await tools('record_expense',{...expense,amount:5},400);
        const accounts = await tools('list_accounts',{},200,readOnly.access_token);
        assert.equal(accounts.length,2);
        assert.ok(accounts.every(a=>a.id!==foreign.id));
        assert.equal((await fetch(base+'/mcp',{method:'POST',headers:{Origin:'https://evil.example'}})).status,403);
    });
    await t.test('concurrent rate budget and parallel scoped reads',async () => {
        const {consume} = await import('../src/connect/security.js');
        const budgets = await Promise.all(Array.from({length:24},()=>consume('fixture',owner.id,7)));
        assert.equal(budgets.filter(n=>!n).length,7);
        assert.equal(await consume('fixture',other.id,7),0);
        const samples = await Promise.all(Array.from({length:20},async ()=>{
            const start = performance.now();
            const rows = await tools('list_accounts',{},200,readOnly.access_token);
            assert.equal(rows.length,2);
            assert.ok(rows.every(a=>a.id!==foreign.id));
            return Math.ceil(performance.now()-start);
        }));
        samples.sort((a,b)=>a-b);
        t.diagnostic('20 parallel list_accounts calls, p50 '+samples[9]+' ms, p95 '+samples[18]+' ms');
    });
    await t.test('official SDK handshake, discovery, approval, concurrent retries, exact balances',async () => {
        const client = new Client({name:'fixture',version:'1.0'});
        try {
            await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{
                requestInit:{headers:{Authorization:'Bearer '+bearer}}
            }));
            const names = (await client.listTools()).tools.map(t=>t.name);
            assert.ok(names.includes('record_expense') && !names.includes('approve'));
            const cursor = await api('/api/connect/changes');
            assert.equal(cursor.supportsWait,true);
            const waiting = api('/api/connect/changes?since='+cursor.revision);
            await new Promise(resolve=>setTimeout(resolve,100));
            const start = performance.now();
            const response = await client.callTool({name:'record_expense',arguments:expense});
            const update = await waiting;
            const elapsed = Math.ceil(performance.now()-start);
            assert.equal(update.pending,1);
            assert.notEqual(update.revision,cursor.revision);
            assert.ok(elapsed<8000);
            t.diagnostic('Pending request delivered in '+elapsed+' ms');
            const overview = await manage();
            assert.ok(overview.connections.find(c=>c.id===grant.id).lastUsedAt);
            assert.equal(overview.history.find(h=>h.event==='PENDING').amount,'INR 25.50');
            assert.equal(JSON.parse(response.content[0].text).status,'PENDING');
        } finally { await client.close(); }
        assert.equal(await balance(source),'1000');
        const item = await pending();
        assert.equal((await api('/api/connect/changes')).pending,1);
        assert.equal((await api('/api/connect/changes',undefined,token(other))).pending,0);
        assert.deepEqual(item.preview[0].balance,{before:'1000',after:'974.5'});
        await review(item,true,token(other),404);
        await review(item,true,bearer,401);
        await api('/api/connect/requests/'+item.id,{approve:true,fingerprint:'x'.repeat(64)},token(owner),'POST',409);
        const results = await Promise.all([1,2].map(()=>fetch(base+'/api/connect/requests/'+item.id,{
            method:'POST',headers:{Authorization:'Bearer '+token(owner),'Content-Type':'application/json'},
            body:JSON.stringify({approve:true,fingerprint:item.fingerprint})
        })));
        assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
        const changes = await api('/api/connect/changes');
        assert.equal(changes.pending,0);
        assert.ok(changes.postedRevision);
        assert.ok(await db.auditLog.findFirst({where:{userId:owner.id,newValues:{path:['agentActionId'],equals:item.id}}}));
        assert.equal(await balance(source),'974.5');
        assert.equal((await tools('record_expense',expense)).status,'POSTED');
        await tools('record_expense',{...expense,amount:'3'},409);
        const transfer = {requestId:randomUUID(),assetId:source.id,toAssetId:destination.id,amount:'20',currency:'INR',
            description:'Cash withdrawal',date:expense.date};
        assert.equal((await tools('record_transfer',transfer)).status,'PENDING');
        const proposal = await pending();
        assert.deepEqual(proposal.preview[0].balance,{before:'974.5',after:'954.5'});
        assert.deepEqual(proposal.preview[0].destinationBalance,{before:'10',after:'30'});
        const exe = process.env.RICHSCRIPT_TEST_WINUI;
        if (exe) {
            assert.match(exe,/navigation-[a-z0-9-]+[\\/]bin[\\/]/i);
            const output = join(dirname(exe),'timings.json');
            const start = Date.now();
            await promisify(execFile)(exe,[],{cwd:dirname(exe),timeout:45000,env:{
                ...process.env,RICHSCRIPT_TEST_CONNECT:base,RICHSCRIPT_TEST_OWNER:jwt.sign(
                    {userId:owner.id},process.env.JWT_SECRET,{expiresIn:'90s'})
            }});
            assert.ok((await stat(output)).mtimeMs >= start-1);
            assert.equal((await readFile(output,'utf8')).slice(0,400),'Connect fixture passed');
            t.diagnostic('WinUI verified both preview balances and approved the fixture transfer');
        } else await review(proposal);
        assert.equal((await tools('record_transfer',transfer)).status,'POSTED');
        assert.equal(await balance(source),'954.5');
        assert.equal(await balance(destination),'30');
    });
    await t.test('batch rollback, rejection, expiry, receipt and reversal',async () => {
        const {requestId,...line} = expense;
        await tools('record_transactions_batch',{requestId:randomUUID(),entries:[
            {...line,type:'INCOME'}, {...line,type:'EXPENSE',amount:'99999'}]});
        const item = await pending();
        await review(item,true,token(owner),409);
        assert.equal(await balance(source),'954.5');
        await review(item,false);
        await review(item,true,token(owner),409);
        await tools('record_income',{...line,requestId:randomUUID()});
        const expired = await pending();
        await db.agentAction.update({where:{id:expired.id},data:{expiresAt:new Date(0)}});
        await review(expired,true,token(owner),409);
        const id = await accept('record_receipt',{...line,receiptReference:'Bill #12'});
        await accept('update_transaction',{id,description:'Corrected note',category:'Food'});
        await accept('reverse_transaction',{id});
        assert.equal(await balance(source),'954.5');
        const period = {from:new Date(Date.now()-86400000).toISOString(),until:new Date(Date.now()+86400000).toISOString()};
        assert.equal((await tools('get_spending_breakdown',period))[0].amount,'25.5');
        assert.equal((await tools('search_transactions',{search:'Lunch'})).length,1);
    });
    await t.test('changed account preview requires fresh review and input is bounded',async () => {
        const requestId = randomUUID();
        await tools('record_expense',{...expense,requestId});
        const item = await pending();
        await db.asset.update({where:{id:source.id},data:{name:'Renamed'}});
        await review(item,true,token(owner),409);
        await review(item,false);
        assert.equal((await tools('get_request',{requestId})).status,'REJECTED');
        assert.equal(await balance(source),'954.5');
        await tools('record_expense',{...expense,description:'x'.repeat(50000)},413);
        const malformed = await fetch(base+'/mcp',{method:'POST',body:'{',headers:{'Content-Type':'application/json'}});
        assert.equal(malformed.status,400);
        assert.equal((await api('/api/health')).status,'healthy');
    });
    await t.test('planning tools post via existing financial services',async () => {
        const payment = {assetId:source.id,currency:'INR',amount:'10'};
        const future = new Date(Date.now()+86400000).toISOString();
        const account = await accept('create_account',{name:'New',type:'CASH',currency:'INR',value:'10'});
        assert.equal(await balance({id:account}),'10');
        const id = await accept('create_goal',{currency:'INR',targetAmount:'50',expectedDate:future,name:'Savings'});
        await accept('fund_goal',{id,...payment});
        const debt = await accept('record_debt',{...payment,personName:'Test',type:'LENT'});
        await accept('settle_debt',{...payment,id:debt});
        await accept('create_subscription',{...payment,name:'Music',category:'Fun',frequency:'MONTHLY',nextDueDate:future});
        await accept('create_scheduled_transaction',{...payment,name:'Recurring transfer',category:'Move',
            frequency:'WEEKLY',nextDueDate:future,txType:'TRANSFER',targetAssetId:destination.id});
        await accept('set_budget',{category:'Fun',currency:'INR',monthlyLimit:'50'});
        await accept('create_income_source',{name:'Job',type:'ACTIVE',isFixed:true});
        for (const name of ['list_goals','list_debts','list_schedules','list_budgets','list_income_sources'])
            assert.ok((await tools(name,{})).length);
    });
    await t.test('opt-in cap, narrowing permissions, revocation and refresh replay',async () => {
        const path = '/api/connect/'+grant.id;
        await api(path,{scopes,policy:{assetId:source.id,currency:'INR',perExpense:'30',daily:'40'}},token(owner),'PUT');
        const pair = await Promise.all([1,2].map(()=>tools('record_expense',{...expense,requestId:randomUUID()})));
        assert.deepEqual(pair.map(v=>v.status).sort(),['PENDING','POSTED']);
        const stale = await pending();
        await api(path,{scopes:['accounts:read']},token(owner),'PUT');
        await review(stale,true,token(owner),409);
        await tools('record_expense',expense,403);
        await api(path,{scopes,policy:null},token(owner),'PUT',403);
        await api(path,undefined,token(owner),'DELETE');
        await tools('list_accounts',{},401);
        const body = {grant_type:'refresh_token',refresh_token:readOnly.refresh_token};
        const rotated = await (await exchange(body)).json();
        await tools('list_accounts',{},200,rotated.access_token);
        assert.equal((await exchange(body)).status,400);
        await tools('list_accounts',{},401,rotated.access_token);
    });
    await t.test('stdio bridge completes loopback PKCE, lists scoped tools and reads without leaking tokens',async () => {
        const {connectRouter} = await import('../src/connect/server.js');
        const localApp = express();
        const http = localApp.listen(0,'127.0.0.1');
        await new Promise(resolve => http.once('listening',resolve));
        const issuer = 'http://127.0.0.1:'+http.address().port;
        const placeholder = createServer().listen(0,'127.0.0.1');
        await new Promise(resolve => placeholder.once('listening',resolve));
        const port = String(placeholder.address().port);
        await new Promise(resolve=>placeholder.close(resolve));
        const redirect = 'http://127.0.0.1:'+port+'/callback';
        localApp.use(express.json(),connectRouter(issuer,[{id:'desktop',name:'Desktop',redirects:[redirect]}]));
        let desktop = new Client({name:'local-host',version:'1.0.0'});
        const persistent=process.platform==='win32';
        const profile=randomUUID();
        const transport=()=>new StdioClientTransport({command:process.execPath,
            args:['connect/desktop.js',issuer,'desktop',port],
            env:persistent ? {RICHSCRIPT_REMEMBER_PROFILE:profile,LOCALAPPDATA:process.cwd()+'/node_modules/.cache/vault-'+profile} : {}});
        try {
            await desktop.connect(transport());
            const cached = (await desktop.listTools()).tools.map(t=>t.name);
            assert.deepEqual(cached.sort(),['connect_richscript','get_request','list_accounts']);
            const before = await desktop.callTool({name:'list_accounts',arguments:{}});
            assert.equal(before.isError,true);
            assert.match(before.content[0].text,/Sign-in required/);
            const old = new URL((await desktop.callTool({name:'connect_richscript',arguments:{}})).content[0].text);
            const auth = (await desktop.callTool({name:'connect_richscript',arguments:{}})).content[0].text;
            assert.equal(new URL(auth).origin,issuer);
            assert.notEqual(new URL(auth).searchParams.get('state'),old.searchParams.get('state'));
            const stale = new URLSearchParams({state:old.searchParams.get('state'),iss:issuer,error:'access_denied'});
            assert.equal((await fetch(redirect+'?'+stale)).status,400);
            assert.equal((await fetch(redirect+'?state=bad')).status,400);
            const page = await fetch(auth);
            const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())[1];
            const approval = await fetch(auth,{method:'POST',redirect:'manual',
                headers:{origin:issuer,cookie:page.headers.get('set-cookie').split(';')[0]},
                body:new URLSearchParams({csrf,email:owner.email,password,decision:'allow',permission:'accounts:read'})});
            assert.equal(approval.status,303);
            const callback = approval.headers.get('location');
            assert.ok(callback.startsWith(redirect+'?'));
            assert.equal((await fetch(callback)).status,200);
            // The host still has only the list it fetched before login.
            const accounts = await desktop.callTool({name:cached.find(n=>n==='list_accounts'),arguments:{}});
            assert.equal(accounts.isError,false);
            assert.deepEqual((await desktop.listTools()).tools.map(t=>t.name).sort(),cached);
            assert.equal(JSON.parse(accounts.content[0].text).data.length,3);
            assert.doesNotMatch(accounts.content[0].text,/access_token|refresh_token|passwordHash/);
            if(persistent){
                await desktop.close();
                desktop=new Client({name:'reopened',version:'1.0.0'});
                await desktop.connect(transport());
                const restored=await desktop.callTool({name:'list_accounts',arguments:{}});
                assert.equal(JSON.parse(restored.content[0].text).data.length,3);
                t.diagnostic('Windows DPAPI restored the test connection across bridge restarts');
            }
            assert.equal((await desktop.callTool({name:'record_expense',arguments:expense})).isError,true);
        } finally { await desktop.close(); http.close(); }
    });
    await t.test('retention redacts old requests without deleting financial records',async ()=>{
        const {maintain} = await import('../src/scripts/connect-maintenance.js');
        await assert.rejects(maintain(db,1));
        const old = new Date(Date.now()-100*86400000);
        const item = await db.agentAction.findFirstOrThrow({where:{connectionId:grant.id,status:'POSTED'}});
        await db.agentAction.update({where:{id:item.id},data:{createdAt:old,expiresAt:old}});
        await maintain(db);
        const after = await db.agentAction.findUniqueOrThrow({where:{id:item.id}});
        assert.deepEqual(after.preview,[]);
        assert.deepEqual(after.payload,{});
        assert.deepEqual(after.result,item.result);
        assert.equal(after.fingerprint,item.fingerprint);
    });
    await t.test('Telegram adapter records an expense once with a simulated API', async ()=>{
        const {createTelegramBot} = await import('../src/services/telegram.service.js');
        const replies = [];
        const chat = Math.floor(Math.random()*1e12)+1;
        await db.user.update({where:{id:other.id},data:{telegramChatId:String(chat)}});
        const bot = createTelegramBot('12345:fixture',{fetch: async (url,options)=>{
            const profile = {id:12345,is_bot:true,first_name:'Test',username:'fixture_bot'};
            const getMe = String(url).endsWith('/getMe');
            if (!getMe) replies.push(String(options.body));
            return Response.json({ok:true,result:getMe ? profile : {message_id:42}});
        }});
        const message = {message_id:42,date:Math.floor(Date.now()/1000),chat:{id:chat,type:'private'},text:'spent 10 on lunch'};
        try {
            await bot.handleUpdate({update_id:1,message});
            await bot.handleUpdate({update_id:2,message});
            assert.equal(await balance(foreign),'90');
            assert.equal(replies.length,2);
        } finally { await bot.close(); }
    });
    await t.test('planning cannot bypass transfer consent and password changes revoke grants',async () => {
        const planning = await login(['planning:write','accounts:read','entries:write']);
        await tools('record_expense',expense,409,planning.access_token);
        const scheduled = {requestId:randomUUID(),assetId:source.id,targetAssetId:destination.id,currency:'INR',
            amount:'1',name:'Scheduled',category:'Transfers',frequency:'MONTHLY',txType:'TRANSFER',
            nextDueDate:new Date(Date.now()+86400000).toISOString()};
        await tools('create_scheduled_transaction',scheduled,403,planning.access_token);
        const goal = await db.goal.create({data:{userId:owner.id,name:'Holding',targetAmount:20,
            targetAssetId:destination.id,currency:'INR',expectedDate:new Date(Date.now()+86400000)}});
        await tools('fund_goal',{requestId:randomUUID(),id:goal.id,assetId:source.id,
            currency:'INR',amount:'10'},403,planning.access_token);
        await tools('set_budget',{requestId:randomUUID(),category:'Fun',currency:'INR',monthlyLimit:'45'},200,planning.access_token);
        const item = await pending();
        await api('/api/auth/password',{currentPassword:password,newPassword:randomUUID()},token(owner),'PUT');
        await tools('list_accounts',{},401,planning.access_token);
        assert.equal((await db.agentAction.findUnique({where:{id:item.id}})).status,'CANCELLED');
        assert.equal((await exchange({grant_type:'refresh_token',refresh_token:planning.refresh_token})).status,400);
    });
});
