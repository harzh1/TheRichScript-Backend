import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.env.JWT_SECRET=randomUUID();
process.env.NODE_ENV='test';
process.env.CONNECT_DISCOVERY='true';
const url=process.env.LEDGER_TEST_URL;
if(url){
    const db=new URL(url);
    assert.ok(db.hostname==='127.0.0.1' || db.hostname==='localhost');
    assert.ok(db.pathname.startsWith('/ledger'));
    process.env.DATABASE_URL=process.env.DIRECT_URL=url;
}
const {resolveClient,register,publicAddress}=await import('../src/connect/registration.js');
const origin='https://staging.example';
const redirect_uri='https://agent.meta.ai/api/hatch/oauth/callback';
const body={client_name:'RichScript',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none'};
const cfg={clients:new Map(),origin,discovery:true};

test('registration binds issuer and exact callback without trusting supplied names',async()=>{
    const {client_id}=register(origin,body);
    const client=await resolveClient(cfg,client_id,redirect_uri);
    assert.equal(client.name,'agent.meta.ai');
    assert.ok(client.unverified);
    assert.ok(!await resolveClient(cfg,client_id,redirect_uri+'/'));
    assert.ok(!await resolveClient({...cfg,origin:'https://other.example'},client_id,redirect_uri));
    assert.ok(!await resolveClient({...cfg,discovery:false},client_id,redirect_uri));
    for(const uri of ['http://example.org/cb','https://user@example.org/cb','https://127.0.0.1/cb',
        'https://example.org/cb#x','https://example.org/cb?code=x','https://example.org:123/cb'])
        assert.equal(register(origin,{redirect_uris:[uri]}),null);
    assert.equal(register(origin,{...body,token_endpoint_auth_method:'client_secret_basic'}),null);
});

test('metadata documents require an exact issuer, same origin and public destination',async()=>{
    const id='https://agent.meta.ai/client.json';
    const doc={...body,client_id:id};
    assert.ok((await resolveClient(cfg,id,redirect_uri,async()=>doc)).unverified);
    assert.ok(!await resolveClient(cfg,id,redirect_uri,async()=>({...doc,client_id:id+'x'})));
    assert.ok(!await resolveClient(cfg,id,redirect_uri,async()=>({...doc,redirect_uris:[redirect_uri+'/']})));
    let calls=0;
    await resolveClient(cfg,'https://other.example/client.json',redirect_uri,async()=>calls++);
    assert.equal(calls,0);
    for(const ip of ['127.0.0.1','169.254.169.254','168.63.129.16','10.0.0.1','192.168.0.1','::1','::ffff:127.0.0.1'])
        assert.equal(publicAddress(ip),false);
    assert.ok(publicAddress('8.8.8.8'));
});

test('URL discovery, registration, read-only PKCE, SDK, management and revoke',{skip:!url},async t=>{
    process.env.CONNECT_ORIGIN=origin;
    process.env.CONNECT_CLIENTS=JSON.stringify([{id:'fixture',name:'Fixture',redirects:['https://desk.example/cb']}]);
    const {default:app}=await import('../src/app.js');
    const {default:db}=await import('../src/config/db.js');
    const server=app.listen(0,'127.0.0.1');
    await new Promise(r=>server.once('listening',r));
    const base='http://127.0.0.1:'+server.address().port;
    t.after(async()=>{server.close();await db.$disconnect()});
    const get=(path,init)=>fetch(base+path,{...init,redirect:'manual'});
    const post=(path,data,token)=>get(path,{method:'POST',headers:{'Content-Type':'application/json',
        ...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(data)});
    const resource=origin+'/mcp';
    const challenge=await get('/mcp',{method:'POST'});
    assert.equal(challenge.status,401);
    const uri=/resource_metadata="([^"]+)"/.exec(challenge.headers.get('www-authenticate'))[1];
    assert.equal(new URL(uri).origin,origin);
    const protectedResource=await (await get(new URL(uri).pathname)).json();
    assert.deepEqual(protectedResource.authorization_servers,[origin]);
    const discovery=await (await get('/.well-known/oauth-authorization-server')).json();
    assert.equal(discovery.registration_endpoint,origin+'/oauth/register');
    assert.equal(discovery.client_id_metadata_document_supported,true);
    const path=new URL(discovery.registration_endpoint).pathname;
    const response=await post(path,body);
    assert.equal(response.status,201);
    const registration=await response.json();
    assert.ok(!registration.client_secret && !registration.scope.includes(':write'));
    const {client_id}=registration;
    const password=randomUUID(),email=randomUUID()+'@example.invalid';
    const account=await post('/api/auth/register',{email,password,firstName:'Test',country:'IN',currency:'INR'});
    assert.equal(account.status,201);
    const owner={Authorization:'Bearer '+(await account.json()).accessToken};
    const code_verifier=randomBytes(32).toString('base64url');
    const authorize='/oauth/authorize?'+new URLSearchParams({client_id,resource,redirect_uri,state:'qa',
        response_type:'code',code_challenge_method:'S256',scope:'accounts:read entries:write',
        code_challenge:createHash('sha256').update(code_verifier).digest('base64url')});
    const page=await get(authorize);
    const html=await page.text();
    assert.match(html,/Unverified app/);
    assert.doesNotMatch(html,/entries:write|value="accounts:read" checked/);
    const csrf=/name="csrf" value="([^"]+)"/.exec(html)[1];
    const headers={origin,cookie:page.headers.get('set-cookie').split(';')[0]};
    const consent=permission=>get(authorize,{method:'POST',headers,body:new URLSearchParams({
        csrf,decision:'allow',permission,email,password})});
    assert.equal((await consent('entries:write')).status,400);
    const result=await consent('accounts:read');
    assert.equal(result.status,303);
    const callback=new URL(result.headers.get('location'));
    assert.equal(callback.origin+callback.pathname,redirect_uri);
    const exchange=await get('/oauth/token',{method:'POST',body:new URLSearchParams({
        client_id,resource,redirect_uri,code_verifier,grant_type:'authorization_code',code:callback.searchParams.get('code')})});
    assert.equal(exchange.status,200);
    const token=(await exchange.json()).access_token;
    const client=new Client({name:'registration-test',version:'1'});
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{
            requestInit:{headers:{Authorization:'Bearer '+token}}}));
        const names=(await client.listTools()).tools.map(t=>t.name);
        assert.ok(names.includes('list_accounts') && !names.includes('record_expense'));
        assert.ok(!(await client.callTool({name:'list_accounts',arguments:{}})).isError);
    } finally {await client.close()}
    assert.equal((await post('/mcp/tools/record_expense',{},token)).status,403);
    const managed=await (await get('/api/connect',{headers:owner})).json();
    const connection=(managed.data??managed).connections[0];
    assert.equal(connection.registered,false);
    assert.equal((await get('/api/connect/changes',{headers:owner})).status,200);
    assert.equal((await get('/api/connect/'+connection.id,{method:'DELETE',headers:owner})).status,200);
    assert.equal((await post('/mcp/tools/list_accounts',{},token)).status,401);
    let limited=false;
    for(let i=0;i<12;i++) if((await post(path,body)).status===429){limited=true;break}
    assert.ok(limited);
});
