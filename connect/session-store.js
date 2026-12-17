// Opt-in Windows storage. Secrets go through anonymous pipes, never arguments,
// environment variables, logs, or plaintext files.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, readFile, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function dpapi(operation,bytes,id) {
    const script = [
        "$ErrorActionPreference='Stop'",
        'Add-Type -AssemblyName System.Security',
        '$source=[Convert]::FromBase64String([Console]::ReadLine())',
        "$salt=[Text.Encoding]::ASCII.GetBytes('"+id+"')",
        '$out=[Security.Cryptography.ProtectedData]::'+operation+'($source,$salt,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Write([Convert]::ToBase64String($out))'
    ].join(';');
    return new Promise((resolve,reject)=>{
        const child=spawn(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
            ['-NoProfile','-NonInteractive','-Command',script],
            {windowsHide:true,timeout:10000,stdio:['pipe','pipe','ignore']});
        let result='';
        child.stdout.on('data',chunk=>{result+=chunk;});
        child.once('error',reject);
        child.stdin.on('error',reject);
        child.once('close',code=>code===0 && result
            ? resolve(Buffer.from(result,'base64')) : reject(Error('Windows credential storage unavailable')));
        child.stdin.end(bytes.toString('base64')+'\n');
    });
}

export function sessionStore(profile,identity) {
    if(!profile) return null;
    if(process.platform!=='win32' || !process.env.LOCALAPPDATA || !/^[\w.-]{1,64}$/.test(profile))
        throw Error('Choose a named RichScript profile on Windows, or leave persistence off');
    const id=createHash('sha256').update(JSON.stringify([profile,...identity])).digest('hex');
    const folder=join(process.env.LOCALAPPDATA,'TheRichScript','Connect');
    const file=join(folder,id+'.bin');
    async function read(){
        let encrypted;
        try { encrypted=await readFile(file); }
        catch(err){ if(err.code==='ENOENT') return; throw err; }
        const value=JSON.parse((await dpapi('Unprotect',encrypted,id)).toString('utf8'));
        if(!value.access_token || !value.refresh_token || !Number.isFinite(value.renewAt))
            throw Error('Invalid saved login');
        return value;
    }
    async function write(value){
        const temp=file+'.'+randomUUID()+'.tmp';
        await writeFile(temp,await dpapi('Protect',Buffer.from(JSON.stringify(value)),id),{flag:'wx',mode:0o600});
        await rename(temp,file);
    }
    async function clear(){
        try {await unlink(file);} catch(err){if(err.code!=='ENOENT')throw err;}
    }
    // One refresh at a time across Codex processes. Re-read the latest rotated
    // session inside the lock before deciding whether another exchange is needed.
    async function exclusive(work){
        await mkdir(folder,{recursive:true});
        const lock=file+'.lock';
        for(let attempt=0;attempt<150;attempt++){
            try { await writeFile(lock,String(process.pid),{flag:'wx'}); break; }
            catch(err){
                if(err.code!=='EEXIST'||attempt===149)throw err;
                const info=await stat(lock).catch(()=>null);
                if(info && Date.now()-info.mtimeMs>60000) await unlink(lock).catch(()=>{});
                await delay(100);
            }
        }
        try {return await work();}
        finally {await unlink(lock).catch(()=>{});}
    }
    return {read,write,clear,exclusive};
}
