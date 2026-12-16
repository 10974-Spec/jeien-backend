const Product = require('../models/Product');
const { buildQuickProduct } = require('../utils/vendorPhone');
const { VENDOR_AGREEMENT_VERSION, VENDOR_TICKS } = require('../utils/agreements');

// @desc    Fetch all products (public — only approved and active)
// @route   GET /api/products
const getProducts = async (req, res) => {
    try {
        const filter = { isApproved: true, isActive: true };

        // Handle global search query (q or keyword)
        const searchRaw = req.query.q || req.query.keyword;
        if (searchRaw) {
            filter.$or = [
                { name: { $regex: searchRaw } }
            ];
        }

        // Handle exact category filter if clicked from sidebar/grid
        if (req.query.category) {
            filter.category = req.query.category;
        }

        if (req.query.salesType) {
            // If filtering by wholesale, also include products that do 'both'
            if (req.query.salesType === 'wholesale') {
                filter.salesType = { $in: ['wholesale', 'both'] };
            } else {
                filter.salesType = req.query.salesType;
            }
        }

        const pageSize = req.query.limit ? Number(req.query.limit) : 1000;
        const page = Number(req.query.pageNumber) || 1;
        const count = await Product.countDocuments(filter);
        const products = await Product.find(filter, { limit: pageSize, skip: pageSize * (page - 1) });

        res.json({ products, page, pages: Math.ceil(count / pageSize) });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// @desc    Fetch all products (vendor sees own products regardless of approval)
// @route   GET /api/products/mine
const getMyProducts = async (req, res) => {
    try {
        const products = await Product.find({ vendor: req.user._id });
        res.json(products);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// @desc    Fetch single product
// @route   GET /api/products/:id
const getProductById = async (req, res) => {
    try {
        const product = await Product.findById(req.params.id, true); // true = populate vendor
        if (!product) return res.status(404).json({ message: 'Product not found' });
        // Pending/inactive products are not public: only the owning vendor
        // or an admin may preview them (quick uploads included).
        if (!(product.isApproved && product.isActive)) {
            const vendorId = product.vendor?._id?.toString() || product.vendor?.toString();
            const isOwner = req.user && vendorId === req.user._id.toString();
            if (!isOwner && req.user?.role !== 'admin') {
                return res.status(404).json({ message: 'Product not found' });
            }
        }
        res.json(product);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// @desc    Create a product
// @route   POST /api/products
const createProduct = async (req, res) => {
    try {
        if (req.user.role === 'vendor' && req.user.vendorAgreementVersion !== VENDOR_AGREEMENT_VERSION) return res.status(403).json({ message: 'Tick all 6 vendor agreement confirmations before uploading products.', code: 'VENDOR_AGREEMENT_REQUIRED', agreementVersion: VENDOR_AGREEMENT_VERSION, ticks: VENDOR_TICKS });
        const { name, price, description, category, stock, originalPrice, sizes, colors, tags, salesType, wholesalePrice, wholesaleMinQty, volumeLitres, weightKg } = req.body;
        if (!name || !String(name).trim() || !description || !String(description).trim() || !category) {
            return res.status(400).json({ message: 'Name, description and category are required' });
        }
        if (!Number.isFinite(Number(price)) || Number(price) <= 0) {
            return res.status(400).json({ message: 'Enter a valid price in KSh' });
        }
        if (stock !== undefined && (!Number.isInteger(Number(stock)) || Number(stock) < 0)) {
            return res.status(400).json({ message: 'Enter a valid stock quantity' });
        }
        if (volumeLitres !== undefined && volumeLitres !== '' && (!Number.isFinite(Number(volumeLitres)) || Number(volumeLitres) < 0 || Number(volumeLitres) > 100000)) {
            return res.status(400).json({ message: 'Product volume must be between 0 and 100000 litres' });
        }
        if (weightKg !== undefined && weightKg !== '' && (!Number.isFinite(Number(weightKg)) || Number(weightKg) < 0 || Number(weightKg) > 100000)) {
            return res.status(400).json({ message: 'Product weight must be between 0 and 100000 kg' });
        }
        let images = [];
        if (req.files) images = req.files.map(f => f.path);

        const product = await Product.create({
            name, price, description, category,
            stock: stock || 0,
            originalPrice,
            images,
            sizes: sizes ? (Array.isArray(sizes) ? sizes : sizes.split(',').map(s => s.trim())) : [],
            colors: colors ? (Array.isArray(colors) ? colors : colors.split(',').map(s => s.trim())) : [],
            tags: tags ? (Array.isArray(tags) ? tags : tags.split(',').map(s => s.trim())) : [],
            salesType: salesType || 'retail',
            wholesalePrice,
            wholesaleMinQty: wholesaleMinQty || 5,
            volumeLitres: volumeLitres === undefined || volumeLitres === '' ? 0 : Number(volumeLitres),
            weightKg: weightKg === undefined || weightKg === '' ? 0 : Number(weightKg),
            vendor: req.user._id,
            isApproved: false, // Requires admin approval
            isActive: false, // Hidden everywhere public until approved
        });

        res.status(201).json(product);
    } catch (e) { res.status(400).json({ message: e.message }); }
};

// @desc    Update a product  
// @route   PUT /api/products/:id
const updateProduct = async (req, res) => {
    try {
        const { name, price, description, category, stock, originalPrice, isActive, sizes, colors, tags, salesType, wholesalePrice, wholesaleMinQty, volumeLitres, weightKg } = req.body;
        const product = await Product.findById(req.params.id);
        if (!product) return res.status(404).json({ message: 'Product not found' });

        if (product.vendor.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
            return res.status(401).json({ message: 'Not authorized' });
        }

        if (price !== undefined && (!Number.isFinite(Number(price)) || Number(price) <= 0)) {
            return res.status(400).json({ message: 'Enter a valid price in KSh' });
        }
        if (stock !== undefined && (!Number.isInteger(Number(stock)) || Number(stock) < 0)) {
            return res.status(400).json({ message: 'Enter a valid stock quantity' });
        }
        product.name = name || product.name;
        product.price = price !== undefined ? Number(price) : product.price;
        product.description = description || product.description;
        product.category = category || product.category;
        product.stock = stock !== undefined ? Number(stock) : product.stock;
        product.originalPrice = originalPrice !== undefined ? originalPrice : product.originalPrice;
        if (isActive !== undefined) product.isActive = isActive;
        if (sizes) product.sizes = Array.isArray(sizes) ? sizes : sizes.split(',').map(s => s.trim());
        if (colors) product.colors = Array.isArray(colors) ? colors : colors.split(',').map(s => s.trim());
        if (tags) product.tags = Array.isArray(tags) ? tags : tags.split(',').map(s => s.trim());
        if (salesType) product.salesType = salesType;
        if (wholesalePrice !== undefined) product.wholesalePrice = wholesalePrice;
        if (wholesaleMinQty !== undefined) product.wholesaleMinQty = wholesaleMinQty;
        if (volumeLitres !== undefined && volumeLitres !== '') {
            if (!Number.isFinite(Number(volumeLitres)) || Number(volumeLitres) < 0 || Number(volumeLitres) > 100000) {
                return res.status(400).json({ message: 'Product volume must be between 0 and 100000 litres' });
            }
            product.volumeLitres = Number(volumeLitres);
        }
        if (weightKg !== undefined && weightKg !== '') {
            if (!Number.isFinite(Number(weightKg)) || Number(weightKg) < 0 || Number(weightKg) > 100000) {
                return res.status(400).json({ message: 'Product weight must be between 0 and 100000 kg' });
            }
            product.weightKg = Number(weightKg);
        }

        // If new images uploaded, append (or replace)
        if (req.files && req.files.length > 0) {
            const newImages = req.files.map(f => f.path);
            product.images = req.body.replaceImages ? newImages : [...product.images, ...newImages];
        }

        // Editing resets approval for vendor edits (not admin edits), and
        // hides the product again until an admin re-approves it.
        if (req.user.role !== 'admin') { product.isApproved = false; product.isActive = false; }

        const updated = await Product.save(product);
        res.json(updated);
    } catch (e) { res.status(400).json({ message: e.message }); }
};

// @desc    Delete a product
// @route   DELETE /api/products/:id
const deleteProduct = async (req, res) => {
    try {
        const product = await Product.findById(req.params.id);
        if (!product) return res.status(404).json({ message: 'Product not found' });
        if (product.vendor.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
            return res.status(401).json({ message: 'Not authorized' });
        }
        await Product.findByIdAndDelete(req.params.id);
        res.json({ message: 'Product removed' });
    } catch (e) { res.status(500).json({ message: e.message }); }
};


// POST /api/products/quick — seamless vendor upload: photos + name + price + description only.
// Always pending approval + inactive: hidden from jeien.com until admin approves.
const quickCreateProduct=async(req,res)=>{try{
 if(req.user.vendorAgreementVersion!==VENDOR_AGREEMENT_VERSION) return res.status(403).json({message:'Tick all 6 vendor agreement confirmations before uploading products.',code:'VENDOR_AGREEMENT_REQUIRED',agreementVersion:VENDOR_AGREEMENT_VERSION,ticks:VENDOR_TICKS});
 const payload=buildQuickProduct({body:req.body,files:req.files||[],vendorId:req.user._id});
 const product=await Product.create(payload);
 res.status(201).json({...product,readyForJeien:false,status:'pending_approval',message:'Product uploaded — appears on jeien.com after approval'});
}catch(e){res.status(e.status||400).json({message:e.message});}};

module.exports = { quickCreateProduct, getProducts, getMyProducts, getProductById, createProduct, updateProduct, deleteProduct };
