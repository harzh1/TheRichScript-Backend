import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

test('production preflight denies missing approval, backup and invalid slot settings without revealing credentials',()=>{
    const sha = 'a'.repeat(40);
    const url = 'postgresql://fixture:private-canary@127.0.0.1:1/ledger_test?sslmode=require';
    for(const [approval,backup] of [['','backup-id'],[sha,''],[sha,'backup-id']]){
        const result = spawnSync(process.execPath,['src/scripts/release-check.js'],{
            env:{...process.env,JWT_SECRET:'fixture',RELEASE_TARGET:'production',GITHUB_SHA:sha,APPROVED_SHA:approval,
                RECOVERY_POINT:backup,DATABASE_URL:url,DIRECT_URL:url},input:'[]',encoding:'utf8',timeout:10000
        });
        assert.equal(result.status,1);
        assert.match(result.stderr,/Release blocked/);
        assert.doesNotMatch(result.stdout+result.stderr,/private-canary/);
    }
});
test('registration packet is read-only by default and contains no approval tool',()=>{
    const command = redirect=>spawnSync(process.execPath,['src/scripts/connect-registration.js',
        'https://api.example.com','fixture',redirect],{encoding:'utf8'});
    const result = command('https://host.example/callback');
    assert.equal(result.status,0);
    const packet = JSON.parse(result.stdout);
    assert.equal(packet.initial_scope,'accounts:read');
    assert.equal(packet.code_challenge_method,'S256');
    assert.ok(packet.tools.every(tool=>!tool.name.includes('approve')));
    assert.notEqual(command('https://host.example/*').status,0);
    assert.notEqual(command('http://host.example/callback').status,0);
});
