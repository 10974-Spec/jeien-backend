const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
});

const storage = new CloudinaryStorage({
    cloudinary: cloudinary,
    params: {
        folder: 'jeien_products',
        allowed_formats: ['jpg','png','jpeg','webp'],
    },
});

const parser = multer({ storage, limits:{fileSize:8*1024*1024,files:10} });

module.exports = { cloudinary, parser };
