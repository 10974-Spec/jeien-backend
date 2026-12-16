// Delivery-fee + Cash-on-Delivery money logic.
//
// There is no "free delivery" concept: each vendor may set their own
// delivery fee (users.delivery_fee). An order's delivery fee is computed
// server-side as the sum over the DISTINCT vendors in the cart of
// (vendor fee if set, else the flat_rate_shipping_fee setting, else 0).
// The client-sent shippingPrice is never trusted for the fee.
//
// Cash on Delivery ('Cash on Delivery'): the buyer pays ONLY the delivery
// fee upfront via M-Pesa STK (payments.purpose='delivery'); the balance is
// collected in cash when the order is delivered. A delivery payment must
// never mark the whole order paid unless it actually covers the total.
const round2 = (n) => Math.round(Number(n) * 100) / 100;

const MAX_DELIVERY_FEE = 100000;
const MAX_DISTANCE_KM = 2000;
const MAX_VOLUME_LITRES = 100000;

// Validate a vendor-supplied delivery fee. null/'' clears the fee (fall
// back to the flat-rate setting). Returns { ok, value }.
const parseDeliveryFee = (value) => {
    if (value === null || value === undefined || value === '') {
        return { ok: true, value: null };
    }
    if (typeof value === 'boolean' || typeof value === 'object') {
        return { ok: false, value: null };
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > MAX_DELIVERY_FEE) {
        return { ok: false, value: null };
    }
    return { ok: true, value: round2(n) };
};

const isCashOnDelivery = (paymentMethod) => {
    const m = String(paymentMethod || '').trim().toLowerCase();
    return m === 'cod' || m.includes('cash on delivery');
};

// Sum the per-vendor fees for the distinct vendors in a cart. A vendor
// with no fee set (null) falls back to the flat-rate setting; a vendor
// who explicitly set 0 charges 0 (their choice, not "free delivery").
const computeDeliveryFee = (vendorFees, flatRate) => {
    const flat = Number.isFinite(Number(flatRate)) && Number(flatRate) > 0
        ? Number(flatRate) : 0;
    let total = 0;
    for (const fee of vendorFees || []) {
        if (fee === null || fee === undefined || fee === '') {
            total += flat;
        } else {
            const n = Number(fee);
            total += Number.isFinite(n) && n >= 0 ? n : flat;
        }
    }
    return round2(total);
};

// Manual delivery space: the vendor (or admin fallback) manually fills
// the rates — base fee + fee per km + fee per litre of product volume —
// and the buyer manually fills the delivery distance at checkout. The
// product volume comes from each product's volumeLitres x quantity; when
// no product carries a volume the buyer may fill the total volume by
// hand. The fee is always recomputed server-side from these inputs; a
// client-sent fee/shippingPrice is never trusted.
const parseDeliveryInput = (body = {}) => {
    const d = body.delivery && typeof body.delivery === 'object' ? body.delivery : {};
    const rawDistance = body.deliveryDistanceKm ?? body.distanceKm ?? d.distanceKm ?? d.deliveryDistanceKm;
    const rawVolume = body.deliveryVolumeLitres ?? body.volumeLitres ?? body.productVolumeLitres
        ?? d.volumeLitres ?? d.deliveryVolumeLitres;
    const distanceKm = rawDistance === undefined || rawDistance === null || rawDistance === '' ? 0 : Number(rawDistance);
    const manualVolumeLitres = rawVolume === undefined || rawVolume === null || rawVolume === '' ? 0 : Number(rawVolume);
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > MAX_DISTANCE_KM) {
        return { ok: false, message: `Delivery distance must be between 0 and ${MAX_DISTANCE_KM} km` };
    }
    if (!Number.isFinite(manualVolumeLitres) || manualVolumeLitres < 0 || manualVolumeLitres > MAX_VOLUME_LITRES) {
        return { ok: false, message: `Product volume must be between 0 and ${MAX_VOLUME_LITRES} litres` };
    }
    return { ok: true, distanceKm: round2(distanceKm), manualVolumeLitres: round2(manualVolumeLitres) };
};

const rateOr = (value, fallback) => {
    if (value === null || value === undefined || value === '') {
        const f = Number(fallback);
        return Number.isFinite(f) && f > 0 ? f : 0;
    }
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
};

// vendors: [{ vendorId, storeName, baseFee, feePerKm, feePerLitre,
//             volumeLitres (from products), quantity }]
// fallback: { baseFee, feePerKm, feePerLitre } admin rates for vendors
// who have not manually filled their own.
const computeDeliveryQuote = ({ vendors = [], distanceKm = 0, manualVolumeLitres = 0, fallback = {} } = {}) => {
    const distance = Math.max(0, Number(distanceKm) || 0);
    const productVolume = vendors.reduce((sum, v) => sum + Math.max(0, Number(v.volumeLitres) || 0), 0);
    const manualVolume = Math.max(0, Number(manualVolumeLitres) || 0);
    const totalQuantity = vendors.reduce((sum, v) => sum + Math.max(0, Number(v.quantity) || 0), 0);
    const breakdown = vendors.map((v) => {
        // Product volumes win; a hand-filled total is only used when no
        // product carries a volume, split across vendors by quantity.
        const volumeLitres = productVolume > 0
            ? Math.max(0, Number(v.volumeLitres) || 0)
            : (totalQuantity > 0
                ? manualVolume * Math.max(0, Number(v.quantity) || 0) / totalQuantity
                : manualVolume / Math.max(1, vendors.length));
        const baseFee = rateOr(v.baseFee, fallback.baseFee);
        const feePerKm = rateOr(v.feePerKm, fallback.feePerKm);
        const feePerLitre = rateOr(v.feePerLitre, fallback.feePerLitre);
        const distanceFee = round2(feePerKm * distance);
        const volumeFee = round2(feePerLitre * volumeLitres);
        return {
            vendorId: v.vendorId || null,
            storeName: v.storeName || null,
            baseFee: round2(baseFee),
            feePerKm: round2(feePerKm),
            feePerLitre: round2(feePerLitre),
            distanceKm: round2(distance),
            volumeLitres: round2(volumeLitres),
            distanceFee,
            volumeFee,
            fee: round2(baseFee + distanceFee + volumeFee),
        };
    });
    return {
        total: round2(breakdown.reduce((sum, b) => sum + b.fee, 0)),
        distanceKm: round2(distance),
        volumeLitres: round2(productVolume > 0 ? productVolume : manualVolume),
        productVolumeLitres: round2(productVolume),
        manualVolumeLitres: round2(manualVolume),
        breakdown,
    };
};

const orderDeliveryFee = (order) => {
    const fee = Number(order?.shippingPrice ?? order?.deliveryFee ?? 0);
    return Number.isFinite(fee) && fee > 0 ? round2(fee) : 0;
};

const orderAmountPaid = (order) => {
    const total = Number(order?.totalPrice || 0);
    let paid = Number(order?.amountPaid || 0);
    if (!Number.isFinite(paid) || paid < 0) paid = 0;
    // Old fully-paid rows predate amount_paid: a paid order has, by
    // definition, had its total paid.
    if (order?.isPaid && total > paid) paid = total;
    return round2(paid);
};

const orderBalanceDue = (order) => {
    if (order?.isPaid) return 0;
    return round2(Math.max(0, Number(order?.totalPrice || 0) - orderAmountPaid(order)));
};

const paymentStatusFor = (order) => (order?.isPaid ? 'PAID'
    : (order?.deliveryFeePaid ? 'DELIVERY_PAID' : 'PENDING'));

// Apply a completed M-Pesa payment to an order, purpose-aware. Mutates
// and returns the order; the caller persists it. Idempotent for delivery
// payments: re-applying after deliveryFeePaid is set never double-counts
// amountPaid (duplicate callbacks / reconciliation self-heal rely on it).
const applyPaymentToOrder = (order, payment, paidAmount, nowIso = new Date().toISOString()) => {
    if (!order) return order;
    const purpose = payment?.purpose === 'delivery' ? 'delivery' : 'full';
    const total = Number(order.totalPrice || 0);
    let amount = Number(paidAmount ?? payment?.amount);
    if (!Number.isFinite(amount) || amount <= 0) amount = Number(payment?.amount || 0);
    if (!Number.isFinite(amount) || amount < 0) amount = 0;

    if (purpose === 'delivery') {
        if (!order.deliveryFeePaid) {
            order.amountPaid = round2(orderAmountPaid(order) + amount);
            order.deliveryFeePaid = true;
            order.deliveryPaidAt = order.deliveryPaidAt || nowIso;
        }
        // Only a delivery payment that actually covers the whole total
        // (e.g. fee == total) may settle the order; otherwise the balance
        // stays due in cash on delivery.
        if (!order.isPaid && total > 0 && orderBalanceDue(order) <= 0) {
            order.isPaid = true;
            order.paidAt = order.paidAt || nowIso;
            if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
        }
    } else {
        order.isPaid = true;
        order.paidAt = order.paidAt || nowIso;
        order.amountPaid = total > 0 ? round2(total) : round2(orderAmountPaid(order) + amount);
        order.deliveryFeePaid = true;
        order.deliveryPaidAt = order.deliveryPaidAt || nowIso;
        if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
    }
    order.balanceDue = orderBalanceDue(order);
    order.paymentStatus = paymentStatusFor(order);
    order.invoiceStatus = order.paymentStatus;
    return order;
};

// Idempotent schema upgrade (same pattern as guestCheckout/agreements):
// schema.sql carries the same statements for fresh databases; this lets a
// deployed server self-heal on first use. items_price has no default so
// pre-existing rows stay NULL and rowToOrder can fall back to
// total - shipping for them.
const DELIVERY_SCHEMA_SQL = [
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2)',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee_per_km NUMERIC(12,2)',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee_per_litre NUMERIC(12,2)',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS volume_litres NUMERIC(12,3) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_distance_km NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_volume_litres NUMERIC(12,3) DEFAULT 0',
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_breakdown JSONB DEFAULT '[]'", 
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS items_price NUMERIC(12,2)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_price NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax_price NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_paid BOOLEAN DEFAULT false',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_paid_at TIMESTAMPTZ',
    "ALTER TABLE payments ADD COLUMN IF NOT EXISTS purpose VARCHAR(20) DEFAULT 'full'",
];
const ensuredPools = new WeakMap();
const ensureDeliverySchema = (pool) => {
    if (!pool || typeof pool.query !== 'function') return Promise.resolve();
    if (!ensuredPools.has(pool)) {
        ensuredPools.set(pool, (async () => {
            for (const sql of DELIVERY_SCHEMA_SQL) await pool.query(sql);
        })().catch((e) => {
            ensuredPools.delete(pool);
            console.warn('Delivery schema ensure failed:', e.message);
        }));
    }
    return ensuredPools.get(pool);
};

module.exports = {
    round2,
    MAX_DELIVERY_FEE,
    parseDeliveryFee,
    parseDeliveryInput,
    computeDeliveryQuote,
    MAX_DISTANCE_KM,
    MAX_VOLUME_LITRES,
    isCashOnDelivery,
    computeDeliveryFee,
    orderDeliveryFee,
    orderAmountPaid,
    orderBalanceDue,
    paymentStatusFor,
    applyPaymentToOrder,
    DELIVERY_SCHEMA_SQL,
    ensureDeliverySchema,
};
