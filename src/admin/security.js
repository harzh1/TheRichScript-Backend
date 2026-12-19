import {createCipheriv,createDecipheriv,randomBytes,createHash} from 'node:crypto';
import {TOTP,Secret} from 'otpauth';
import bcrypt from 'bcryptjs';
import {z} from 'zod';
import db from '../config/db.js';

function key(){
    if(!/^[a-f0-9]{64}$/i.test(process.env.ADMIN_MFA_KEY||'')) throw Error('Set an independent 32-byte hex ADMIN_MFA_KEY');
    return Buffer.from(process.env.ADMIN_MFA_KEY,'hex');
}
export function authenticator(email,secret=new Secret({size:20})){
    return new TOTP({issuer:'RichScript Admin',label:email,secret});
}
function seal(id,secret){
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(),iv);
    cipher.setAAD(Buffer.from(id));
    return Buffer.concat([iv,cipher.update(secret),cipher.final(),cipher.getAuthTag()]).toString('base64');
}
function open(id,text){
    const raw=Buffer.from(text,'base64'),cipher=createDecipheriv('aes-256-gcm',key(),raw.subarray(0,12));
    cipher.setAAD(Buffer.from(id));
    cipher.setAuthTag(raw.subarray(-16));
    return Secret.fromBase32(Buffer.concat([cipher.update(raw.subarray(12,-16)),cipher.final()]).toString());
}
export const digest=text=>createHash('sha256').update(text).digest('hex');
function step(otp,token){
    const timestamp=Date.now();
    const delta=otp.validate({token,timestamp,window:1});
    return delta===null ? -1n : BigInt(Math.floor(timestamp/30000)+delta);
}
export async function provision(input,otp,code){
    const {email,firstName,lastName,password}=z.strictObject({email:z.email(),firstName:z.string().trim().min(1).max(80),
        lastName:z.string().trim().max(80),password:z.string().min(14).refine(s=>Buffer.byteLength(s)<=72)}).parse(input);
    const counter=step(otp,code);
    if(counter<0n) throw Error('Invalid code');
    const passwordHash=await bcrypt.hash(password,12);
    return db.$transaction(async tx=>{
        if(await tx.user.findFirst({where:{email:{equals:email,mode:'insensitive'}}})) throw Error('Existing account');
        const {id}=await tx.user.create({data:{email,firstName,lastName,passwordHash,role:'ADMIN'}});
        await tx.adminCredential.create({data:{userId:id,secret:seal(id,otp.secret.base32),counter}});
        await tx.adminAudit.create({data:{actor:id,action:'CREATE_ADMIN',target:id}});
        return id;
    });
}
export async function unlock(id,password,code,authorization){
    const c=await db.adminCredential.findUnique({where:{userId:id},include:{user:true}});
    if(!c || !c.user.isActive || c.user.deletedAt || c.user.role!=='ADMIN' ||
        !await bcrypt.compare(password,c.user.passwordHash)) return;
    const counter=step(authenticator(c.user.email,open(id,c.secret)),code);
    const token=randomBytes(32).toString('base64url');
    return db.$transaction(async tx=>{
        const changed=await tx.adminCredential.updateMany({where:{userId:id,counter:{lt:counter},
            user:{passwordHash:c.user.passwordHash}},data:{counter}});
        if(!changed.count)return;
        await tx.adminSession.deleteMany({where:{userId:id}});
        await tx.adminSession.create({data:{digest:digest(token+authorization),userId:id,expires:new Date(Date.now()+600000)}});
        await tx.adminAudit.create({data:{actor:id,action:'UNLOCK',target:id}});
        return token;
    });
}
