// Guest checkout helpers: buyers need only a phone number + shipping
// address. Email is optional — absent, empty or malformed email never
// blocks checkout and is stored as null (never a fake/placeholder address).
const crypto = require('crypto');
const { normalizePhone } = require('./vendorOtp');
const { orderShippingZone, selectionsFromBreakdown } = require('./shippingZones');
const { paymentPlanFor, paymentStatusFor } = require('./delivery');

const clean = (v, max = 300) => {
    if (v === undefined || v === null) return null;
    const s = String(v).trim().slice(0, max);
    return s || null;
};

// Optional email: keep a plausible one (lower-cased), otherwise null.
// Deliberately never throws — email must not gate a phone-first checkout.
const optionalEmail = (v) => {
    const email = clean(v, 254)?.toLowerCase() || null;
    return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
};

const ADDRESS_FIELDS = ['address', 'addressLine1', 'addressLine2', 'street', 'estate',
    'area', 'town', 'city', 'county', 'region', 'location', 'deliveryAddress',
    'landmark', 'postalCode', 'country'];

// Normalise the many shapes a checkout form may send. Returns a plain
// object, or null when there is no usable delivery address in it.
const normalizeShippingAddress = (input) => {
    if (typeof input === 'string') {
        const address = clean(input, 500);
        return address && address.length >= 3 ? { address } : null;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const out = {};
    for (const field of ADDRESS_FIELDS) {
        const value = clean(input[field], 500);
        if (value) out[field] = value;
    }
    // Keep any other short string fields the form sent (e.g. instructions),
    // except identity fields, which are normalised separately.
    for (const [key, value] of Object.entries(input)) {
        if (ADDRESS_FIELDS.includes(key) || ['phone', 'phoneNumber', 'email', 'name', 'fullName'].includes(key)) continue;
        const v = clean(value, 500);
        if (v && !(key in out)) out[key] = v;
    }
    const hasPlace = ADDRESS_FIELDS.some((f) => out[f] && out[f].length >= 2);
    return hasPlace ? out : null;
};

const firstOf = (...values) => values.find((v) => v !== undefined && v !== null && String(v).trim() !== '');

// Parse + validate a guest checkout body. Throws {status:400} with a
// buyer-readable message when phone or shipping address is missing/invalid.
const parseGuestCheckout = (body = {}) => {
    const guest = (body.guest && typeof body.guest === 'object') ? body.guest : {};
    const rawAddress = firstOf(body.shippingAddress, body.shipping_address,
        body.deliveryAddress, body.address, guest.shippingAddress);
    const addressObj = (rawAddress && typeof rawAddress === 'object') ? rawAddress : {};

    const rawPhone = firstOf(body.phone, body.phoneNumber, body.guestPhone,
        guest.phone, guest.phoneNumber, addressObj.phone, addressObj.phoneNumber);
    if (!rawPhone) {
        throw Object.assign(new Error('Phone number is required for checkout'), { status: 400 });
    }
    const phone = normalizePhone(rawPhone);
    if (!phone) {
        throw Object.assign(new Error('Enter a valid Kenyan phone number e.g. 0712345678'), { status: 400 });
    }

    const shippingAddress = normalizeShippingAddress(rawAddress);
    if (!shippingAddress) {
        throw Object.assign(new Error('Shipping address is required for checkout'), { status: 400 });
    }

    const name = clean(firstOf(body.guestName, body.name, body.fullName,
        guest.name, guest.fullName, addressObj.fullName, addressObj.name), 255)
        ?.replace(/\s+/g, ' ') || null;
    const email = optionalEmail(firstOf(body.email, body.guestEmail, guest.email, addressObj.email));

    shippingAddress.phone = phone;
    if (name) shippingAddress.fullName = name;
    return { phone, name, email, shippingAddress };
};

// --- Guest tracking token -------------------------------------------------
// Returned once at order creation; only its hash is stored. Tracking also
// works with phone + order id, so losing the token does not lock a buyer out.
const generateGuestToken = () => crypto.randomBytes(32).toString('hex');
const hashGuestToken = (token) => crypto.createHash('sha256')
    .update(`guest-order:${token}:${process.env.JWT_SECRET || 'jeien-guest'}`).digest('hex');
const verifyGuestToken = (order, token) => {
    if (!order?.guestTokenHash || !token) return false;
    const a = Buffer.from(hashGuestToken(String(token).trim()));
    const b = Buffer.from(String(order.guestTokenHash));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// --- Buyer identity on an order (guest or account) ------------------------
const buyerPhone = (order) => normalizePhone(
    order?.guestPhone || order?.shippingAddress?.phone || order?.userPhone
    || (order?.user && typeof order.user === 'object' ? order.user.phone : null) || '') || null;
const buyerEmail = (order) => optionalEmail(
    order?.guestEmail || order?.userEmail
    || (order?.user && typeof order.user === 'object' ? order.user.email : null));
const buyerName = (order) => clean(
    order?.guestName || order?.userName || order?.shippingAddress?.fullName
    || (order?.user && typeof order.user === 'object' ? order.user.name : null), 255);
const isGuestOrder = (order) => Boolean(order && (order.isGuest
    || !(order.user?._id || (typeof order.user === 'string' ? order.user : null))));

// Does this phone/token prove the caller is the buyer of this order?
const guestAccessOk = (order, { phone, token } = {}) => {
    if (!order) return false;
    if (token && verifyGuestToken(order, token)) return true;
    const given = phone ? normalizePhone(phone) : null;
    const known = buyerPhone(order);
    return Boolean(given && known && given === known);
};

// Credentials may arrive in body, query or headers depending on the route.
const guestCredentials = (req = {}) => ({
    phone: firstOf(req.body?.phone, req.body?.phoneNumber, req.query?.phone,
        req.query?.phoneNumber, req.headers?.['x-guest-phone']),
    token: firstOf(req.body?.guestToken, req.body?.token, req.body?.trackingToken,
        req.query?.guestToken, req.query?.token, req.query?.trackingToken,
        req.headers?.['x-guest-token']),
});

// Order as it may leave the API: never the token hash, guest identity
// explicit, email null (not fabricated) when the buyer gave none.
const publicOrder = (order) => {
    if (!order) return order;
    const { guestTokenHash, ...rest } = order;
    const guest = isGuestOrder(order);
    const shippingZone = orderShippingZone(order);
    return {
        ...rest,
        // Payment plan recomputed server-side from the stored total:
        // COD = 50% deposit now + 50% on delivery; else 100% upfront.
        ...paymentPlanFor(order),
        paymentStatus: paymentStatusFor(order),
        invoiceStatus: paymentStatusFor(order),
        // Shipping-zone snapshot + per-vendor selections as charged.
        shippingZoneId: shippingZone ? shippingZone.id : null,
        shippingZoneName: shippingZone ? shippingZone.name : null,
        shippingZoneAreas: shippingZone ? shippingZone.areas : null,
        shippingZoneRegions: shippingZone ? shippingZone.areas : null,
        shippingZone,
        shippingZoneSelections: Array.isArray(order.shippingZoneSelections)
            && order.shippingZoneSelections.length
            ? order.shippingZoneSelections
            : selectionsFromBreakdown(order.deliveryBreakdown),
        deliveryDistanceBeyondCbdKm: order.deliveryDistanceBeyondCbdKm
            ?? order.deliveryDistanceKm ?? 0,
        deliveryWeightKg: Math.round((order.deliveryWeightKg
            ?? (Array.isArray(order.deliveryBreakdown)
                ? order.deliveryBreakdown.reduce(
                    (sum, b) => sum + (Number(b?.weightKg) || 0), 0)
                : 0)) * 100) / 100,
        deliveryAdjustmentKsh: order.deliveryAdjustmentKsh
            ?? (Array.isArray(order.deliveryBreakdown)
                ? order.deliveryBreakdown.reduce(
                    (sum, b) => sum + (Number(b?.adjustmentFee) || 0), 0)
                : 0),
        deliveryAdjustmentNote: order.deliveryAdjustmentNote || null,
        deliveryMinimumFee: order.deliveryMinimumFee ?? 200,
        deliveryMinimumAdjustment: order.deliveryMinimumAdjustment
            ?? (Array.isArray(order.deliveryBreakdown)
                ? order.deliveryBreakdown.reduce(
                    (sum, b) => sum + (Number(b?.minimumAdjustment) || 0), 0)
                : 0),
        isGuest: guest,
        guest: guest ? { name: buyerName(order), phone: buyerPhone(order), email: buyerEmail(order) } : null,
        guestName: guest ? buyerName(order) : null,
        guestPhone: guest ? buyerPhone(order) : null,
        guestEmail: guest ? buyerEmail(order) : null,
        buyerPhone: buyerPhone(order),
    };
};

// Idempotent schema upgrade for guest orders. schema.sql carries the same
// statements for `npm run migrate`-style runs; this lets a deployed server
// self-heal on first guest use instead of failing inserts on old columns.
const GUEST_SCHEMA_SQL = [
    'ALTER TABLE orders ALTER COLUMN user_id DROP NOT NULL',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_name VARCHAR(255)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_phone VARCHAR(50)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_email VARCHAR(255)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_token_hash TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_guest BOOLEAN DEFAULT false',
    'CREATE INDEX IF NOT EXISTS idx_orders_guest_phone ON orders(guest_phone)',
    'ALTER TABLE payments ALTER COLUMN user_id DROP NOT NULL',
];
const ensuredPools = new WeakMap();
const ensureGuestSchema = (pool) => {
    if (!pool || typeof pool.query !== 'function') return Promise.resolve();
    if (!ensuredPools.has(pool)) {
        ensuredPools.set(pool, (async () => {
            for (const sql of GUEST_SCHEMA_SQL) await pool.query(sql);
        })().catch((e) => { ensuredPools.delete(pool); throw e; }));
    }
    return ensuredPools.get(pool);
};


// --- Manual seller contact --------------------------------------------------
// No SMS/email is configured yet (Andrés configures email later), so the
// buyer is told in the response itself to contact the seller manually.
// Notifications stay optional/future and fail-soft: nothing here, and no
// SMS/email attempt anywhere in checkout, may fail an order.
const PLACEHOLDER_PHONES = new Set(['254700000000', '0700000000', '700000000']);
const usablePhone = (v) => {
    const phone = normalizePhone(v || '');
    return phone && !PLACEHOLDER_PHONES.has(phone.replace('+', '')) ? phone : null;
};
const whatsappLink = (phone, order) => phone
    ? `https://wa.me/${phone.replace('+', '')}?text=${encodeURIComponent(
        `Hello, I placed Jeien order ${order?._id || ''} using phone ${buyerPhone(order) || ''}. Please confirm my order.`)}`
    : null;

// Unique sellers on an order, from item vendor joins / checkout products.
const sellerContactsFromOrder = (order, extra = []) => {
    const byKey = new Map();
    const add = (c) => {
        if (!c) return;
        const phone = usablePhone(c.phone || c.vendorPhone);
        const entry = {
            vendorId: c.vendorId || c.vendor?._id || c.vendor || null,
            storeName: clean(c.storeName || c.vendorStoreName, 255),
            name: clean(c.name || c.vendorName, 255),
            phone,
            whatsapp: whatsappLink(phone, order),
        };
        if (!entry.phone && !entry.storeName && !entry.name) return;
        const key = String(entry.vendorId || entry.phone || entry.storeName);
        const prev = byKey.get(key);
        byKey.set(key, prev ? { ...entry, ...Object.fromEntries(
            Object.entries(prev).filter(([, v]) => v)) } : entry);
    };
    (order?.orderItems || []).forEach((item) => add({
        vendorId: item.vendor?._id || item.vendor,
        storeName: item.vendorStoreName, name: item.vendorName, phone: item.vendorPhone,
    }));
    extra.forEach(add);
    return [...byKey.values()];
};

// settings: plain {key: value} map (may be empty); env defaults to process.env.
const buildManualContact = (order, { settings = {}, env = process.env, sellers = null } = {}) => {
    const sellerList = sellers || sellerContactsFromOrder(order);
    const supportPhone = usablePhone(settings.seller_phone || settings.support_phone
        || env.SELLER_PHONE || env.SUPPORT_PHONE);
    const supportWhatsapp = usablePhone(settings.seller_whatsapp || env.SELLER_WHATSAPP) || supportPhone;
    const supportEmail = optionalEmail(settings.contact_email || env.SUPPORT_EMAIL);
    const primaryPhone = sellerList.find((x) => x.phone)?.phone || supportPhone;
    const custom = clean(settings.manual_payment_instructions || env.MANUAL_PAYMENT_INSTRUCTIONS, 1000);
    const ref = String(order?._id || '').slice(-8).toUpperCase();
    const instructions = [
        'No SMS or email confirmation will be sent for this order — please save your order ID.',
        primaryPhone
            ? `Contact the seller manually by call or WhatsApp on ${primaryPhone} and quote order ${ref} (full ID: ${order?._id}) and the phone number you used at checkout.`
            : `Contact the seller manually through the shop contact details on the website and quote order ${ref} (full ID: ${order?._id}) and the phone number you used at checkout.`,
        order?.isPaid
            ? 'This order is marked PAID.'
            : 'If you pay by M-Pesa, the STK prompt goes to the buyer phone number. If no prompt arrives, contact the seller manually to arrange payment — do not pay a different number without confirming with the seller first.',
        'Track this order any time with your phone number + order ID (POST /api/orders/track).',
        ...(custom ? [custom] : []),
    ];
    return {
        sellers: sellerList,
        support: {
            name: clean(settings.site_name, 255) || 'Jeien',
            phone: supportPhone,
            whatsapp: whatsappLink(supportWhatsapp, order),
            email: supportEmail,
        },
        instructions,
        manualInstructions: instructions.join(' '),
        notifications: {
            sms: (env.AFRICASTALKING_API_KEY && env.AFRICASTALKING_USERNAME) ? 'configured' : 'not_configured',
            email: (env.SMTP_USER || env.EMAIL_FROM) && (env.SMTP_PASS || env.EMAIL_PASS) ? 'configured' : 'not_configured',
            note: 'SMS/email are optional and fail-soft; checkout never depends on them. Contact the seller manually.',
        },
    };
};
module.exports = {
    clean, optionalEmail, normalizeShippingAddress, parseGuestCheckout,
    generateGuestToken, hashGuestToken, verifyGuestToken,
    buyerPhone, buyerEmail, buyerName, isGuestOrder,
    guestAccessOk, guestCredentials, publicOrder,
    GUEST_SCHEMA_SQL, ensureGuestSchema,
    usablePhone, sellerContactsFromOrder, buildManualContact,
};
