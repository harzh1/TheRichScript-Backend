import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Writable } from 'node:stream';
import { upload, uploadAvatar, cloudinary } from '../src/config/cloudinary.js';

test('image adapters stream to the expected folders and return secure URLs',async t=>{
    const app = express();
    const folders = [];
    t.mock.method(cloudinary.uploader,'upload_stream',(options,done)=>{
        assert.equal(options.resource_type,'image');
        folders.push(options.folder);
        return new Writable({write(chunk,enc,next){next();},final(next){
            done(null,{secure_url:'https://example.invalid/file',public_id:'file',bytes:3});
            next();
        }});
    });
    const result = (req,res)=>res.json({url:req.file.path,id:req.file.filename});
    app.post('/receipt',upload.single('image'),result);
    app.post('/avatar',uploadAvatar.single('image'),result);
    const server = app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    t.after(()=>server.close());
    for(const route of ['receipt','avatar']){
        const body = new FormData();
        body.append('image',new Blob(['abc'],{type:'image/png'}),'image.png');
        const response = await fetch('http://127.0.0.1:'+server.address().port+'/'+route,{method:'POST',body});
        assert.deepEqual(await response.json(),{url:'https://example.invalid/file',id:'file'});
    }
    assert.deepEqual(folders,['finspace_receipts','therichscript_avatars']);
});
