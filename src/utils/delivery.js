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
