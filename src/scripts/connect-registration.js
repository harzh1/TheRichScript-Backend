// Produce a host-neutral review packet on stdout. This command has no network access or registration side effects.
import { contracts } from '../../connect/contracts.js';
const [origin,id,redirect] = process.argv.slice(2);
function https(value) {
    const url = new URL(value);
    if(url.protocol!=='https:' || url.username || url.password || url.hash || value.includes('*') ||
        url.hostname==='localhost' || url.hostname==='127.0.0.1' || url.hostname==='[::1]') throw Error('Use a verified HTTPS URL');
    return url;
}
if (https(origin).origin!==origin || !/^[A-Za-z0-9._:-]{1,120}$/.test(id || '')) throw Error('Invalid issuer or client ID');
https(redirect);
console.log(JSON.stringify({
    status:'Draft for review',name:'RichScript Connect',description:'Review balances and propose bookkeeping entries for owner approval.',
    resource:origin+'/mcp',issuer:origin,client_id:id,redirect_uris:[redirect],
    authorization_endpoint:origin+'/oauth/authorize',token_endpoint:origin+'/oauth/token',
    revocation_endpoint:origin+'/oauth/revoke',code_challenge_method:'S256',token_endpoint_auth_method:'none',
    initial_scope:'accounts:read',openapi:origin+'/mcp/openapi.json',
    tools:Object.entries(contracts).map(([name,tool])=>({name,scope:tool.scope,readOnly:tool.descriptor.annotations.readOnlyHint}))
},null,2));
