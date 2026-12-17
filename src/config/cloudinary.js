import { v2 as cloudinary } from 'cloudinary';
import { pipeline } from 'node:stream';
import multer from 'multer';

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

// Stream directly to Cloudinary v2. Maintain Multer's file.path/filename
// contract for receipts, goal images, avatars and income source icons.
function imageUpload(folder) {
    const storage = {
        _handleFile(req,file,callback) {
            let complete = false;
            const finish = (error,result) => {
                if (complete) return;
                complete = true;
                if (error || !result?.secure_url || !result.public_id)
                    return callback(new Error('Image upload failed'));
                callback(null,{path:result.secure_url,filename:result.public_id,size:result.bytes});
            };
            const stream = cloudinary.uploader.upload_stream({
                folder,resource_type:'image',allowed_formats:['jpg','png','jpeg','webp']
            },finish);
            pipeline(file.stream,stream,error=>{ if(error) finish(error); });
        },
        _removeFile(req,file,callback) {
            cloudinary.uploader.destroy(file.filename).then(()=>callback(null),()=>callback(new Error('Image cleanup failed')));
        }
    };
    return multer({storage,limits:{fileSize:10*1024*1024,files:5}});
}

export const upload = imageUpload('finspace_receipts');
export const uploadAvatar = imageUpload('therichscript_avatars');
export { cloudinary };
