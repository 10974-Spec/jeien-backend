const User = require('../models/User');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const Setting = require('../models/Setting');
const Message = require('../models/Message');
const Product = require('../models/Product');
const sendSMS = require('../utils/sms');
const { reconcileOrders } = require('../utils/paymentReconciliation');
const { publicOrder, buyerPhone, buyerName, buyerEmail } = require('../utils/guestCheckout');
const { isCashOnDelivery, isImportOrder } = require('../utils/delivery');
const stripPassword = (u) => { if (!u) return u; const { password, passwordResetToken, ...rest } = u; return rest; };

// ─── USER MANAGEMENT ──────────────────────────────────────────────────────────

const getUsers = async (req, res) => {
    try {
        const users = await User.find({});
        // Strip password
        res.json(users.map(u => { const { password, ...rest } = u; return rest; }));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const deleteUser = async (req, res) => {
    try {
        await User.findByIdAndDelete(req.params.id);
        res.json({ message: 'User deleted' });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const createAdminUser = async (req, res) => {
    try {
        const { name, password, role, phone, storeName } = req.body;
        const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : null;
        if (!name || !email) return res.status(400).json({ message: 'Name and email are required' });
        if (role && !['user', 'vendor', 'admin'].includes(role)) return res.status(400).json({ message: 'Invalid role' });
        if (!password || String(password).length < 8) return res.status(400).json({ message: 'Set a password of at least 8 characters' });
        const userExists = await User.findOne({ email });
        if (userExists) return res.status(400).json({ message: 'User already exists' });

        const bcrypt = require('bcryptjs');
        const hashedPassword = await bcrypt.hash(password, 10);

        const user = await User.create({
            name, email,
            password: hashedPassword,
            role: role || 'user',
            phone,
            storeName: role === 'vendor' ? storeName : undefined,
            vendorStatus: role === 'vendor' ? 'approved' : 'pending'
        });
        res.status(201).json(stripPassword(user));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const deleteUsersBulk = async (req, res) => {
    try {
        const { userIds } = req.body;
        if (!userIds || !userIds.length) return res.status(400).json({ message: 'No users selected' });
        await User.deleteMany({ _id: { $in: userIds }, role: { $ne: 'admin' } });
        res.json({ message: 'Users bulk deleted' });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const updateVendorStatus = async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user || user.role !== 'vendor') return res.status(404).json({ message: 'Vendor not found' });
        const status = req.body.status || 'approved';
        if (!['pending', 'approved', 'rejected', 'suspended'].includes(status)) {
            return res.status(400).json({ message: 'Invalid vendor status' });
        }
        user.vendorStatus = status;
        user.isVerified = user.vendorStatus === 'approved';
        const updated = await User.save(user);
        res.json(stripPassword(updated));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── PRODUCT MANAGEMENT ───────────────────────────────────────────────────────

const getAllProducts = async (req, res) => {
    try {
        const products = await Product.find({});
        res.json(products);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const approveProduct = async (req, res) => {
    try {
        const product = await Product.findById(req.params.id);
        if (!product) return res.status(404).json({ message: 'Product not found' });
        product.isApproved = req.body.isApproved === undefined ? true : (req.body.isApproved === true || req.body.isApproved === 'true');
        product.isActive = product.isApproved;
        const updated = await Product.save(product);
        res.json(updated);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const deleteAnyProduct = async (req, res) => {
    try {
        await Product.findByIdAndDelete(req.params.id);
        res.json({ message: 'Product deleted' });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const toggleFeaturedProduct = async (req, res) => {
    try {
        const product = await Product.findById(req.params.id);
        if (!product) return res.status(404).json({ message: 'Not found' });
        product.isFeatured = !product.isFeatured;
        const updated = await Product.save(product);
        res.json(updated);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── ORDER MANAGEMENT ─────────────────────────────────────────────────────────

const getAllOrders = async (req, res) => {
    try {
        const orders = await Order.find({});
        await reconcileOrders(orders);
        res.json(orders.map(publicOrder));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── PAYMENT HISTORY ──────────────────────────────────────────────────────────

const getPayments = async (req, res) => {
    try {
        const payments = await Payment.find({});
        res.json(payments);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const cancelOrder = async (req, res) => {
    try {
        const { reasonMessage } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ message: 'Order not found' });

        order.status = 'Cancelled';
        await Order.save(order);

        if (reasonMessage) {
            const userId = order.user?._id || (typeof order.user === 'string' ? order.user : null);
            if (userId) {
                await Message.create({
                    sender: req.user._id,
                    recipient: userId,
                    order: order._id,
                    subject: `Order #${order._id.toString().substring(0, 8)} Cancelled`,
                    content: reasonMessage
                }).catch(() => {});
            }
            // Guest buyers have no inbox/email: SMS only if configured
            // (fail-soft), otherwise they contact the seller manually.
            const userPhone = buyerPhone(order);
            if (userPhone) {
                let smsPhone = userPhone.toString().trim();
                if (smsPhone.startsWith('0')) smsPhone = '+254' + smsPhone.substring(1);
                else if (smsPhone.startsWith('254')) smsPhone = '+' + smsPhone;
                else if (!smsPhone.startsWith('+')) smsPhone = '+' + smsPhone;
                const smsMsg = `Jeien Agencies: Your order #${order._id.toString().substring(0, 8)} has been cancelled. Reason: ${reasonMessage}`;
                await sendSMS(smsPhone, smsMsg).catch(err => console.error('SMS Send fail on cancel:', err));
            }
        }

        res.json(publicOrder(order));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const updateOrderStatus = async (req, res) => {
    try {
        const { status } = req.body;
        const allowed = ['pending', 'quote_pending', 'paid', 'processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded'];
        const importAllowed = ['quote_pending','quote_confirmed','payment_pending','paid','deposit_pending','deposit_paid','ordered','shipped','arrived','out_for_delivery','delivered','cancelled'];
        if (status && !allowed.includes(status)) return res.status(400).json({ message: 'Invalid order status' });
        if (req.body.importStatus && !importAllowed.includes(req.body.importStatus)) return res.status(400).json({ message: 'Invalid import status' });
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ message: 'Order not found' });
        // Import quote confirmation: admin records final landed total +
        // ETA; only then does the FULL amount become due on order. The
        // full amount includes supplier handling, shipping, customs and
        // warehouse charges (confirm-first).
        if (req.body.importQuoteTotal !== undefined || req.body.importEta !== undefined || req.body.importQuoteNote !== undefined || req.body.importStatus) {
            if (!isImportOrder(order)) return res.status(400).json({ message: 'Order is not an Import order' });
            if (req.body.importQuoteTotal !== undefined) {
                const q = Number(req.body.importQuoteTotal);
                if (!Number.isFinite(q) || q <= 0) return res.status(400).json({ message: 'Import quote total must be above zero' });
                order.importQuoteTotal = Math.round(q*100)/100;
                order.totalPrice = order.importQuoteTotal;
                order.depositAmount = 0;
                order.balanceDue = Math.max(0, order.totalPrice - Number(order.amountPaid||0));
            }
            if (req.body.importEta !== undefined) order.importEta = String(req.body.importEta||'').trim().slice(0,200) || null;
            if (req.body.importQuoteNote !== undefined) order.importQuoteNote = String(req.body.importQuoteNote||'').trim().slice(0,500) || null;
            order.importStatus = req.body.importStatus || 'quote_confirmed';
            if (order.importStatus === 'quote_confirmed') {
                order.importQuoteConfirmedAt = order.importQuoteConfirmedAt || new Date().toISOString();
                if (['quote_pending','pending'].includes(String(order.status))) order.status = 'pending';
            }
        }
        if (status) order.status = status;
        if (status === 'paid' && !order.isPaid) {
            order.isPaid = true; order.paidAt = new Date().toISOString();
            order.amountPaid = Number(order.totalPrice || 0);
            order.deliveryFeePaid = true;
            order.deliveryPaidAt = order.deliveryPaidAt || order.paidAt;
            order.depositPaid = true;
            order.depositPaidAt = order.depositPaidAt || order.paidAt;
            order.balanceDue = 0;
        }
        // Import is paid in full on order: never settle it at delivery.
        if (status === 'delivered' && isImportOrder(order) && !order.isPaid) {
            return res.status(400).json({ message: 'Import orders must be paid in full on order before delivery' });
        }
        if (status === 'delivered' && isImportOrder(order)) order.importStatus = 'delivered';
        // COD delivered via admin status: remaining 50% collected, same
        // settle as PUT /orders/:id/deliver (admin override, no block).
        if (status === 'delivered' && !order.isPaid && isCashOnDelivery(order.paymentMethod)) {
            order.isPaid = true; order.paidAt = new Date().toISOString();
            order.amountPaid = Number(order.totalPrice || 0);
            order.deliveryFeePaid = true;
            order.deliveryPaidAt = order.deliveryPaidAt || order.paidAt;
            order.depositPaid = true;
            order.depositPaidAt = order.depositPaidAt || order.paidAt;
            order.balanceDue = 0;
            order.paymentStatus = 'PAID';
            order.invoiceStatus = 'PAID';
        }
        const updated = await Order.save(order);
        const phone = buyerPhone(order);
        if (phone && ['paid', 'shipped', 'delivered', 'cancelled'].includes(status)) {
            try {
                await sendSMS(phone, `Jeien: order ${String(order._id).slice(-8).toUpperCase()} is now ${status}. Contact the seller manually if you need help.`);
            } catch (_) { /* SMS optional/fail-soft */ }
        }
        res.json(publicOrder(updated));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── STATS ────────────────────────────────────────────────────────────────────

const getStats = async (req, res) => {
    try {
        const salesAmount = await Order.sumPaidTotalPrice();

        const [usersCount, vendorsCount, ordersCount, productsCount, pendingProducts] = await Promise.all([
            User.countDocuments({ role: 'user' }),
            User.countDocuments({ role: 'vendor' }),
            Order.countDocuments({}),
            Product.countDocuments({}),
            Product.countDocuments({ isApproved: false }),
        ]);

        const sixMonthsAgo = new Date();
        sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
        const monthlyRevenue = await Order.monthlyRevenue(sixMonthsAgo);

        const topCategoriesRaw = await Order.topCategories();
        const colors = ['#3b82f6', '#8b5cf6', '#f59e0b', '#ef4444', '#10b981', '#ec4899'];
        const topCategories = topCategoriesRaw.map((cat, index) => ({
            ...cat,
            color: colors[index % colors.length]
        }));

        res.json({
            salesAmount,
            commission: salesAmount * 0.07,
            vendorEarnings: salesAmount * 0.93,
            usersCount, vendorsCount, ordersCount, productsCount, pendingProducts,
            monthlyRevenue, topCategories
        });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── REPORTS ──────────────────────────────────────────────────────────────────

const getReport = async (req, res) => {
    try {
        const { type } = req.params;
        const { download } = req.query;
        let data = [], fields = [];

        if (type === 'sales') {
            const orders = await Order.find({ isPaid: true });
            data = orders.map(o => ({
                orderId: o._id, customer: buyerName(o), email: buyerEmail(o), phone: buyerPhone(o),
                amount: o.totalPrice, status: o.status, paidAt: o.paidAt
            }));
            fields = ['orderId', 'customer', 'email', 'phone', 'amount', 'status', 'paidAt'];
        } else if (type === 'users') {
            const users = await User.find({});
            data = users.map(u => ({ id: u._id, name: u.name, email: u.email, role: u.role, createdAt: u.createdAt }));
            fields = ['id', 'name', 'email', 'role', 'createdAt'];
        } else if (type === 'vendors') {
            const vendors = await User.find({ role: 'vendor' });
            data = vendors.map(v => ({ id: v._id, name: v.name, store: v.storeName, status: v.vendorStatus, createdAt: v.createdAt }));
            fields = ['id', 'name', 'store', 'status', 'createdAt'];
        } else if (type === 'products') {
            const products = await Product.find({});
            data = products.map(p => ({ id: p._id, name: p.name, vendor: p.vendor?.storeName || p.vendorStoreName, price: p.price, stock: p.stock, approved: p.isApproved }));
            fields = ['id', 'name', 'vendor', 'price', 'stock', 'approved'];
        } else {
            return res.status(400).json({ message: 'Unknown report type' });
        }

        if (download === '1') {
            const { Parser } = require('json2csv');
            const json2csvParser = new Parser({ fields });
            const csv = json2csvParser.parse(data);
            res.header('Content-Type', 'text/csv');
            res.attachment(`${type}-report-${new Date().toISOString().split('T')[0]}.csv`);
            return res.send(csv);
        }

        res.json(data);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── ADMIN PRODUCT CREATION ───────────────────────────────────────────────────

const createAdminProduct = async (req, res) => {
    try {
        const { name, description, price, category, stock, images, colors, sizes, tags, salesType, wholesalePrice, wholesaleMinQty } = req.body;
        if (!name || !price || !category) return res.status(400).json({ message: 'Name, price and category are required' });
        for (const [field, label] of [['volumeLitres', 'volume'], ['weightKg', 'weight']]) {
            const v = req.body[field];
            if (v !== undefined && v !== '' && (!Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 100000)) {
                return res.status(400).json({ message: `Product ${label} must be between 0 and 100000` });
            }
        }

        const product = await Product.create({
            name,
            description: description || '',
            price: Number(price),
            originalPrice: req.body.originalPrice ? Number(req.body.originalPrice) : undefined,
            category,
            stock: Number(stock) || 0,
            images: images || [],
            colors: colors || [],
            sizes: sizes || [],
            tags: tags || [],
            salesType: salesType || 'retail',
            wholesalePrice: wholesalePrice ? Number(wholesalePrice) : undefined,
            wholesaleMinQty: wholesaleMinQty ? Number(wholesaleMinQty) : undefined,
            volumeLitres: req.body.volumeLitres ? Number(req.body.volumeLitres) : 0,
            weightKg: req.body.weightKg ? Number(req.body.weightKg) : 0,
            vendor: req.user._id,
            isApproved: true,
            isActive: true,
        });

        res.status(201).json(product);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const updateAdminProduct = async (req, res) => {
    try {
        const product = await Product.findById(req.params.id);
        if (!product) return res.status(404).json({ message: 'Product not found' });

        const fields = ['name', 'description', 'price', 'originalPrice', 'category', 'stock', 'images', 'colors', 'sizes', 'tags', 'salesType', 'wholesalePrice', 'wholesaleMinQty', 'isActive', 'isFeatured', 'volumeLitres', 'weightKg'];
        fields.forEach(f => { if (req.body[f] !== undefined) product[f] = req.body[f]; });

        const updated = await Product.save(product);
        res.json(updated);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── SITE SETTINGS ────────────────────────────────────────────────────────────

const getSettings = async (req, res) => {
    try {
        const settings = await Setting.find({});
        res.json(settings);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const updateSettings = async (req, res) => {
    try {
        const updates = req.body;
        if (Array.isArray(updates)) {
            for (const update of updates) {
                await Setting.findOneAndUpdate({ key: update.key }, { value: update.value }, { upsert: true });
            }
        } else {
            for (const [key, value] of Object.entries(updates)) {
                await Setting.findOneAndUpdate({ key }, { value }, { upsert: true });
            }
        }
        res.json({ message: 'Updated' });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const updateUser = async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: 'User not found' });

        user.name = req.body.name || user.name;
        user.email = req.body.email || user.email;
        if (req.body.phone) user.phone = req.body.phone;
        if (req.body.role && req.user.role === 'admin') {
            if (!['user', 'vendor', 'admin'].includes(req.body.role)) return res.status(400).json({ message: 'Invalid role' });
            user.role = req.body.role;
        }
        if (req.body.vendorStatus) {
            if (!['pending', 'approved', 'rejected', 'suspended'].includes(req.body.vendorStatus)) return res.status(400).json({ message: 'Invalid vendor status' });
            user.vendorStatus = req.body.vendorStatus;
        }
        if (req.body.storeName) user.storeName = req.body.storeName;

        const updated = await User.save(user);
        res.json({
            _id: updated._id, name: updated.name, email: updated.email,
            role: updated.role, phone: updated.phone,
            vendorStatus: updated.vendorStatus, storeName: updated.storeName
        });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const broadcastMessage = async (req, res) => {
    try {
        const { targetGroup, messageType, subject, message } = req.body;
        if (!message) return res.status(400).json({ message: 'Message content is required' });

        let filter = {};
        if (targetGroup === 'vendors') filter.role = 'vendor';
        else if (targetGroup === 'buyers') filter.role = 'user';

        const users = await User.find(filter);
        let successCount = 0, failCount = 0;

        for (const user of users) {
            try {
                await Message.create({
                    sender: req.user._id,
                    recipient: user._id,
                    subject: subject || 'Admin Broadcast',
                    content: message
                });

                if (messageType === 'sms' && user.phone) {
                    let smsPhone = user.phone.toString().trim();
                    if (smsPhone.startsWith('0')) smsPhone = '+254' + smsPhone.substring(1);
                    else if (smsPhone.startsWith('254')) smsPhone = '+' + smsPhone;
                    else if (!smsPhone.startsWith('+')) smsPhone = '+' + smsPhone;
                    await sendSMS(smsPhone, message);
                }
                successCount++;
            } catch (err) {
                failCount++;
                console.error('Broadcast err:', err.message);
            }
        }

        res.json({ message: 'Broadcast complete', successCount, failCount, total: users.length });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const getMessages = async (req, res) => {
    try {
        const messages = await Message.find({ limit: 100 });
        res.json(messages);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const getSecurityLogs = async (req, res) => {
    try {
        const logs = await require('../models/ActionLog').find({});
        res.json(logs);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const getReviews = async (req, res) => {
    try {
        const Review = require('../models/Review');
        const reviews = await Review.find({});

        const formatted = reviews.map(r => ({
            id: r._id,
            product: r.product?.name || 'Unknown Product',
            vendor: r.product?.vendor?.storeName || 'Unknown Vendor',
            reviewer: r.user?.name || 'Anon User',
            rating: r.rating,
            text: r.comment,
            date: new Date(r.createdAt).toISOString().split('T')[0],
            status: r.status,
            flags: r.flags || 0
        }));

        res.json(formatted);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const updateReviewStatus = async (req, res) => {
    try {
        const Review = require('../models/Review');
        const review = await Review.findById(req.params.id);
        if (!review) return res.status(404).json({ message: 'Review not found' });
        if (req.body.status) review.status = req.body.status;
        await Review.save(review);
        res.json({ message: 'Review status updated' });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const deleteReview = async (req, res) => {
    try {
        const Review = require('../models/Review');
        await Review.findByIdAndDelete(req.params.id);
        res.json({ message: 'Review deleted' });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// ─── SHIPPING ZONES ────────────────────────────────────────────────────────
// Platform zones have vendorId null; vendor zones carry their owner
// (vendorId + vendorName/vendorStoreName) so admin can see whose is whose.
// Admin may create a platform zone (no vendorId) or assign one to a
// vendor ({vendorId}); updates may reassign or clear it back to platform.
const ShippingZone = require('../models/ShippingZone');
const { parseShippingZoneInput, parseZoneOwner, publicZone } = require('../utils/shippingZones');

const getShippingZones = async (req, res) => {
    try {
        const filter = {};
        if (req.query.vendorId !== undefined) {
            filter.vendorId = req.query.vendorId === 'platform' || req.query.vendorId === ''
                ? null : req.query.vendorId;
        }
        if (String(req.query.scope || '').toLowerCase() === 'platform') filter.vendorId = null;
        if (String(req.query.scope || '').toLowerCase() === 'vendor') {
            // Vendor-owned only: fetch all, drop platform zones.
            const zones = await ShippingZone.find({});
            return res.json(zones.filter((z) => z.vendorId).map(publicZone));
        }
        if (req.query.active !== undefined) {
            const zones = await ShippingZone.find(filter);
            const wantActive = String(req.query.active).toLowerCase() === 'true';
            return res.json(zones.filter((z) => z.isActive === wantActive).map(publicZone));
        }
        const zones = await ShippingZone.find(filter);
        res.json(zones.map(publicZone));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const createShippingZone = async (req, res) => {
    try {
        const parsed = parseShippingZoneInput(req.body);
        if (!parsed.ok) return res.status(400).json({ message: parsed.message });
        const owner = parseZoneOwner(req.body);
        if (!owner.ok) return res.status(400).json({ message: owner.message });
        const zone = await ShippingZone.create({
            ...parsed.value,
            vendorId: owner.present ? owner.vendorId : null,
        });
        res.status(201).json(publicZone(zone));
    } catch (e) {
        if (['22P02', '23503', '23505'].includes(e.code)) {
            return res.status(400).json({ message: 'vendorId must be an existing vendor, or null for a platform zone' });
        }
        res.status(500).json({ message: e.message });
    }
};

const updateShippingZone = async (req, res) => {
    try {
        const parsed = parseShippingZoneInput(req.body, { partial: true });
        if (!parsed.ok) return res.status(400).json({ message: parsed.message });
        const owner = parseZoneOwner(req.body);
        if (!owner.ok) return res.status(400).json({ message: owner.message });
        const data = { ...parsed.value };
        if (owner.present) data.vendorId = owner.vendorId;
        const zone = await ShippingZone.findByIdAndUpdate(req.params.id, data, { new: true });
        if (!zone) return res.status(404).json({ message: 'Zone not found' });
        res.json(publicZone(zone));
    } catch (e) {
        if (['22P02', '23503', '23505'].includes(e.code)) {
            return res.status(400).json({ message: 'vendorId must be an existing vendor, or null for a platform zone' });
        }
        res.status(500).json({ message: e.message });
    }
};

const deleteShippingZone = async (req, res) => {
    try {
        const deleted = await ShippingZone.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ message: 'Zone not found' });
        res.json({ message: 'Zone deleted', id: req.params.id });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

module.exports = {
    getUsers, deleteUser, deleteUsersBulk, updateVendorStatus, createAdminUser, updateUser, broadcastMessage, getMessages,
    getAllProducts, approveProduct, deleteAnyProduct, toggleFeaturedProduct,
    createAdminProduct, updateAdminProduct,
    getAllOrders, getPayments, cancelOrder, updateOrderStatus,
    getStats, getReport,
    getSettings, updateSettings,
    getSecurityLogs,
    getReviews, updateReviewStatus, deleteReview,
    getShippingZones, createShippingZone, updateShippingZone, deleteShippingZone
};
