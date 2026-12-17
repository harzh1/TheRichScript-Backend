// Optional local protocol test. It never starts a model turn, sends chat messages,
// attaches to another Codex process or uses the user's configuration or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

const codex = process.env.RICHSCRIPT_TEST_CODEX;
test('Codex cached tools, consent, owner approval and idempotent posting', {
    skip: !codex || !process.env.LEDGER_TEST_URL, timeout:60000
},async t=>{
    const dbUrl = new URL(process.env.LEDGER_TEST_URL);
    assert.equal(dbUrl.hostname,'127.0.0.1');
    assert.ok(dbUrl.pathname.startsWith('/ledger'));
    mkdirSync(resolve('node_modules/.cache'),{recursive:true});
    const home = mkdtempSync(resolve('node_modules/.cache/richscript-codex-'));
    const http = createServer().listen(0,'127.0.0.1');
    t.after(()=>http.close());
    await once(http,'listening');
    const origin = 'http://127.0.0.1:'+http.address().port;
    const bind = createServer().listen(0,'127.0.0.1');
    await once(bind,'listening');
    const port = String(bind.address().port);
    await new Promise(resolve=>bind.close(resolve));
    const callback = 'http://127.0.0.1:'+port+'/callback';
    Object.assign(process.env,{NODE_ENV:'test',DIRECT_URL:dbUrl.href,DATABASE_URL:dbUrl.href,
        JWT_SECRET:randomUUID(),TELEGRAM_BOT_TOKEN:'',CONNECT_ORIGIN:origin,CONNECT_CLIENTS:
        JSON.stringify([{id:'desktop',name:'Codex test',redirects:[callback]}])});
    const app=(await import('../src/app.js')).default;
    http.on('request',app);
    const db=(await import('../src/config/db.js')).default;
    t.after(()=>db.$disconnect());
    const email=randomUUID()+'@example.invalid', password=randomUUID();
    const user=await db.user.create({data:{email,firstName:'Fixture',currency:'INR',passwordHash:await bcrypt.hash(password,4)}});
    const token=jwt.sign({userId:user.id},process.env.JWT_SECRET,{expiresIn:'5m'});
    async function owner(path,body){
        const reply=await fetch(origin+'/api/'+path,{method:body?'POST':'GET',
            headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
        assert.ok(reply.ok);
        return (await reply.json()).data;
    }
    const asset=await owner('assets',{name:'Test Checking',type:'BANK',currency:'INR',value:'1000'});
    const args=[resolve('connect/desktop.js'),origin,'desktop',port,'accounts:read','transactions:read','analytics:read','entries:write'];
    const names=['connect_richscript','get_cash_flow','get_request','get_spending_breakdown','compare_periods',
        'list_accounts','record_expense','search_transactions'].sort();
    writeFileSync(join(home,'config.toml'),[
        '[mcp_servers.richscript-local]','command = '+JSON.stringify(process.execPath),
        'args = '+JSON.stringify(args),'enabled_tools = '+JSON.stringify(names)
    ].join('\n'));
    const env={CODEX_HOME:home};
    for(const key of ['Path','PATH','SystemRoot','WINDIR','TEMP','TMP','ComSpec','PATHEXT','USERPROFILE','LOCALAPPDATA','APPDATA']){
        if(process.env[key])env[key]=process.env[key];
    }
    const child=spawn(codex,['app-server','--stdio'],{env,cwd:home,windowsHide:true,stdio:['pipe','pipe','pipe']});
    child.stderr.resume();
    const pending=new Map();
    t.after(()=>{ child.stdin.end(); child.kill(); });
    let id=0;
    const send=msg=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
    createInterface({input:child.stdout}).on('line',line=>{
        const msg=JSON.parse(line);
        if(msg.method || !pending.has(msg.id))return;
        const done=pending.get(msg.id);
        pending.delete(msg.id);
        done(msg);
    });
    function request(method,params){
        return new Promise((ok,fail)=>{
            const current=++id;
            const timer=setTimeout(()=>fail(Error('Timeout '+method)),15000);
            pending.set(current,msg=>{
                clearTimeout(timer);
                if(msg.error)fail(Error(method+': '+msg.error.message));
                else ok(msg.result);
            });
            send({id:current,method,params});
        });
    }
    await request('initialize',{clientInfo:{name:'richscript_test',version:'1.0.0'},capabilities:{experimentalApi:true}});
    send({method:'initialized'});
    const {thread}=await request('thread/start',{ephemeral:true,cwd:home});
    const threadId=thread.id,server='richscript-local';
    const {data}=await request('mcpServerStatus/list',{threadId,serverName:server,detail:'toolsAndAuthOnly'});
    const service=data.find(s=>s.name===server);
    assert.deepEqual(Object.keys(service?.tools || {}).sort(),names);
    t.diagnostic('Codex discovered all 8 configured tools before login');
    async function call(tool,args={}){
        return request('mcpServer/tool/call',{threadId,server,tool,arguments:args});
    }
    assert.equal((await call('list_accounts')).isError,true);
    const link=(await call('connect_richscript')).content[0].text;
    assert.equal(new URL(link).origin,origin);
    const page=await fetch(link);
    const csrf=/name="csrf" value="([^"]+)"/.exec(await page.text())[1];
    const body=new URLSearchParams({email,password,decision:'allow',csrf,permission:'accounts:read'});
    body.append('permission','entries:write');
    const approval=await fetch(link,{method:'POST',redirect:'manual',body,
        headers:{origin,cookie:page.headers.get('set-cookie').split(';')[0]}});
    assert.equal(approval.status,303);
    const location=approval.headers.get('location');
    assert.ok(location.startsWith(callback+'?'));
    assert.equal((await fetch(location,{redirect:'error'})).status,200);
    // Deliberately do not refresh tools or restart the host after consent.
    async function json(tool,args){
        const reply=await call(tool,args);
        assert.ok(!reply.isError,tool+' failed');
        return JSON.parse(reply.content[0].text);
    }
    const balance=async()=> (await json('list_accounts')).data[0].value;
    assert.equal(await balance(),'1000');
    assert.equal((await call('search_transactions')).isError,true);
    assert.match((await call('connect_richscript')).content[0].text,/^Connected/);
    t.diagnostic('Post-login access worked without a manual tool refresh. Ungranted reads were blocked.');
    const expense={requestId:randomUUID(),assetId:asset.id,date:new Date().toISOString(),category:'Food',
        amount:'120',currency:'INR',description:'Lunch'};
    assert.equal((await json('record_expense',expense)).status,'PENDING');
    assert.equal(await balance(),'1000');
    const review=(await owner('connect')).pending[0];
    assert.equal(review.preview[0].assetId,asset.id);
    assert.equal(review.preview[0].amount,'120');
    await owner('connect/requests/'+review.id,{approve:true,fingerprint:review.fingerprint});
    assert.equal((await json('get_request',{requestId:expense.requestId})).data.status,'POSTED');
    assert.equal((await json('record_expense',expense)).status,'POSTED');
    assert.equal(await balance(),'880');
    assert.equal(await db.transaction.count({where:{userId:user.id,description:'Lunch'}}),1);
    t.diagnostic('INR 1000 pending, 880 after approval and 880 after retry');
    const grant=(await owner('connect')).connections[0];
    assert.ok((await fetch(origin+'/api/connect/'+grant.id,{method:'DELETE',headers:{Authorization:'Bearer '+token}})).ok);
    assert.equal((await call('list_accounts')).isError,true);
});
