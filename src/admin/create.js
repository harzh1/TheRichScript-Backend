import {input,password,confirm} from '@inquirer/prompts';
import db from '../config/db.js';
import {authenticator,provision} from './security.js';

try {
    if(!process.stdin.isTTY || !process.stdout.isTTY || !process.env.ADMIN_MFA_KEY) throw Error();
    const url=new URL(process.env.DATABASE_URL);
    if (!['localhost','127.0.0.1','[::1]'].includes(url.hostname)) {
        const project=process.env.ADMIN_STAGING_PROJECT;
        if(process.env.RICHSCRIPT_ENV!=='staging' || project!=='tlxnxswmicdpzvmaaumz' ||
            !(url.hostname==='db.'+project+'.supabase.co' ||
              (url.hostname.endsWith('.pooler.supabase.com') && decodeURIComponent(url.username)==='postgres.'+project)))
            throw Error();
    }
    if(!await confirm({message:'Create the only Admin on '+url.hostname+url.pathname+'?',default:false})) throw Error();
    if(await db.user.count({where:{role:'ADMIN'}})) throw Error();
    const firstName=await input({message:'First name'});
    const lastName=await input({message:'Last name (optional)'});
    const email=(await input({message:'New email'})).trim().toLowerCase();
    const pass=await password({message:'Password (14+ characters, max 72 bytes)'});
    if(pass!==await password({message:'Confirm password'})) throw Error();
    const otp=authenticator(email);
    console.log('Add this private setup key to your authenticator for RichScript Admin (TOTP):',otp.secret.base32);
    const code=await password({message:'Authenticator code'});
    console.clear();
    await provision({firstName,lastName,email,password:pass},otp,code);
    console.log('Admin created. Use a fresh code to unlock Admin Center.');
} catch {
    console.error('Admin creation stopped. Check the target, MFA key, existing accounts, password and authenticator code.');
    process.exitCode=1;
} finally {await db.$disconnect()}
