import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = process.env.CONNECT_ORIGIN;
const url = new URL(origin);
assert.ok(url.origin===origin && (url.protocol==='https:' ||
    (url.protocol==='http:' && url.hostname==='127.0.0.1')));
async function check(path,status=200,method='GET') {
    const response = await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,status,path+' returned '+response.status);
    if (path!=='/api/ready') assert.match(response.headers.get('cache-control') || '',/no-store/);
    return response;
}

for(let i=0;;i++){
    try {
        const health = await (await check('/api/ready')).json();
        assert.equal(health.status,'ready');
        assert.equal(health.connect,true);
        if (process.env.EXPECTED_RELEASE) assert.equal(health.release,process.env.EXPECTED_RELEASE);
        break;
    } catch(error){
        if(i>=24) throw error;
        await sleep(2000);
    }
}
const resource = await (await check('/.well-known/oauth-protected-resource/mcp')).json();
assert.equal(resource.resource,origin+'/mcp');
assert.deepEqual(resource.authorization_servers,[origin]);
const auth = await (await check('/.well-known/oauth-authorization-server')).json();
assert.equal(auth.issuer,origin);
assert.deepEqual(auth.code_challenge_methods_supported,['S256']);
assert.equal(auth.authorization_endpoint,origin+'/oauth/authorize');
assert.equal(auth.token_endpoint,origin+'/oauth/token');
const response = await check('/mcp',401,'POST');
assert.ok(response.headers.get('www-authenticate')?.includes(origin+'/.well-known/oauth-protected-resource/mcp'));
await check('/api/connect',401);
const spec = await (await check('/mcp/openapi.json')).json();
const paths = Object.keys(spec.paths);
assert.ok(paths.includes('/mcp/tools/list_accounts') && paths.includes('/mcp/tools/record_expense'));
assert.ok(paths.every(p=>p.startsWith('/mcp/tools/') && !p.includes('approve')));
console.log('Connect ready, '+paths.length+' operations. Discovery and authentication checks passed.');
