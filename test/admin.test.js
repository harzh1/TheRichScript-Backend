import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {randomUUID,randomBytes} from 'node:crypto';

test('Admin provisioning, MFA, callback review and access controls',{skip:!process.env.LEDGER_TEST_URL},async t=>{
    const url=new URL(process.env.LEDGER_TEST_URL);
    assert.ok(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname.startsWith('/ledger'));
    const origin='https://test.example';
    Object.assign(process.env,{JWT_SECRET:randomUUID(),DATABASE_URL:url.href,DIRECT_URL:url.href,
        ADMIN_MFA_KEY:randomBytes(32).toString('hex'),CONNECT_DISCOVERY:'true',CONNECT_CLIENTS:'[]',CONNECT_ORIGIN:origin});
    const {provision,authenticator}=await import('../src/admin/security.js');
    const {register}=await import('../src/connect/registration.js');
    const {default:db}=await import('../src/config/db.js');
    const {default:app}=await import('../src/app.js');
    const server=app.listen(0,'127.0.0.1');
    await new Promise(r=>server.once('listening',r));
    const base='http://127.0.0.1:'+server.address().port;
    let admin;
    t.after(async()=>{
        server.close();
        if(admin){
            await db.adminSession.deleteMany({where:{userId:admin}});
            await db.adminCredential.delete({where:{userId:admin}});
            await db.user.delete({where:{id:admin}});
        }
        await db.$disconnect();
    });
    const call=(path,token,session,body)=>fetch(base+'/api/'+path,{method:body?'POST':'GET',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','X-Admin-Session':session||''},
        body:JSON.stringify(body)});
    const input={firstName:'QA',lastName:'Admin',email:randomUUID()+'@example.invalid',password:randomUUID()};
    const otp=authenticator(input.email);
    admin=await provision(input,otp,otp.generate({timestamp:Date.now()-30000}));
    await assert.rejects(provision({...input,email:randomUUID()+'@example.invalid'},otp,otp.generate()));
    const normal=await (await call('auth/register',null,null,{...input,email:randomUUID()+'@example.invalid',role:'ADMIN'})).json();
    assert.equal(normal.user.role,'USER');
    const login=await (await call('auth/login',null,null,input)).json();
    assert.equal(login.user.role,'ADMIN');
    const token=login.accessToken;
    assert.equal((await call('admin/overview',token)).status,403);
    const proof={password:input.password,code:otp.generate()};
    const session=(await (await call('admin/unlock',token,null,proof)).json()).token;
    assert.ok(session);
    assert.equal((await call('admin/password',normal.accessToken,session,{})).status,403);
    assert.equal((await call('admin/unlock',token,null,proof)).status,403);
    assert.equal((await call('admin/overview',normal.accessToken,session)).status,403);
    assert.equal((await call('admin/overview',token,session)).status,200);
    const summary=await (await call('admin/overview',token,session)).json();
    assert.equal(summary.trend.length,7);
    assert.ok(summary.trend.at(-1).users>=1);
    const claimed=jwt.sign({userId:normal.user.id,role:'ADMIN'},process.env.JWT_SECRET,{expiresIn:'1m'});
    const other=(await (await call('auth/login',null,null,input)).json()).accessToken;
    assert.equal((await call('admin/overview',other,session)).status,403);
    assert.equal((await call('assets',token,session)).status,403);
    assert.equal((await call('connect',token,session)).status,403);
    assert.equal((await call('auth/me',token)).status,200);
    for(const route of ['overview','clients','users','audit','country','currency','health','control']){
        const path='admin/'+route;
        assert.equal((await fetch(base+'/api/'+path)).status,401,path);
        assert.equal((await call(path,normal.accessToken,session)).status,403,path);
        assert.equal((await call(path,claimed,session)).status,403,path);
        assert.equal((await call(path,token)).status,403,path);
        assert.equal((await call(path,token,session)).status,200,path);
    }
    for(const route of ['clients','users','country','currency','control','lock','unlock']){
        const path='admin/'+route;
        assert.equal((await call(path,claimed,session,{})).status,403,path);
        if(route!=='unlock')assert.equal((await call(path,token,null,{})).status,403,path);
    }
    await db.adminSession.updateMany({where:{userId:admin},data:{expires:new Date(0)}});
    assert.equal((await call('admin/overview',token,session)).status,403);
    await db.adminSession.updateMany({where:{userId:admin},data:{expires:new Date(Date.now()+60000)}});
    const callback='https://qa.example/'+randomUUID();
    const clientId=register(origin,{redirect_uris:[callback]}).client_id;
    const link=await db.agentConnection.create({data:{userId:normal.user.id,clientId,clientName:'qa.example',
        resource:origin+'/mcp',redirectUri:callback,scopes:['accounts:read'],activatedAt:new Date(),expiresAt:new Date(Date.now()+60000)}});
    const review={callback,status:'VERIFIED',scopes:['accounts:read','entries:write'],evidence:'QA test publisher ownership'};
    const withGrant=await (await call('admin/overview',token,session)).json();
    assert.ok(withGrant.connections>=1);
    assert.ok(withGrant.trend.at(-1).connections>=1);
    assert.equal((await call('admin/clients',token,session,review)).status,204);
    assert.ok((await db.agentConnection.findUnique({where:{id:link.id}})).revokedAt);
    const auth=()=>fetch(base+'/oauth/authorize?'+new URLSearchParams({client_id:clientId,redirect_uri:callback,
        resource:origin+'/mcp',code_challenge:randomBytes(32).toString('base64url'),code_challenge_method:'S256',
        response_type:'code',scope:'accounts:read entries:write transfers:write'}));
    const html=await (await auth()).text();
    assert.match(html,/entries:write/);
    assert.doesNotMatch(html,/transfers:write/);
    assert.equal((await call('admin/clients',token,session,{...review,status:'BLOCKED'})).status,204);
    assert.equal((await auth()).status,403);
    assert.equal((await call('admin/users',token,session,{id:normal.user.id,active:false})).status,204);
    assert.equal((await call('auth/me',normal.accessToken)).status,401);
    assert.equal((await call('admin/users',token,session,{id:normal.user.id,active:true})).status,204);
    assert.equal((await call('auth/me',normal.accessToken)).status,401);
    const change=async(path,body,status=204)=>assert.equal((await call('admin/'+path,token,session,body)).status,status,path);
    const id=normal.user.id;
    await change('users',{id:admin,action:'DELETE'},404);
    await change('users',{id,action:'EDIT',firstName:'Updated',lastName:'QA',role:'ADMIN'},400);
    await change('users',{id,action:'EDIT',firstName:'Updated',lastName:'QA'});
    const list=async query=>(await call('admin/'+query,token,session)).json();
    assert.ok((await list('users?search='+normal.user.email)).some(u=>u.firstName==='Updated'));
    await change('users',{id,action:'REVOKE'});
    await change('users',{id,action:'DELETE'});
    assert.ok((await list('users?filter=deleted')).some(u=>u.id===id));
    await change('users',{id,active:true},404);
    await change('users',{id,action:'RECOVER'});
    assert.ok((await list('users?filter=suspended&search='+normal.user.email)).some(u=>u.id===id));
    await change('users',{id,active:true});
    const currency={code:'QZZ',action:'CREATE',label:'Sample',symbol:'Q',decimals:2};
    await change('currency',currency);
    try{
        assert.ok((await list('currency?search='+encodeURIComponent('₹'))).some(c=>c.code==='INR'));
        await change('country',{code:'QZ',action:'CREATE',label:'Sample',defaultCurrencyCode:'QZZ'});
        await change('currency',{code:'QZZ',action:'DELETE',previous:'Sample'},409);
        await change('country',{code:'QZ',previous:'Sample',label:'Edited'});
        assert.equal((await list('country?search=QZ'))[0].name,'Edited');
        await change('country',{code:'QZ',action:'DELETE',previous:'Edited'});
        await change('currency',{code:'QZZ',action:'DELETE',previous:'Sample'});
    }finally{
        await db.country.deleteMany({where:{code:'QZ',defaultCurrencyCode:'QZZ'}});
        await db.currency.deleteMany({where:{code:'QZZ',label:'Sample'}});
    }
    assert.equal((await call('admin/audit',token,session)).status,200);
    const created=await list('audit?search=CrEaTe%20admin');
    assert.ok(created.some(row=>row.action==='CREATE_ADMIN' && row.target==='Admin Center'));
    assert.ok((await list('audit?search=admin%20center')).some(row=>row.action==='UNLOCK'));
    assert.deepEqual(await list('audit?search=admin%20center&offset=20'),[]);
    assert.deepEqual(await list('audit?search=%25%25%25'),[]);
    assert.equal((await call('admin/audit?search='+'a'.repeat(129),token,session)).status,400);
    const update={currentPassword:input.password,newPassword:randomUUID(),code:proof.code};
    assert.equal((await call('admin/password',normal.accessToken,session,update)).status,401);
    assert.equal((await call('admin/password',token,null,update)).status,403);
    assert.equal((await call('admin/password',token,session,update)).status,400);
    update.code=otp.generate({timestamp:Date.now()+30000});
    assert.equal((await call('admin/password',token,session,{...update,currentPassword:'wrong'})).status,400);
    assert.equal((await call('admin/password',token,session,{...update,newPassword:'short'})).status,400);
    assert.equal((await call('admin/password',token,session,update)).status,204);
    assert.equal((await call('admin/overview',token,session)).status,401);
    assert.equal(await db.adminSession.count({where:{userId:admin}}),0);
    assert.equal(await db.refreshToken.count({where:{userId:admin}}),0);
    assert.equal((await call('auth/login',null,null,input)).status,401);
    const renewed=await call('auth/login',null,null,{...input,password:update.newPassword});
    assert.equal(renewed.status,200);
    const renewedToken=(await renewed.json()).accessToken;
    // Simulate the next authenticator interval in the isolated fixture.
    await db.adminCredential.update({where:{userId:admin},data:{counter:0n}});
    const fresh=(await (await call('admin/unlock',renewedToken,null,{password:update.newPassword,code:otp.generate()})).json()).token;
    assert.equal((await call('admin/lock',renewedToken,fresh,{})).status,204);
    assert.equal((await call('admin/overview',renewedToken,fresh)).status,403);
});
