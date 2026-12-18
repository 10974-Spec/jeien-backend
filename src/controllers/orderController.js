const Order = require('../models/Order');
const Product = require('../models/Product');
const Payout = require('../models/Payout');
const Setting = require('../models/Setting');
const ShippingZone = require('../models/ShippingZone');
const { reconcileOrder, reconcileOrders } = require('../utils/paymentReconciliation');
const sendSMS = require('../utils/sms');
const generateInvoice = require('../utils/pdf');
const { generateOrderForm, orderMoney } = generateInvoice;
const { computeDeliveryQuote, parseDeliveryInput, MAX_DELIVERY_FEE, isCashOnDelivery, isImportOrder, parseImportSelection, codDepositAmount, depositCovered, paymentPlanFor, paymentStatusFor } = require('../utils/delivery');
const { normalizePhone } = require('../utils/vendorOtp');
const {
    parseGuestCheckout, normalizeShippingAddress, optionalEmail,
    generateGuestToken, hashGuestToken, guestAccessOk, guestCredentials,
    publicOrder, buyerPhone, buyerName, buyerEmail,
    buildManualContact, sellerContactsFromOrder,
} = require('../utils/guestCheckout');
const { parseBuyerAgreement } = require('../utils/agreements');
const {
    parseShippingZoneSelections, resolveShippingZones, zoneSnapshot,
} = require('../utils/shippingZones');

// No SMS/email is available yet: every buyer-facing order response carries
// seller contact + manual instructions instead. Settings lookup is
// fail-soft — a settings/DB hiccup must never fail checkout.
const MANUAL_SETTING_KEYS = ['support_phone', 'seller_phone', 'seller_whatsapp',
    'contact_email', 'site_name', 'manual_payment_instructions'];
const withManualContact = async (view, order, extraSellers = []) => {
    const settings = {};
    await Promise.all(MANUAL_SETTING_KEYS.map(async (key) => {
        try {
            const row = await Setting.findOne({ key });
            if (row && row.value !== undefined && row.value !== null && row.value !== '') settings[key] = row.value;
        } catch (_) { /* fail-soft */ }
    }));
    const manual = buildManualContact(order, {
        settings,
        sellers: sellerContactsFromOrder(order, extraSellers),
    });
    return {
        ...view,
        sellerContact: manual.sellers,
        supportContact: manual.support,
        manualInstructions: manual.manualInstructions,
        nextSteps: manual.instructions,
        notifications: manual.notifications,
    };
};

// SMS/email are optional future config (none available now): attempts are
// fail-soft/skipped when unconfigured and must never fail an order.
const notifyBuyerSms = async (phone, message) => {
    if (!phone) return;
    try { await sendSMS(phone, message); } catch (e) { console.error('Buyer SMS failed:', e.message); }
};
const orderRef = (order) => String(order?._id || '').slice(-8).toUpperCase();

// Who may see/act on an order: its account owner, an admin, a vendor with
// items in it, or the guest buyer proving phone + order id / guest token.
const canAccessOrder = (req, order, { vendorItems = false } = {}) => {
    if (!order) return false;
    if (req.user) {
        const userId = order.user?._id?.toString() || (typeof order.user === 'string' ? order.user : null);
        if (userId && userId === req.user._id.toString()) return true;
        if (req.user.role === 'admin') return true;
        if (vendorItems && req.user.role === 'vendor') {
            return (order.orderItems || []).some((item) => {
                const vid = item.vendor?._id?.toString() || item.vendor?.toString();
                return vid === req.user._id.toString();
            });
        }
    }
    return guestAccessOk(order, guestCredentials(req));
};

// @desc    Create new order (account or guest)
// @route   POST /api/orders  (alias POST /api/orders/guest)
// @access  Public — guests need only phone + shipping address; email is
//          optional and never blocks checkout. Logged-in buyers keep the
//          previous behaviour (no new required fields).
// Prices/totals are computed from the DB, never trusted from the client:
// a tampered itemsPrice/totalPrice/price in the request is ignored.
const addOrderItems = async (req, res) => {
    try {
        const { orderItems, shippingAddress, couponCode } = req.body;
        const importSel = parseImportSelection(req.body);
        if (importSel.ok === false) return res.status(400).json({ message: importSel.message });
        const paymentMethod = importSel.isImport ? importSel.paymentMethod : req.body.paymentMethod;
        // Buyer agreement: after cart, before payment — no order/payment without it.
        const buyerAgreement = parseBuyerAgreement(req.body);
        const shippingPrice = req.body.shippingPrice === undefined ? 0 : Number(req.body.shippingPrice);
        const taxPrice = req.body.taxPrice === undefined ? 0 : Number(req.body.taxPrice);

        if (!Array.isArray(orderItems) || orderItems.length === 0) {
            return res.status(400).json({ message: 'No order items' });
        }
        if (!Number.isFinite(shippingPrice) || shippingPrice < 0 || !Number.isFinite(taxPrice) || taxPrice < 0) {
            return res.status(400).json({ message: 'Invalid shipping/tax amount' });
        }
        const deliveryInput = parseDeliveryInput(req.body);
        if (!deliveryInput.ok) {
            return res.status(400).json({ message: deliveryInput.message });
        }
        if (shippingAddress !== undefined && shippingAddress !== null
            && typeof shippingAddress !== 'string'
            && (typeof shippingAddress !== 'object' || Array.isArray(shippingAddress))) {
            return res.status(400).json({ message: 'Invalid shipping address' });
        }

        // Guest = no account. Phone + shipping address are required, email
        // optional/absent (parseGuestCheckout never fails on email).
        const isGuest = !req.user;
        let guest = null;
        let guestToken = null;
        if (isGuest) {
            try { guest = parseGuestCheckout(req.body); }
            catch (e) { return res.status(e.status || 400).json({ message: e.message }); }
            guestToken = generateGuestToken();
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
        const sellerContacts = [];
        const vendorDelivery = new Map(); // distinct vendorId -> manual rates + product volume
        let itemsPrice = 0;
        for (const [productId, quantity] of qtyByProduct) {
            const product = await Product.findById(productId, true); // populate vendor (fee/contact)
            if (!product) return res.status(400).json({ message: `Product ${productId} not found` });
            if (!(product.isApproved && product.isActive)) {
                return res.status(400).json({ message: `${product.name} is not available for purchase` });
            }
            const vendorId = product.vendor?._id || product.vendor;
            if (!vendorId) return res.status(400).json({ message: `Product ${productId} has no vendor assigned` });
            // Import items are not local stock: quantity is sourced after
            // confirmation/full payment, so local stock never blocks Import.
            if (!importSel.isImport && Number(product.stock) < quantity) {
                return res.status(400).json({ message: `Only ${product.stock} of ${product.name} left in stock` });
            }
            // Wholesale tier is also server-derived.
            const useWholesale = ['wholesale', 'both'].includes(product.salesType)
                && Number(product.wholesalePrice) > 0
                && quantity >= (Number(product.wholesaleMinQty) || 5);
            const price = useWholesale ? Number(product.wholesalePrice) : Number(product.price);
            itemsPrice += price * quantity;
            sellerContacts.push({
                vendorId, storeName: product.vendorStoreName || product.vendor?.storeName,
                name: product.vendorName || product.vendor?.name,
                phone: product.vendorPhone || product.vendor?.phone,
            });
            if (!vendorDelivery.has(String(vendorId))) {
                vendorDelivery.set(String(vendorId), {
                    vendorId,
                    storeName: product.vendorStoreName || product.vendor?.storeName || null,
                    baseFee: product.vendorDeliveryFee ?? product.vendor?.deliveryFee ?? null,
                    feePerKm: product.vendorDeliveryFeePerKm ?? product.vendor?.deliveryFeePerKm ?? null,
                    feePerLitre: product.vendorDeliveryFeePerLitre ?? product.vendor?.deliveryFeePerLitre ?? null,
                    feePerKg: product.vendorDeliveryFeePerKg ?? product.vendor?.deliveryFeePerKg ?? null,
                    volumeLitres: 0,
                    weightKg: 0,
                    quantity: 0,
                });
            }
            const vendorEntry = vendorDelivery.get(String(vendorId));
            vendorEntry.volumeLitres += Math.max(0, Number(product.volumeLitres) || 0) * quantity;
            // Weight: product weightKg when set, else volume litres approx kg.
            vendorEntry.weightKg += (Math.max(0, Number(product.weightKg) || 0)
                || Math.max(0, Number(product.volumeLitres) || 0)) * quantity;
            vendorEntry.quantity += quantity;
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

        // Delivery fee is server-computed, never client-sent (the
        // shippingPrice field is accepted for compatibility and ignored).
        // Manual delivery space: each vendor manually fills base fee +
        // fee per km + fee per litre; the buyer manually fills the
        // delivery distance (and total product volume when products carry
        // none). Admin fallback rates apply per vendor who set none.
        // Delivery is always charged.
        // Shipping zones (Dukani-like): when active platform/vendor zones
        // exist for a vendor in the cart, the buyer must select one per
        // vendor ({shippingZoneSelections:[{vendorId,zoneId}]}, or a
        // single shippingZoneId — a platform zone then applies to every
        // vendor). The zone fee replaces that vendor's base fee; per-km
        // (beyond Nairobi CBD) and per-litre/per-kg still apply. A
        // vendor with no applicable zone keeps the legacy manual flow.
        const zoneInput = parseShippingZoneSelections(req.body);
        if (!zoneInput.ok) {
            return res.status(400).json({ message: zoneInput.message, code: 'SHIPPING_ZONE_INVALID' });
        }
        const cartVendors = [...vendorDelivery.values()];
        const applicableZones = await ShippingZone.findForVendors(
            cartVendors.map((v) => v.vendorId));
        // Also load any selected zone rows so an inactive or
        // wrong-vendor selection gets a precise 400, not a silent pass.
        const selectedIds = [...new Set([
            ...zoneInput.selections.values(),
            ...(zoneInput.singleZoneId ? [zoneInput.singleZoneId] : []),
        ])];
        const knownIds = new Set(applicableZones.map((z) => String(z.id || z._id)));
        const extraZones = selectedIds.some((id) => !knownIds.has(id))
            ? await ShippingZone.findByIds(selectedIds) : [];
        const zoneResolution = resolveShippingZones({
            vendors: cartVendors,
            zones: [...applicableZones, ...extraZones],
            selections: zoneInput.selections,
            singleZoneId: zoneInput.singleZoneId,
        });
        if (!zoneResolution.ok) {
            return res.status(400).json({
                message: zoneResolution.message,
                code: zoneResolution.code || 'SHIPPING_ZONE_INVALID',
                ...(zoneResolution.vendorId ? { vendorId: zoneResolution.vendorId } : {}),
                ...(zoneResolution.shippingZones
                    ? { shippingZones: zoneResolution.shippingZones } : {}),
            });
        }
        for (const entry of cartVendors) {
            entry.shippingZone = zoneResolution.byVendor.get(String(entry.vendorId)) || null;
        }
        const orderZoneSnapshot = zoneSnapshot(
            cartVendors.map((v) => v.shippingZone).filter(Boolean));

        const [flatRateSetting, perKmSetting, perLitreSetting, perKgSetting] = await Promise.all([
            Setting.findOne({ key: 'flat_rate_shipping_fee' }).catch(() => null),
            Setting.findOne({ key: 'delivery_fee_per_km' }).catch(() => null),
            Setting.findOne({ key: 'delivery_fee_per_litre' }).catch(() => null),
            Setting.findOne({ key: 'delivery_fee_per_kg' }).catch(() => null),
        ]);
        const deliveryQuote = computeDeliveryQuote({
            vendors: cartVendors,
            // Kilometres beyond Nairobi CBD; the KSh 200 CBD base/minimum
            // (first 5 kg) is applied order-level inside the quote.
            distanceBeyondCbdKm: deliveryInput.distanceBeyondCbdKm,
            manualVolumeLitres: deliveryInput.manualVolumeLitres,
            manualWeightKg: deliveryInput.manualWeightKg,
            adjustmentKsh: deliveryInput.adjustmentKsh,
            adjustmentNote: deliveryInput.adjustmentNote,
            fallback: {
                baseFee: flatRateSetting ? Number(flatRateSetting.value) : 0,
                feePerKm: perKmSetting ? Number(perKmSetting.value) : 0,
                feePerLitre: perLitreSetting ? Number(perLitreSetting.value) : 0,
                feePerKg: perKgSetting && Number(perKgSetting.value) > 0 ? Number(perKgSetting.value) : null,
            },
        });
        if (deliveryQuote.total > MAX_DELIVERY_FEE) {
            return res.status(400).json({ message: 'Delivery fee for this distance/volume is too high — contact the seller to confirm delivery' });
        }
        const effectiveShipping = deliveryQuote.total;

        const round2 = (n) => Math.round(n * 100) / 100;
        const totalPrice = round2(Math.max(0, itemsPrice - discount) + effectiveShipping + taxPrice);

        // Account buyers: keep any phone/address they sent, require neither.
        const accountPhone = !isGuest
            ? normalizePhone(req.body.phone || req.body.phoneNumber || shippingAddress?.phone || req.user.phone || '')
            : null;
        const effectiveAddress = isGuest
            ? guest.shippingAddress
            : (normalizeShippingAddress(shippingAddress)
                || (shippingAddress && typeof shippingAddress === 'object' ? shippingAddress : {}));
        if (!isGuest && accountPhone && !effectiveAddress.phone) effectiveAddress.phone = accountPhone;

        const createdOrder = await Order.create({
            orderItems: enrichedItems,
            user: isGuest ? null : req.user._id,
            isGuest,
            guestName: isGuest ? guest.name : null,
            guestPhone: isGuest ? guest.phone : null,
            guestEmail: isGuest ? guest.email : optionalEmail(req.body.email),
            guestTokenHash: isGuest ? hashGuestToken(guestToken) : null,
            shippingAddress: effectiveAddress,
            paymentMethod: typeof paymentMethod === 'string' && paymentMethod.trim() ? paymentMethod.trim().slice(0, 50) : 'M-Pesa',
            itemsPrice: round2(itemsPrice),
            taxPrice,
            shippingPrice: effectiveShipping,
            deliveryFee: effectiveShipping,
            discount: round2(discount),
            amountPaid: 0,
            deliveryFeePaid: false,
            // COD: 50% deposit now, remaining 50% on delivery.
            // Import/upfront: 100% on order, so no deposit amount.
            depositAmount: isCashOnDelivery(paymentMethod) ? codDepositAmount(totalPrice) : 0,
            fulfilmentType: importSel.isImport ? 'import' : 'local',
            importMode: importSel.importMode,
            importStatus: importSel.isImport ? (importSel.importMode==='confirm-first' ? 'quote_pending' : 'payment_pending') : null,
            status: importSel.isImport && importSel.importMode==='confirm-first' ? 'quote_pending' : 'pending',
            depositPaid: false,
            deliveryDistanceKm: deliveryQuote.distanceKm,
            deliveryDistanceBeyondCbdKm: deliveryQuote.distanceBeyondCbdKm,
            deliveryVolumeLitres: deliveryQuote.volumeLitres,
            deliveryWeightKg: deliveryQuote.weightKg,
            deliveryAdjustmentKsh: deliveryQuote.adjustmentKsh,
            deliveryAdjustmentNote: deliveryQuote.adjustmentNote,
            deliveryMinimumFee: deliveryQuote.minimumFee,
            deliveryMinimumAdjustment: deliveryQuote.minimumAdjustment,
            deliveryBreakdown: deliveryQuote.breakdown,
            shippingZoneId: orderZoneSnapshot.shippingZoneId,
            shippingZoneName: orderZoneSnapshot.shippingZoneName,
            shippingZoneAreas: orderZoneSnapshot.shippingZoneAreas,
            balanceDue: totalPrice,
            paymentStatus: importSel.isImport ? (importSel.importMode==='confirm-first' ? 'IMPORT_QUOTE_PENDING' : 'IMPORT_PAYMENT_PENDING') : 'PENDING',
            totalPrice,
            buyerAgreementVersion: buyerAgreement.version,
            buyerAgreementAcceptedAt: buyerAgreement.acceptedAt,
        });

        const buyerSmsPhone = isGuest ? guest.phone : accountPhone;
        const plan = paymentPlanFor(createdOrder);
        await notifyBuyerSms(buyerSmsPhone,
            `Jeien: order ${orderRef(createdOrder)} received, total KSh ${totalPrice}. `
            + (plan.isImport && plan.importMode==='confirm-first'
                ? `IMPORT: we confirm availability, final price and arrival estimate first. No payment yet. After you approve the quote, Pay the full amount on order. The full amount includes supplier handling, shipping, customs and warehouse charges. `
                : plan.isImport
                ? `IMPORT: pay the full amount of KSh ${plan.amountDueNow} on order via M-Pesa to start sourcing. The full amount includes supplier handling, shipping, customs and warehouse charges. Import takes longer than local delivery. `
                : plan.isCod
                ? `Pay the 50% deposit of KSh ${plan.depositAmount} now via M-Pesa; pay the remaining 50% (KSh ${plan.balanceDueOnDelivery}) on delivery. `
                : `Pay the full amount of KSh ${totalPrice} upfront via M-Pesa. `)
            + `Track it with your phone number + order ID ${createdOrder._id}.`);

        const body = await withManualContact(publicOrder(createdOrder), createdOrder, sellerContacts);
        if (isGuest) {
            // Token shown once; tracking also works with phone + order id.
            body.guestToken = guestToken;
            body.tracking = {
                orderId: createdOrder._id, phone: guest.phone, guestToken,
                lookup: 'POST /api/orders/track {orderId, phone} or {orderId, guestToken}',
            };
        }
        res.status(201).json(body);
    } catch (e) {
        res.status(400).json({ message: e.message });
    }
};

// @desc    Get order by ID
// @route   GET /api/orders/:id
// @access  Private
const getOrderById = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id).catch(() => null);
        if (!order) return res.status(404).json({ message: 'Order not found' });
        if (!canAccessOrder(req, order, { vendorItems: true })) {
            return res.status(401).json({ message: 'Not authorized. Guests: add ?phone=<your phone> or ?guestToken=<token>.' });
        }
        // Heal a paid-but-PENDING order if the M-Pesa callback never landed.
        await reconcileOrder(order);
        res.json(await withManualContact(publicOrder(order), order));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// @desc    Track an order as a guest: phone + order id, or guest token
// @route   POST /api/orders/track {orderId, phone|guestToken}
//          GET  /api/orders/track/:id?phone=...|guestToken=...
// @access  Public (phone/token proof; wrong proof reads as not found)
const trackGuestOrder = async (req, res) => {
    try {
        const orderId = req.params.id || req.body?.orderId || req.body?.id || req.query?.orderId;
        const creds = guestCredentials(req);
        if (!orderId) return res.status(400).json({ message: 'Order ID is required' });
        if (!creds.phone && !creds.token && !req.user) {
            return res.status(400).json({ message: 'Provide your phone number or guest token to track this order' });
        }
        const order = await Order.findById(orderId).catch(() => null);
        if (!order || !canAccessOrder(req, order)) {
            return res.status(404).json({ message: 'Order not found. Check the order ID and phone number.' });
        }
        await reconcileOrder(order);
        res.json(await withManualContact(publicOrder(order), order));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// @desc    Invoice / order form for an order (PDF, or ?format=json)
// @route   GET /api/orders/:id/invoice?phone=...|guestToken=...
//          GET /api/orders/:id/order-form?phone=...|guestToken=...
// @access  Owner/admin/vendor, or guest buyer by phone/token. No email needed.
// The order form is a separate document from the invoice: it confirms
// what was ordered, where it goes, the delivery fee, what was
// 50% deposit paid upfront, and the remaining 50% due on delivery (COD).
const getOrderDocument = (kind) => async (req, res) => {
    try {
        const order = await Order.findById(req.params.id).catch(() => null);
        if (!order) return res.status(404).json({ message: 'Order not found' });
        if (!canAccessOrder(req, order, { vendorItems: true })) {
            return res.status(401).json({ message: 'Not authorized. Guests: add ?phone=<your phone> or ?guestToken=<token>.' });
        }
        await reconcileOrder(order);
        const view = await withManualContact(publicOrder(order), order);
        const money = orderMoney(view);
        if (String(req.query?.format || '').toLowerCase() === 'json') {
            const common = {
                orderId: view._id,
                isGuest: view.isGuest,
                buyer: { name: buyerName(order), phone: buyerPhone(order), email: buyerEmail(order) },
                shippingAddress: view.shippingAddress || {},
                deliveryAddress: view.shippingAddress || {},
                orderItems: view.orderItems || [],
                itemsPrice: money.itemsPrice,
                shippingPrice: money.shippingPrice,
                deliveryFee: money.deliveryFee,
                taxPrice: money.taxPrice,
                discount: money.discount,
                totalPrice: money.totalPrice,
                amountPaid: money.amountPaid,
                balanceDue: money.balanceDue,
                deliveryFeePaid: money.deliveryFeePaid,
                isCod: money.isCod,
                paymentPlan: money.paymentPlan,
                depositPercent: money.depositPercent,
                depositAmount: money.depositAmount,
                codDepositAmount: money.codDepositAmount,
                depositPaid: money.depositPaid,
                depositPaidAt: money.depositPaidAt,
                amountDueNow: money.amountDueNow,
                upfrontAmount: money.upfrontAmount,
                balanceDueOnDelivery: money.balanceDueOnDelivery,
                deliveryDistanceKm: view.deliveryDistanceKm || 0,
                deliveryDistanceBeyondCbdKm: view.deliveryDistanceBeyondCbdKm
                    ?? view.deliveryDistanceKm ?? 0,
                deliveryVolumeLitres: view.deliveryVolumeLitres || 0,
                deliveryWeightKg: view.deliveryWeightKg || 0,
                deliveryAdjustmentKsh: view.deliveryAdjustmentKsh || 0,
                deliveryAdjustmentNote: view.deliveryAdjustmentNote || null,
                deliveryMinimumFee: view.deliveryMinimumFee ?? 200,
                deliveryMinimumAdjustment: view.deliveryMinimumAdjustment || 0,
                deliveryBreakdown: view.deliveryBreakdown || [],
                shippingZoneId: view.shippingZoneId || null,
                shippingZoneName: view.shippingZoneName || null,
                shippingZoneAreas: view.shippingZoneAreas || null,
                shippingZoneRegions: view.shippingZoneRegions || view.shippingZoneAreas || null,
                shippingZone: view.shippingZone || null,
                shippingZoneSelections: view.shippingZoneSelections || [],
                paymentMethod: view.paymentMethod || 'M-Pesa',
                isPaid: Boolean(view.isPaid),
                paidAt: view.paidAt || null,
                status: view.status,
                paymentStatus: paymentStatusFor(view),
                createdAt: view.createdAt,
                sellerContact: view.sellerContact,
                supportContact: view.supportContact,
                manualInstructions: view.manualInstructions,
                nextSteps: view.nextSteps,
                notifications: view.notifications,
            };
            if (kind === 'order-form') {
                return res.json({
                    documentType: 'ORDER_FORM',
                    orderFormNumber: view._id,
                    amountPaidUpfront: money.amountPaid,
                    depositDueNow: money.amountDueNow,
                    ...common,
                });
            }
            return res.json({
                documentType: 'INVOICE',
                invoiceNumber: view._id,
                invoiceStatus: view.invoiceStatus || common.paymentStatus,
                ...common,
            });
        }
        return kind === 'order-form' ? generateOrderForm(view, res) : generateInvoice(view, res);
    } catch (e) { return res.status(500).json({ message: e.message }); }
};
const getOrderInvoice = getOrderDocument('invoice');
const getOrderForm = getOrderDocument('order-form');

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
            order.amountPaid = Number(order.totalPrice || 0);
            order.deliveryFeePaid = true;
            order.deliveryPaidAt = order.deliveryPaidAt || order.paidAt;
            order.depositPaid = true;
            order.depositPaidAt = order.depositPaidAt || order.paidAt;
            order.balanceDue = 0;
            order.paymentResult = {
                id: req.body.id,
                status: req.body.status || 'completed',
                update_time: req.body.update_time || new Date().toISOString(),
                email_address: req.body.email_address,
            };
            if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
        }
        const updatedOrder = await Order.save(order);
        res.json({ ...publicOrder(updatedOrder), paymentStatus: 'PAID', invoiceStatus: 'PAID' });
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
        const cod = isCashOnDelivery(order.paymentMethod);
        if (!order.isPaid) {
            // COD orders may be delivered once the 50% deposit was paid
            // (legacy orders: once their delivery fee was paid under the
            // old rule); the remaining balance is collected at the door.
            // Import and upfront orders require 100% payment on order.
            if (isImportOrder(order)) return res.status(400).json({ message: 'Import orders must be paid in full on order before delivery' });
            if (!cod) return res.status(400).json({ message: 'Order has not been paid' });
            if (!depositCovered(order) && !order.deliveryFeePaid) {
                const plan = paymentPlanFor(order);
                return res.status(400).json({
                    message: `50% deposit of KSh ${plan.amountDueNow} has not been paid for this order`,
                    ...plan,
                });
            }
        }
        if (['completed', 'cancelled', 'Cancelled'].includes(order.status)) {
            return res.status(400).json({ message: `Order is already ${order.status}` });
        }
        order.status = 'delivered';
        if (isImportOrder(order)) order.importStatus = 'delivered';
        if (cod && !order.isPaid) {
            // Cash balance collected on delivery: the order is now paid.
            order.isPaid = true;
            order.paidAt = new Date().toISOString();
            order.amountPaid = Number(order.totalPrice || 0);
            order.deliveryFeePaid = true;
            order.deliveryPaidAt = order.deliveryPaidAt || order.paidAt;
            order.depositPaid = true;
            order.depositPaidAt = order.depositPaidAt || order.paidAt;
            order.balanceDue = 0;
            order.paymentStatus = 'PAID';
            order.invoiceStatus = 'PAID';
        }
        const updatedOrder = await Order.save(order);
        await notifyBuyerSms(buyerPhone(order),
            `Jeien: order ${orderRef(order)} has been delivered. Thank you for shopping with us!`);
        res.json(publicOrder(updatedOrder));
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
        // Owner/admin, or the guest buyer by phone/token.
        if (!canAccessOrder(req, order)) {
            return res.status(401).json({ message: 'Not authorized' });
        }

        if (!order.isPaid) return res.status(400).json({ message: 'Order has not been paid' });
        if (order.status === 'completed') return res.json(publicOrder(order)); // idempotent: no duplicate payouts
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
        res.json(publicOrder(updatedOrder));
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
    res.json(orders.map(publicOrder));
};

// @desc    Get all orders (admin)
// @route   GET /api/orders
// @access  Private/Admin
const getOrders = async (req, res) => {
    const orders = await Order.find({});
    await reconcileOrders(orders);
    res.json(orders.map(publicOrder));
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

        res.json(filtered.map(publicOrder));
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
        if (['shipped', 'delivered'].includes(req.body.status)) {
            await notifyBuyerSms(buyerPhone(updated),
                `Jeien: an item in order ${orderRef(updated)} is now ${req.body.status}. Track with your phone number + order ID.`);
        }
        res.json(publicOrder(updated));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

module.exports = {
    addOrderItems,
    getOrderById,
    trackGuestOrder,
    getOrderInvoice,
    getOrderForm,
    canAccessOrder,
    updateOrderToPaid,
    updateOrderToDelivered,
    updateOrderToCompleted,
    getMyOrders,
    getOrders,
    getVendorOrders,
    updateOrderItemStatus,
};
