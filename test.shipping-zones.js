// Mock-only tests: no DB, no SMS, no live M-Pesa, no secrets.
// Covers Dukani-like shipping zones (platform vendor_id NULL + vendor
// zones), vendor/public/admin CRUD, checkout zone selection, the
// Nairobi CBD KSh 200 base/minimum fee (first 5 kg, per order),
// beyond-CBD kilometres, excess weight, manual delivery adjustment,
// order snapshot, invoice/order-form zone lines, and COD upfront fee.
// Run: node test.shipping-zones.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

process.env.JWT_SECRET = 'mock-secret';
process.env.MPESA_SHORTCODE = '123456';
process.env.MPESA_PASSKEY = 'mock-passkey';
process.env.API_URL = 'https://example.test';

const state = {};
const reset = () => {
    state.users = []; state.products = new Map(); state.orders = new Map();
    state.settings = new Map(); state.payments = []; state.zones = [];
    state.axiosCalls = []; state.seq = 0;
};
reset();

const zoneView = (z) => ({ ...z, _id: z.id, regions: z.areas, rate: z.baseRate, fee: z.baseRate });
const ShippingZoneStub = {
    find: async (filter = {}) => state.zones.filter((z) => {
        if (filter.ids && !filter.ids.map(String).includes(String(z.id))) return false;
        if (filter.vendorId !== undefined
            && String(z.vendorId || '') !== String(filter.vendorId || '')) return false;
        if (filter.vendorIds !== undefined) {
            const ids = filter.vendorIds.map(String);
            const ok = ids.includes(String(z.vendorId))
                || (filter.includePlatform && !z.vendorId);
            if (!ok) return false;
        }
        if (filter.activeOnly && z.isActive === false) return false;
        return true;
    }).map(zoneView),
    findById: async (id) => {
        const z = state.zones.find((x) => String(x.id) === String(id));
        return z ? zoneView(z) : null;
    },
    findByIds: async (ids) => ShippingZoneStub.find({ ids }),
    findForVendors: async (vendorIds) => ShippingZoneStub.find({
        vendorIds, includePlatform: true, activeOnly: true,
    }),
    create: async (data) => {
        const z = {
            id: `zone${++state.seq}`, isActive: true,
            vendorName: null, vendorStoreName: null, ...data,
        };
        state.zones.push(z);
        return zoneView(z);
    },
    findByIdAndUpdate: async (id, data, opts = {}) => {
        const z = state.zones.find((x) => String(x.id) === String(id));
        if (!z) return null;
        if ('vendorId' in opts
            && String(z.vendorId || '') !== String(opts.vendorId || '')) return null;
        Object.assign(z, data);
        return zoneView(z);
    },
    findByIdAndDelete: async (id, opts = {}) => {
        const i = state.zones.findIndex((x) => String(x.id) === String(id)
            && (!('vendorId' in opts)
                || String(x.vendorId || '') === String(opts.vendorId || '')));
        if (i < 0) return false;
        state.zones.splice(i, 1);
        return true;
    },
};
const stubs = {
    'models/User': {
        findOne: async () => null,
        findById: async (id) => state.users.find((u) => String(u._id) === String(id)) || null,
        find: async () => state.users,
        save: async (u) => u,
    },
    'models/Setting': {
        findOne: async ({ key }) => (state.settings.has(key)
            ? { key, value: state.settings.get(key) } : null),
        find: async () => [],
    },
    'models/Product': {
        findById: async (id) => state.products.get(String(id)) || null,
        find: async () => [...state.products.values()],
        countDocuments: async () => 0,
    },
    'models/Order': {
        findById: async (id) => state.orders.get(String(id)) || null,
        find: async () => [...state.orders.values()],
        create: async (data) => {
            const o = { _id: `o${++state.seq}`, isPaid: false, status: 'pending', ...data };
            state.orders.set(o._id, o);
            return o;
        },
        save: async (o) => o,
        updateItemStatus: async () => ({}),
    },
    'models/Payment': {
        findOne: async () => null,
        findByOrder: async (orderId) => state.payments
            .filter((p) => String(p.order) === String(orderId)),
        create: async (data) => {
            const p = { _id: `pay${++state.seq}`, ...data };
            state.payments.push(p);
            return p;
        },
        save: async (p) => p,
        find: async () => state.payments,
    },
    'models/Payout': { create: async (d) => d },
    'models/Message': { find: async () => [], create: async (d) => d },
    'models/Notification': { create: async () => ({}) },
    'models/ActionLog': { create: async () => ({}), find: async () => [] },
    'models/Follow': { find: async () => [], findOne: async () => null },
    'models/Review': { statsForVendor: async () => ({ rating: null, reviews: 0 }) },
    'models/ShippingZone': ShippingZoneStub,
    'config/db': { pool: { query: async () => ({ rows: [] }) } },
    'utils/sms': async () => {},
    'utils/mpesaToken': async () => 'mock-token',
    axios: {
        post: async (url, data, config) => {
            state.axiosCalls.push({ url, data, config });
            return { data: { CheckoutRequestID: `ws_CO_MOCK${++state.seq}`, MerchantRequestID: `m${state.seq}`, ResponseCode: '0' } };
        },
        get: async () => ({ data: { access_token: 'mock-token' } }),
    },
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    for (const [suffix, stub] of Object.entries(stubs)) {
        if (request === suffix || request.endsWith(suffix)) return stub;
    }
    return originalLoad.apply(this, arguments);
};
const orders = require('./src/controllers/orderController');
const payments = require('./src/controllers/paymentController');
const admin = require('./src/controllers/adminController');
const zoneCtl = require('./src/controllers/shippingZoneController');
Module._load = originalLoad;

const {
    parseShippingZoneInput, parseShippingZoneSelections, resolveShippingZones,
    zoneSnapshot, SHIPPING_ZONE_SCHEMA_SQL, ensureShippingZoneSchema,
} = require('./src/utils/shippingZones');
const {
    computeDeliveryQuote, parseDeliveryInput,
    CBD_BASE_FEE, MIN_DELIVERY_FEE, CBD_INCLUDED_WEIGHT_KG,
} = require('./src/utils/delivery');
const generateInvoice = require('./src/utils/pdf');

const call = async (handler, req) => {
    let code = 200; let body;
    const res = {
        status: (c) => { code = c; return res; },
        json: (b) => { body = b; return res; },
        send: (b) => { body = b; return res; },
        setHeader: () => {},
    };
    await handler({ headers: {}, body: {}, params: {}, query: {}, ...req }, res);
    return { code, body };
};
const seedZone = (over = {}) => {
    const z = {
        id: `zone${++state.seq}`, name: 'Nairobi CBD', areas: 'Nairobi CBD',
        baseRate: 200, isActive: true, vendorId: null,
        vendorName: null, vendorStoreName: null, ...over,
    };
    state.zones.push(z);
    return z;
};
const seedProduct = (over = {}) => {
    const p = {
        _id: 'prod1', name: 'Shoes', price: 1000, stock: 10, images: ['a.jpg'],
        vendor: 'v1', vendorName: 'Amina', vendorStoreName: 'Amina Shop',
        vendorPhone: '0798765432', vendorDeliveryFee: 100,
        vendorDeliveryFeePerKm: 20, vendorDeliveryFeePerLitre: 5,
        volumeLitres: 0, weightKg: 3,
        isApproved: true, isActive: true, ...over,
    };
    state.products.set(p._id, p);
    return p;
};
const checkout = (body = {}) => call(orders.addOrderItems, {
    user: { _id: 'buyer1', role: 'user' },
    body: {
        buyerAgreementAccepted: true, paymentMethod: 'Cash on Delivery',
        orderItems: [{ product: 'prod1', quantity: 1 }],
        shippingAddress: { town: 'Nairobi', address: 'Kimathi Street' },
        ...body,
    },
});
const loadModel = (rel) => {
    const m = new Module(rel);
    m.filename = path.join(__dirname, rel);
    const src = fs.readFileSync(m.filename, 'utf8');
    const fn = new Function('module', 'exports', 'require', src);
    fn(m, m.exports, (req) => (req.endsWith('config/db')
        ? { pool: {} } : Module.createRequire(m.filename)(req)));
    return m.exports;
};

(async () => {
    // ---- Validation + aliases ----
    assert.deepStrictEqual(
        parseShippingZoneInput({ name: ' CBD ', regions: ['CBD', 'Upper Hill'], rate: '200' }).value,
        { name: 'CBD', areas: 'CBD, Upper Hill', baseRate: 200, isActive: true });
    assert.strictEqual(parseShippingZoneInput({ areas: 'CBD', fee: 200 }).ok, false, 'name required');
    assert.strictEqual(parseShippingZoneInput({ name: 'Nairobi CBD', areas: '', fee: 200, isActive: false }).value.areas, 'Nairobi CBD', 'blank areas default to zone name');
    assert.strictEqual(parseShippingZoneInput({ name: 'X', areas: 'Y', fee: -1 }).ok, false);
    assert.strictEqual(parseShippingZoneInput({ name: 'X', areas: 'Y', fee: 100001 }).ok, false);
    assert.strictEqual(parseShippingZoneInput({ name: 'X', areas: 'Y', fee: 0 }).value.baseRate, 0);
    assert.strictEqual(parseShippingZoneInput({ name: 'X', areas: 'Y', active: 'yes' }).ok, false,
        'active must be boolean');
    assert.strictEqual(parseShippingZoneInput({ active: false }, { partial: true }).value.isActive, false);
    assert.strictEqual(parseShippingZoneSelections({
        shippingZoneSelections: [{ vendorId: 'v1', zoneId: 'z1' }, { vendorId: 'v1', zoneId: 'z2' }],
    }).ok, false, 'conflicting selections rejected');
    console.log('PASS zone validation: aliases, fee range, active bool');

    // ---- CBD minimum / beyond-CBD / weight / adjustment quote ----
    assert.strictEqual(CBD_BASE_FEE, 200);
    assert.strictEqual(MIN_DELIVERY_FEE, 200);
    assert.strictEqual(CBD_INCLUDED_WEIGHT_KG, 5);
    let q = computeDeliveryQuote({
        vendors: [{ vendorId: 'v1', baseFee: 0, feePerKm: 20, feePerLitre: 5, weightKg: 3, quantity: 1 }],
    });
    assert.strictEqual(q.total, 200, 'CBD under 5kg: KSh 200 minimum');
    assert.strictEqual(q.minimumAdjustment, 200);
    assert.strictEqual(q.breakdown[0].fee, 200, 'breakdown sums to total');
    q = computeDeliveryQuote({
        vendors: [
            { vendorId: 'v1', baseFee: 0, quantity: 1 },
            { vendorId: 'v2', baseFee: 0, quantity: 1 },
        ],
    });
    assert.strictEqual(q.total, 200, 'minimum is per order, not per vendor');
    q = computeDeliveryQuote({
        vendors: [{ vendorId: 'v1', baseFee: 100, feePerKm: 20, feePerLitre: 5, weightKg: 9, quantity: 1 }],
        distanceBeyondCbdKm: 10, adjustmentKsh: 30, adjustmentNote: 'gate',
    });
    // 100 base + 20x10 beyond CBD + 5x4kg excess + 30 adjustment = 350.
    assert.strictEqual(q.total, 350);
    assert.strictEqual(q.breakdown[0].distanceFee, 200);
    assert.strictEqual(q.breakdown[0].weightFee, 20, 'excess over 5kg at per-litre proxy');
    assert.strictEqual(q.breakdown[0].adjustmentFee, 30);
    assert.strictEqual(q.excessWeightKg, 4);
    q = computeDeliveryQuote({
        vendors: [{
            vendorId: 'v1', baseFee: 999, feePerKm: 20, feePerLitre: 5,
            volumeLitres: 2, weightKg: 2, quantity: 1,
            shippingZone: { id: 'z1', name: 'Nairobi CBD', areas: 'CBD', baseRate: 200 },
        }],
        distanceBeyondCbdKm: 4,
    });
    // Zone 200 replaces vendor base 999; + 20x4 beyond CBD + 5x2L volume.
    assert.strictEqual(q.total, 290);
    assert.strictEqual(q.breakdown[0].zoneId, 'z1');
    assert.strictEqual(q.breakdown[0].zoneFee, 200);
    assert.strictEqual(q.breakdown[0].vendorBaseFee, 999);
    const parsedInput = parseDeliveryInput({
        deliveryDistanceKm: 99, deliveryDistanceBeyondCbdKm: 4,
        deliveryAdjustmentKsh: 50, deliveryAdjustmentNote: ' gate fee ',
    });
    assert.strictEqual(parsedInput.distanceBeyondCbdKm, 4, 'explicit beyond-CBD wins');
    assert.strictEqual(parsedInput.distanceKm, 4, 'legacy field mirrors beyond-CBD');
    assert.strictEqual(parsedInput.adjustmentKsh, 50);
    assert.strictEqual(parseDeliveryInput({ deliveryAdjustmentKsh: -5 }).ok, false,
        'adjustment cannot reduce the fee');
    console.log('PASS CBD quote: 200 minimum/order, beyond-CBD km, excess weight, adjustment');

    // ---- Vendor CRUD: own zones only, admin own = platform ----
    reset();
    let r = await call(zoneCtl.createMyShippingZone, {
        user: { _id: 'v1', role: 'vendor' },
        body: { name: 'Westlands', regions: 'Westlands, Parklands', rate: 300, vendorId: 'v2' },
    });
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.vendorId, 'v1', 'body vendorId spoof ignored');
    assert.strictEqual(r.body.regions, 'Westlands, Parklands');
    assert.strictEqual(r.body.rate, 300);
    assert.strictEqual(r.body.ownerType, 'vendor');
    const v1Zone = r.body;
    seedZone({ id: 'z-other', name: 'Other', areas: 'Ruiru', baseRate: 400, vendorId: 'v2' });
    seedZone({ id: 'z-plat', name: 'Nairobi CBD', areas: 'CBD', baseRate: 200, vendorId: null });
    r = await call(zoneCtl.getMyShippingZones, { user: { _id: 'v1', role: 'vendor' } });
    assert.deepStrictEqual(r.body.map((z) => z.id), [v1Zone.id], 'vendor lists own only');
    r = await call(zoneCtl.updateMyShippingZone, {
        user: { _id: 'v1', role: 'vendor' }, params: { id: 'z-other' }, body: { fee: 1 },
    });
    assert.strictEqual(r.code, 404, "cannot edit another vendor's zone");
    r = await call(zoneCtl.deleteMyShippingZone, {
        user: { _id: 'v1', role: 'vendor' }, params: { id: 'z-plat' },
    });
    assert.strictEqual(r.code, 404, 'vendor cannot delete platform zone');
    r = await call(zoneCtl.updateMyShippingZone, {
        user: { _id: 'v1', role: 'vendor' }, params: { id: v1Zone.id }, body: { fee: 350, active: false },
    });
    assert.strictEqual(r.code, 200);
    assert.strictEqual(r.body.baseRate, 350);
    assert.strictEqual(r.body.isActive, false);
    r = await call(zoneCtl.createMyShippingZone, {
        user: { _id: 'v1', role: 'vendor' }, body: { name: 'Bad', areas: 'X', fee: -1 },
    });
    assert.strictEqual(r.code, 400, 'vendor create validated');
    r = await call(zoneCtl.getMyShippingZones, { user: { _id: 'adm', role: 'admin' } });
    assert.deepStrictEqual(r.body.map((z) => z.id), ['z-plat'], 'admin own = platform zones');
    r = await call(zoneCtl.createMyShippingZone, {
        user: { _id: 'adm', role: 'admin' },
        body: { name: 'Thika Road', areas: 'Thika Road', fee: 500 },
    });
    assert.strictEqual(r.body.vendorId, null, 'admin via /me creates platform zone');
    assert.strictEqual(r.body.isPlatform, true);
    console.log('PASS vendor CRUD: own only, spoof ignored, admin own=null platform');

    // ---- Public grouped zones ----
    reset();
    seedZone({ id: 'z-cbd', name: 'Nairobi CBD', areas: 'CBD', baseRate: 200, vendorId: null });
    seedZone({ id: 'z-v1', name: 'Westlands', areas: 'Westlands', baseRate: 300, vendorId: 'v1' });
    seedZone({ id: 'z-v1-off', name: 'Off', areas: 'Off', baseRate: 1, vendorId: 'v1', isActive: false });
    seedZone({ id: 'z-v2', name: 'Ruiru', areas: 'Ruiru', baseRate: 400, vendorId: 'v2' });
    r = await call(zoneCtl.getPublicShippingZones, { query: { vendorIds: 'v1,v9' } });
    assert.strictEqual(r.code, 200);
    assert.deepStrictEqual(r.body.zones.map((z) => z.id).sort(), ['z-cbd', 'z-v1'],
        'active platform + named vendor only');
    assert.deepStrictEqual(r.body.platformZones.map((z) => z.id), ['z-cbd']);
    assert.deepStrictEqual(r.body.byVendor.v1.map((z) => z.id), ['z-v1']);
    assert.deepStrictEqual(r.body.byVendor.v9, [], 'requested vendor with no zones grouped empty');
    r = await call(zoneCtl.getPublicShippingZones, { query: { scope: 'platform' } });
    assert.deepStrictEqual(r.body.zones.map((z) => z.id), ['z-cbd']);
    console.log('PASS public zones: grouped platform + vendor, active only');

    // ---- Admin CRUD: validation + owner visible ----
    r = await call(admin.getShippingZones, { user: { _id: 'adm', role: 'admin' } });
    assert.strictEqual(r.body.length, 4, 'admin sees all incl inactive');
    assert.strictEqual(r.body.find((z) => z.id === 'z-v1').vendorId, 'v1');
    assert.strictEqual(r.body.find((z) => z.id === 'z-cbd').ownerType, 'platform');
    r = await call(admin.createShippingZone, {
        user: { _id: 'adm', role: 'admin' },
        body: { name: 'Assigned', areas: 'Karen', fee: 600, vendorId: 'v2' },
    });
    assert.strictEqual(r.code, 201);
    assert.strictEqual(r.body.vendorId, 'v2', 'admin can assign a zone to a vendor');
    const assignedId = r.body.id;
    r = await call(admin.createShippingZone, {
        user: { _id: 'adm', role: 'admin' }, body: { name: '', areas: 'X', fee: 1 },
    });
    assert.strictEqual(r.code, 400, 'admin create validated');
    r = await call(admin.updateShippingZone, {
        user: { _id: 'adm', role: 'admin' }, params: { id: assignedId },
        body: { vendorId: null, fee: 650 },
    });
    assert.strictEqual(r.body.vendorId, null, 'admin can clear owner back to platform');
    assert.strictEqual(r.body.baseRate, 650);
    r = await call(admin.deleteShippingZone, {
        user: { _id: 'adm', role: 'admin' }, params: { id: 'missing' },
    });
    assert.strictEqual(r.code, 404);
    console.log('PASS admin CRUD: owner visible/assignable, validation, 404s');

    // ---- Checkout: legacy no-zone order still gets CBD minimum ----
    reset();
    seedProduct();
    r = await checkout();
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.deliveryFee, 200, 'vendor base 100 topped up to CBD minimum 200');
    assert.strictEqual(r.body.deliveryMinimumAdjustment, 100);
    assert.strictEqual(r.body.totalPrice, 1200, 'base fee auto-added to product total');
    assert.strictEqual(r.body.shippingZoneId, null);
    assert.strictEqual(r.body.deliveryWeightKg, 3);
    console.log('PASS checkout legacy: no zones, minimum 200 base auto-added');

    // ---- Checkout: zone required, then single platform zone ----
    reset();
    seedProduct();
    seedZone({ id: 'z-cbd', name: 'Nairobi CBD', areas: 'Nairobi CBD', baseRate: 200, vendorId: null });
    r = await checkout();
    assert.strictEqual(r.code, 400, 'selection required when zones exist');
    assert.strictEqual(r.body.code, 'SHIPPING_ZONE_REQUIRED');
    assert.match(r.body.message, /select a shipping zone/i);
    assert.deepStrictEqual(r.body.shippingZones.map((z) => z.id), ['z-cbd']);
    r = await checkout({
        shippingZoneId: 'z-cbd',
        deliveryDistanceBeyondCbdKm: 4,
        deliveryAdjustmentKsh: 50,
        deliveryAdjustmentNote: 'gate fee',
    });
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    // Zone 200 + 20x4 beyond CBD + 50 adjustment = 330 (weight 3kg included).
    assert.strictEqual(r.body.deliveryFee, 330);
    assert.strictEqual(r.body.totalPrice, 1330);
    assert.strictEqual(r.body.shippingZoneId, 'z-cbd');
    assert.strictEqual(r.body.shippingZoneName, 'Nairobi CBD');
    assert.strictEqual(r.body.shippingZoneAreas, 'Nairobi CBD');
    assert.strictEqual(r.body.shippingZone.regions, 'Nairobi CBD');
    assert.strictEqual(r.body.deliveryBreakdown[0].zoneId, 'z-cbd');
    assert.strictEqual(r.body.deliveryBreakdown[0].zoneFee, 200);
    assert.strictEqual(r.body.deliveryBreakdown[0].distanceFee, 80);
    assert.strictEqual(r.body.deliveryAdjustmentKsh, 50);
    assert.strictEqual(r.body.deliveryAdjustmentNote, 'gate fee');
    assert.strictEqual(r.body.deliveryDistanceBeyondCbdKm, 4);
    const codZoneOrder = state.orders.get(r.body._id);
    console.log('PASS checkout zone: required 400, single platform zone, snapshot + adjustment');

    // COD STK charges the 50% deposit of the zone-inclusive total
    // (1330 / 2 = 665), not the delivery fee alone.
    r = await call(payments.initiateStkPush, {
        user: { _id: 'buyer1', role: 'user' },
        body: { orderId: codZoneOrder._id, phoneNumber: '0712345678', amount: 1 },
    });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(state.axiosCalls.at(-1).data.Amount, 665,
        'COD deposit = 50% of total incl zone/beyond-CBD/adjustment');
    assert.strictEqual(r.body.purpose, 'deposit');
    assert.strictEqual(r.body.depositAmount, 665);
    assert.strictEqual(r.body.balanceDueOnDelivery, 665);
    console.log('PASS COD: 50% deposit of zone-inclusive total, 50% on delivery');

    // Invoice + order-form JSON/PDF show the zone.
    codZoneOrder.orderItems = [{ _id: 'i1', vendor: 'v1', name: 'Shoes', price: 1000, quantity: 1, vendorName: 'Amina', vendorPhone: '0798765432' }];
    codZoneOrder.guestPhone = null;
    r = await call(orders.getOrderInvoice, {
        user: { _id: 'buyer1', role: 'user' }, params: { id: codZoneOrder._id },
        query: { format: 'json' },
    });
    assert.strictEqual(r.body.shippingZoneName, 'Nairobi CBD');
    assert.strictEqual(r.body.shippingZoneSelections[0].zoneFee, 200);
    assert.strictEqual(r.body.deliveryAdjustmentKsh, 50);
    r = await call(orders.getOrderForm, {
        user: { _id: 'buyer1', role: 'user' }, params: { id: codZoneOrder._id },
        query: { format: 'json' },
    });
    assert.strictEqual(r.body.documentType, 'ORDER_FORM');
    assert.strictEqual(r.body.shippingZone.id, 'z-cbd');
    const lines = generateInvoice.documentLines(codZoneOrder, 'invoice').join('\n');
    assert.match(lines, /Shipping zone: Nairobi CBD \(Nairobi CBD\)/);
    assert.match(lines, /beyond Nairobi CBD: 4 km/);
    assert.match(lines, /Product weight: 3 kg/);
    assert.match(lines, /Delivery adjustment note: gate fee \(included in delivery fee\)/);
    assert.strictEqual((lines.match(/KSh 330\.00/g) || []).length, 1, 'delivery fee money line once');
    assert.match(lines, /Delivery fee: KSh 330\.00/);
    console.log('PASS invoice/order-form: zone, beyond-CBD, weight, adjustment note, fee once');

    // ---- Checkout: per-vendor selections, wrong/inactive/unknown ----
    reset();
    seedProduct({ _id: 'p1', vendor: 'v1', price: 500, weightKg: 9 });
    seedProduct({ _id: 'p2', vendor: 'v2', vendorStoreName: 'Baraka Shop', price: 500, weightKg: 1, vendorDeliveryFee: 50 });
    seedZone({ id: 'z-cbd', name: 'Nairobi CBD', areas: 'CBD', baseRate: 200, vendorId: null });
    seedZone({ id: 'z-v1', name: 'Westlands', areas: 'Westlands', baseRate: 300, vendorId: 'v1' });
    seedZone({ id: 'z-off', name: 'Off', areas: 'Off', baseRate: 100, vendorId: 'v1', isActive: false });
    const twoItems = [{ product: 'p1', quantity: 1 }, { product: 'p2', quantity: 1 }];
    r = await checkout({
        orderItems: twoItems,
        shippingZoneSelections: [{ vendorId: 'v1', zoneId: 'z-cbd' }],
    });
    assert.strictEqual(r.code, 400, 'every vendor with zones needs a selection');
    assert.strictEqual(r.body.vendorId, 'v2');
    r = await checkout({
        orderItems: twoItems,
        shippingZoneSelections: [
            { vendorId: 'v1', zoneId: 'z-v1' },
            { vendorId: 'v2', zoneId: 'z-v1' },
        ],
    });
    assert.strictEqual(r.code, 400, "another vendor's zone rejected");
    r = await checkout({
        orderItems: twoItems,
        shippingZoneSelections: [
            { vendorId: 'v1', zoneId: 'z-off' },
            { vendorId: 'v2', zoneId: 'z-cbd' },
        ],
    });
    assert.strictEqual(r.code, 400, 'inactive zone rejected');
    r = await checkout({ orderItems: twoItems, shippingZoneId: 'z-missing' });
    assert.strictEqual(r.code, 400, 'unknown zone rejected');
    r = await checkout({
        orderItems: twoItems,
        shippingZoneSelections: [
            { vendorId: 'v1', zoneId: 'z-v1' },
            { vendorId: 'v2', zoneId: 'z-cbd' },
        ],
    });
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    // Zones 300 + 200; excess weight 5kg (10kg total - 5 included)
    // split by weight share, 5kg x KSh5 = 25. Total 525.
    assert.strictEqual(r.body.deliveryFee, 525);
    assert.strictEqual(r.body.deliveryWeightKg, 10);
    assert.strictEqual(r.body.shippingZoneId, null, 'multi-zone order: per-vendor breakdown is truth');
    assert.match(r.body.shippingZoneName, /Westlands; Nairobi CBD/);
    assert.strictEqual(r.body.shippingZoneSelections.length, 2);
    console.log('PASS checkout selections: per-vendor, wrong/inactive/unknown 400, excess weight');

    // Vendor with zones + vendor without: only the zoned vendor selects.
    reset();
    seedProduct({ _id: 'p1', vendor: 'v1', price: 500, weightKg: 2 });
    seedProduct({ _id: 'p2', vendor: 'v2', vendorStoreName: 'Baraka Shop', price: 500, weightKg: 1, vendorDeliveryFee: 50 });
    seedZone({ id: 'z-v1', name: 'Westlands', areas: 'Westlands', baseRate: 300, vendorId: 'v1' });
    r = await checkout({
        orderItems: twoItems,
        shippingZoneSelections: [{ vendorId: 'v1', zoneId: 'z-v1' }],
    });
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.deliveryFee, 350, 'zone 300 + legacy vendor base 50');
    assert.strictEqual(r.body.shippingZoneId, 'z-v1');
    console.log('PASS checkout mixed: zoned vendor selects, other keeps legacy base');

    // resolveShippingZones / snapshot helpers directly.
    const resolved = resolveShippingZones({
        vendors: [{ vendorId: 'v1', storeName: 'Amina Shop' }],
        zones: [{ id: 'z1', name: 'CBD', areas: 'CBD', baseRate: 200, vendorId: null, isActive: true }],
        selections: new Map(),
        singleZoneId: 'z1',
    });
    assert.strictEqual(resolved.ok, true);
    assert.deepStrictEqual(zoneSnapshot([resolved.byVendor.get('v1')]), {
        shippingZoneId: 'z1', shippingZoneName: 'CBD', shippingZoneAreas: 'CBD',
    });

    // ---- Row mappers + schema + routes ----
    const { rowToOrder } = loadModel('src/models/Order.js');
    const orderRow = rowToOrder({
        id: 'o9', is_paid: false, status: 'pending', total_price: '1330',
        items_price: '1000', shipping_price: '330',
        delivery_distance_km: '4', delivery_weight_kg: '3',
        delivery_adjustment_ksh: '50', delivery_adjustment_note: 'gate fee',
        shipping_zone_id: 'z-cbd', shipping_zone_name: 'Nairobi CBD',
        shipping_zone_areas: 'Nairobi CBD',
        delivery_breakdown: [{ vendorId: 'v1', zoneId: 'z-cbd', zoneName: 'Nairobi CBD', zoneAreas: 'Nairobi CBD', zoneFee: 200, minimumAdjustment: 0 }],
    });
    assert.strictEqual(orderRow.shippingZoneId, 'z-cbd');
    assert.strictEqual(orderRow.shippingZone.regions, 'Nairobi CBD');
    assert.strictEqual(orderRow.shippingZoneSelections[0].zoneFee, 200);
    assert.strictEqual(orderRow.deliveryDistanceBeyondCbdKm, 4);
    assert.strictEqual(orderRow.deliveryWeightKg, 3);
    assert.strictEqual(orderRow.deliveryAdjustmentKsh, 50);
    const { rowToZone } = loadModel('src/models/ShippingZone.js');
    const zoneRow = rowToZone({
        id: 'z9', vendor_id: 'v1', name: 'Westlands', areas: 'Westlands',
        base_rate: '300.00', free_above: null, is_active: true,
        vendor_name: 'Amina', vendor_store_name: 'Amina Shop',
    });
    assert.strictEqual(zoneRow.vendorId, 'v1');
    assert.strictEqual(zoneRow.regions, 'Westlands');
    assert.strictEqual(zoneRow.rate, 300);
    assert.strictEqual(zoneRow.vendorStoreName, 'Amina Shop');
    const { rowToProduct } = loadModel('src/models/Product.js');
    assert.strictEqual(rowToProduct({ id: 'x', price: '500', weight_kg: '2.5' }).weightKg, 2.5);
    assert.ok(SHIPPING_ZONE_SCHEMA_SQL.some((x) => /shipping_zones ADD COLUMN IF NOT EXISTS vendor_id/.test(x)));
    assert.ok(SHIPPING_ZONE_SCHEMA_SQL.some((x) => /orders ADD COLUMN IF NOT EXISTS shipping_zone_id/.test(x)));
    const queries = [];
    const fakePool = { query: async (sql) => { queries.push(sql); return { rows: [] }; } };
    await ensureShippingZoneSchema(fakePool);
    await ensureShippingZoneSchema(fakePool);
    assert.strictEqual(queries.length, SHIPPING_ZONE_SCHEMA_SQL.length, 'schema ensure cached per pool');
    const schemaSql = fs.readFileSync(path.join(__dirname, 'src/db/schema.sql'), 'utf8');
    assert.match(schemaSql, /vendor_id UUID REFERENCES users\(id\) ON DELETE CASCADE/);
    assert.match(schemaSql, /'Nairobi CBD', 'Nairobi CBD', 200/);
    assert.match(schemaSql, /weight_kg NUMERIC/);
    const vendorRoutes = fs.readFileSync(path.join(__dirname, 'src/routes/vendorRoutes.js'), 'utf8');
    assert.ok(vendorRoutes.indexOf("'/shipping-zones'") < vendorRoutes.indexOf("'/:id'"),
        'public shipping-zones route precedes /:id');
    assert.match(vendorRoutes, /protect, vendor, getMyShippingZones/);
    assert.match(vendorRoutes, /protect, vendor, createMyShippingZone/);
    console.log('PASS mappers/schema/routes: snapshot, aliases, self-heal, CBD seed');

    console.log('ALL SHIPPING ZONE TESTS PASS');
})().catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
