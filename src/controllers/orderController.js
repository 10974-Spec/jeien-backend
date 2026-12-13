const Order = require('../models/Order');
const Product = require('../models/Product');
const Payout = require('../models/Payout');
const Setting = require('../models/Setting');
const { reconcileOrder, reconcileOrders } = require('../utils/paymentReconciliation');

// @desc    Create new order
// @route   POST /api/orders
// @access  Private
// Prices/totals are computed from the DB, never trusted from the client:
// a tampered itemsPrice/totalPrice/price in the request is ignored.
const addOrderItems = async (req, res) => {
    try {
        const { orderItems, shippingAddress, paymentMethod, couponCode } = req.body;
        const shippingPrice = req.body.shippingPrice === undefined ? 0 : Number(req.body.shippingPrice);
        const taxPrice = req.body.taxPrice === undefined ? 0 : Number(req.body.taxPrice);

        if (!Array.isArray(orderItems) || orderItems.length === 0) {
            return res.status(400).json({ message: 'No order items' });
        }
        if (!Number.isFinite(shippingPrice) || shippingPrice < 0 || !Number.isFinite(taxPrice) || taxPrice < 0) {
            return res.status(400).json({ message: 'Invalid shipping/tax amount' });
        }
        if (shippingAddress !== undefined && (typeof shippingAddress !== 'object' || shippingAddress === null || Array.isArray(shippingAddress))) {
            return res.status(400).json({ message: 'Invalid shipping address' });
        }

        // Aggregate duplicate lines so stock cannot be bypassed by splitting.
        const qtyByProduct = new Map();
        for (const item of orderItems) {
            const quantity = Number(item?.quantity);
            if (!item?.product || !Number.isInteger(quantity) || quantity <= 0) {
                return res.status(400).json({ message: 'Each item needs a product and a whole-number quantity above zero' });
            }
            qtyByProduct.set(String(item.product), (qtyByProduct.get(String(item.product)) || 0) + quantity);
        }

        const enrichedItems = [];
        let itemsPrice = 0;
        for (const [productId, quantity] of qtyByProduct) {
            const product = await Product.findById(productId);
            if (!product) return res.status(400).json({ message: `Product ${productId} not found` });
            if (!(product.isApproved && product.isActive)) {
                return res.status(400).json({ message: `${product.name} is not available for purchase` });
            }
            const vendorId = product.vendor?._id || product.vendor;
            if (!vendorId) return res.status(400).json({ message: `Product ${productId} has no vendor assigned` });
            if (Number(product.stock) < quantity) {
                return res.status(400).json({ message: `Only ${product.stock} of ${product.name} left in stock` });
            }
            // Wholesale tier is also server-derived.
            const useWholesale = ['wholesale', 'both'].includes(product.salesType)
                && Number(product.wholesalePrice) > 0
                && quantity >= (Number(product.wholesaleMinQty) || 5);
            const price = useWholesale ? Number(product.wholesalePrice) : Number(product.price);
            itemsPrice += price * quantity;
            enrichedItems.push({
                product: product._id,
                name: product.name,
                quantity,
                price,
                image: Array.isArray(product.images) ? (product.images[0] || '') : '',
                vendor: vendorId,
                status: 'pending',
            });
        }

        // Coupons are validated server-side; an unknown/expired code is an
        // error rather than a silent full-price (or free) order.
        let discount = 0;
        if (couponCode) {
            const setting = await Setting.findOne({ key: `coupon_${String(couponCode).trim().toUpperCase()}` });
            const coupon = setting ? (typeof setting.value === 'string' ? JSON.parse(setting.value) : setting.value) : null;
            if (!coupon || coupon.isActive === false) return res.status(400).json({ message: 'Invalid coupon code' });
            if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) return res.status(400).json({ message: 'Coupon has expired' });
            if (coupon.minOrder && itemsPrice < Number(coupon.minOrder)) return res.status(400).json({ message: 'Order is below the coupon minimum' });
            discount = coupon.discountType === 'percentage'
                ? itemsPrice * (Number(coupon.discountValue) || 0) / 100
                : (Number(coupon.discountValue) || 0);
            discount = Math.min(Math.max(discount, 0), itemsPrice);
        }

        // A configured flat-rate shipping fee is a floor the client cannot
        // undercut by sending shippingPrice: 0.
        const flatRateSetting = await Setting.findOne({ key: 'flat_rate_shipping_fee' }).catch(() => null);
        const flatRate = flatRateSetting ? Number(flatRateSetting.value) : 0;
        const effectiveShipping = Number.isFinite(flatRate) && flatRate > shippingPrice ? flatRate : shippingPrice;

        const round2 = (n) => Math.round(n * 100) / 100;
        const totalPrice = round2(Math.max(0, itemsPrice - discount) + effectiveShipping + taxPrice);

        const createdOrder = await Order.create({
            orderItems: enrichedItems,
            user: req.user._id,
            shippingAddress: shippingAddress || {},
            paymentMethod: typeof paymentMethod === 'string' && paymentMethod.trim() ? paymentMethod.trim().slice(0, 50) : 'M-Pesa',
            itemsPrice: round2(itemsPrice),
            taxPrice,
            shippingPrice: effectiveShipping,
            discount: round2(discount),
            totalPrice,
        });

        res.status(201).json(createdOrder);
    } catch (e) {
        res.status(400).json({ message: e.message });
    }
};

// @desc    Get order by ID
// @route   GET /api/orders/:id
// @access  Private
const getOrderById = async (req, res) => {
    const order = await Order.findById(req.params.id);

    if (order) {
        const userId = order.user?._id?.toString() || order.user?.toString();
        if (userId !== req.user._id.toString() && req.user.role !== 'admin') {
            if (req.user.role === 'vendor') {
                const hasItems = order.orderItems.some(item => {
                    const vid = item.vendor?._id?.toString() || item.vendor?.toString();
                    return vid === req.user._id.toString();
                });
                if (!hasItems) return res.status(401).json({ message: 'Not authorized' });
            } else {
                return res.status(401).json({ message: 'Not authorized' });
            }
        }
        // Heal a paid-but-PENDING order if the M-Pesa callback never landed.
        await reconcileOrder(order);
        res.json(order);
    } else {
        res.status(404).json({ message: 'Order not found' });
    }
};

// @desc    Update order to paid (manual, admin only — route also enforces)
// @route   PUT /api/orders/:id/pay
// @access  Private/Admin
const updateOrderToPaid = async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ message: 'Only an admin can mark an order paid manually' });
    const order = await Order.findById(req.params.id);

    if (order) {
        if (!order.isPaid) {
            order.isPaid = true;
            order.paidAt = new Date().toISOString();
            order.paymentResult = {
                id: req.body.id,
                status: req.body.status || 'completed',
                update_time: req.body.update_time || new Date().toISOString(),
                email_address: req.body.email_address,
            };
            if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
        }
        const updatedOrder = await Order.save(order);
        res.json({ ...updatedOrder, paymentStatus: 'PAID', invoiceStatus: 'PAID' });
    } else {
        res.status(404).json({ message: 'Order not found' });
    }
};

// @desc    Update order to delivered
// @route   PUT /api/orders/:id/deliver
// @access  Private/Admin/Vendor
const updateOrderToDelivered = async (req, res) => {
    const order = await Order.findById(req.params.id);

    if (order) {
        if (!order.isPaid) return res.status(400).json({ message: 'Order has not been paid' });
        if (['completed', 'cancelled', 'Cancelled'].includes(order.status)) {
            return res.status(400).json({ message: `Order is already ${order.status}` });
        }
        order.status = 'delivered';
        const updatedOrder = await Order.save(order);
        res.json(updatedOrder);
    } else {
        res.status(404).json({ message: 'Order not found' });
    }
};

// @desc    Update order to completed (User confirms receipt)
// @route   PUT /api/orders/:id/complete
// @access  Private
const updateOrderToCompleted = async (req, res) => {
    const order = await Order.findById(req.params.id);

    if (order) {
        const userId = order.user?._id?.toString() || order.user?.toString();
        if (userId !== req.user._id.toString() && req.user.role !== 'admin') {
            return res.status(401).json({ message: 'Not authorized' });
        }

        if (!order.isPaid) return res.status(400).json({ message: 'Order has not been paid' });
        if (order.status === 'completed') return res.json(order); // idempotent: no duplicate payouts
        if (['cancelled', 'Cancelled', 'refunded'].includes(order.status)) {
            return res.status(400).json({ message: `Order is ${order.status}` });
        }
        order.status = 'completed';

        // Calculate Commission and Create Payouts per vendor
        const vendorMap = {};
        order.orderItems.forEach(item => {
            const vendorId = item.vendor?._id?.toString() || item.vendor?.toString();
            const itemTotal = item.price * item.quantity;
            vendorMap[vendorId] = (vendorMap[vendorId] || 0) + itemTotal;
        });

        for (const vendorId of Object.keys(vendorMap).filter((id) => id && id !== 'undefined' && id !== 'null')) {
            const totalAmount = vendorMap[vendorId];
            const commissionRateSetting = await Setting.findOne({ key: 'default_commission_rate' });
            const rawRate = commissionRateSetting ? Number(commissionRateSetting.value) : 7;
            const commissionRate = (Number.isFinite(rawRate) && rawRate >= 0 && rawRate <= 100 ? rawRate : 7) / 100;
            const commission = totalAmount * commissionRate;
            const payoutAmount = totalAmount - commission;

            await Payout.create({
                vendor: vendorId,
                orderItem: order._id,
                amount: payoutAmount,
                commission: commission,
                status: 'pending'
            });
        }

        const updatedOrder = await Order.save(order);
        res.json(updatedOrder);
    } else {
        res.status(404).json({ message: 'Order not found' });
    }
};

// @desc    Get logged in user orders
// @route   GET /api/orders/myorders
// @access  Private
const getMyOrders = async (req, res) => {
    const orders = await Order.find({ user: req.user._id });
    await reconcileOrders(orders);
    res.json(orders);
};

// @desc    Get all orders (admin)
// @route   GET /api/orders
// @access  Private/Admin
const getOrders = async (req, res) => {
    const orders = await Order.find({});
    await reconcileOrders(orders);
    res.json(orders);
};

// @desc    Get orders containing vendor's products
// @route   GET /api/orders/vendor
// @access  Private/Vendor
const getVendorOrders = async (req, res) => {
    try {
        const orders = await Order.find({ 'orderItems.vendor': req.user._id });
        await reconcileOrders(orders);

        // Filter each order's items to only this vendor's items
        const filtered = orders.map(order => {
            const orderObj = { ...order };
            orderObj.orderItems = (order.orderItems || []).filter(item => {
                const vid = item.vendor?._id?.toString() || item.vendor?.toString();
                return vid === req.user._id.toString();
            });
            return orderObj;
        });

        res.json(filtered);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// @desc    Update individual order item status (vendor)
// @route   PUT /api/orders/:id/items/:itemId/status
// @access  Private/Vendor
const updateOrderItemStatus = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ message: 'Order not found' });

        const item = (order.orderItems || []).find(i => i._id.toString() === req.params.itemId);
        if (!item) return res.status(404).json({ message: 'Item not found' });

        const vid = item.vendor?._id?.toString() || item.vendor?.toString();
        if (vid !== req.user._id.toString() && req.user.role !== 'admin') {
            return res.status(401).json({ message: 'Not authorized' });
        }

        const allowed = ['pending', 'processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded'];
        if (!allowed.includes(req.body.status)) return res.status(400).json({ message: 'Invalid item status' });
        await Order.updateItemStatus(req.params.id, req.params.itemId, req.body.status);
        const updated = await Order.findById(req.params.id);
        res.json(updated);
    } catch (e) { res.status(500).json({ message: e.message }); }
};

module.exports = {
    addOrderItems,
    getOrderById,
    updateOrderToPaid,
    updateOrderToDelivered,
    updateOrderToCompleted,
    getMyOrders,
    getOrders,
    getVendorOrders,
    updateOrderItemStatus,
};
