const express = require('express');
const router = express.Router();
const { getProducts, getMyProducts, getProductById, createProduct, quickCreateProduct, updateProduct, deleteProduct } = require('../controllers/productController');
const { protect, optionalProtect, vendor } = require('../middleware/authMiddleware');
const { parser } = require('../config/cloudinary');

router.post('/quick', protect, vendor, parser.array('images', 10), quickCreateProduct);
router.get('/mine', protect, vendor, getMyProducts);

router.route('/')
    .get(getProducts)
    .post(protect, vendor, parser.array('images', 5), createProduct);

router.route('/:id')
    .get(optionalProtect, getProductById)
    .put(protect, vendor, parser.array('images', 5), updateProduct)
    .delete(protect, vendor, deleteProduct);

module.exports = router;
