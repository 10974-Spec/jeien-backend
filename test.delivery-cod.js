// Mock-only tests: no DB, no SMS, no live M-Pesa, no secrets.
// Covers: CORS Idempotency-Key, Daraja IPv6 fallback, vendor delivery
// fees (server-computed per distinct vendor, client shippingPrice
// ignored), Cash on Delivery with 50% deposit STK now + 50% on delivery
// (purpose='deposit' never marks the order paid; legacy purpose='delivery'
// still honoured), 100% upfront for other methods, COD delivery marking
// paid, order form vs invoice, keepAlive no-op without KEEPALIVE_URL.
// Run: node test.delivery-cod.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { Writable } = require('node:stream');

process.env.JWT_SECRET = 'mock-secret';
process.env.MPESA_SHORTCODE = '123456';
process.env.MPESA_PASSKEY = 'mock-passkey';
process.env.API_URL = 'https://example.test';
delete process.env.KEEPALIVE_URL;

// ---------- shared mock state ----------
const state = {};
const reset = () => {
    state.users = []; state.products = new Map(); state.orders = new Map();
    state.settings = new Map(); state.payments = []; state.axiosCalls = [];
    state.seq = 0;
};
reset();

const UserStub = {
    findOne: async (q) => state.users.find((u) =>
        Object.entries(q).every(([k, v]) => u[k] === v)) || null,
    findById: async (id) => state.users.find((u) => String(u._id) === String(id)) || null,
    find: async () => state.users,
    create: async (data) => { const u = { _id: `u${++state.seq}`, ...data }; state.users.push(u); return u; },
    save: async (u) => u,
};
const SettingStub = {
    findOne: async ({ key }) => state.settings.has(key) ? { key, value: state.settings.get(key) } : null,
    find: async () => [],
};
const ProductStub = {
    findById: async (id) => state.products.get(String(id)) || null,
    find: async () => [...state.products.values()],
    create: async (data) => { const p = { _id: `p${++state.seq}`, ...data }; state.products.set(p._id, p); return p; },
    save: async (p) => p,
    countDocuments: async () => 0,
};
const OrderStub = {
    findById: async (id) => state.orders.get(String(id)) || null,
    find: async () => [...state.orders.values()],
    create: async (data) => {
        const o = { _id: `o${++state.seq}`, isPaid: false, status: 'pending', ...data };
        state.orders.set(o._id, o); return o;
    },
    save: async (o) => o,
    updateItemStatus: async () => ({}),
};
const PaymentStub = {
    findOne: async ({ checkoutRequestID }) =>
        state.payments.find((p) => p.checkoutRequestID === checkoutRequestID) || null,
    findByOrder: async (orderId) => state.payments.filter((p) => String(p.order) === String(orderId)),
    create: async (data) => { const p = { _id: `pay${++state.seq}`, ...data }; state.payments.push(p); return p; },
    save: async (p) => p,
    find: async () => state.payments,
};
const stubs = {
    'models/User': UserStub,
    'models/Setting': SettingStub,
    'models/Product': ProductStub,
    'models/Order': OrderStub,
    'models/Payment': PaymentStub,
    'models/Payout': { create: async (d) => d },
    'models/Notification': { create: async () => ({}) },
    'models/ActionLog': { create: async () => ({}), find: async () => [] },
    'config/db': { pool: { query: async () => ({ rows: [] }) } },
    'utils/sms': async () => {},
    'utils/mpesaToken': async () => 'mock-token',
    axios: {
        post: async (url, data, config) => {
            state.axiosCalls.push({ url, data, config });
            return { data: { CheckoutRequestID: `ws_CO_MOCK${++state.seq}`, MerchantRequestID: `m${state.seq}`, ResponseCode: '0' } };
        },
        get: async (url, config) => {
            state.axiosCalls.push({ url, config });
            return { data: { access_token: 'mock-token' } };
        },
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
const auth = require('./src/controllers/authController');
const { createReconciler } = require('./src/utils/paymentReconciliation');
const { createDarajaHttp, describeDarajaError, formatDarajaError } = require('./src/utils/darajaHttp');
const {
    computeDeliveryFee, computeDeliveryQuote, parseDeliveryInput, parseDeliveryFee, isCashOnDelivery, MAX_DELIVERY_FEE,
    codDepositAmount, amountDueNow, balanceDueOnDelivery, paymentPlanFor, applyPaymentToOrder,
    ensureDeliverySchema, DELIVERY_SCHEMA_SQL,
} = require('./src/utils/delivery');
const { startKeepAlive, resolveKeepAliveUrl } = require('./src/utils/keepAlive');
const generateInvoice = require('./src/utils/pdf');
Module._load = originalLoad;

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
const seedProduct = (over = {}) => {
    const p = {
        _id: 'prod1', name: 'Shoes', price: 500, stock: 10, images: ['a.jpg'],
        vendor: 'v1', vendorName: 'Amina', vendorStoreName: 'Amina Shop',
        vendorPhone: '0798765432', vendorDeliveryFee: 200,
        isApproved: true, isActive: true, ...over,
    };
    state.products.set(p._id, p); return p;
};
const seedOrder = (over = {}) => {
    const o = {
        _id: 'ord1', user: { _id: 'buyer1' }, paymentMethod: 'Cash on Delivery',
        totalPrice: 1400, itemsPrice: 1050, shippingPrice: 350, deliveryFee: 350,
        taxPrice: 0, discount: 0, amountPaid: 0, deliveryFeePaid: false,
        isPaid: false, paidAt: null, status: 'pending', paymentStatus: 'PENDING',
        shippingAddress: { town: 'Nairobi', address: 'Kimathi Street', phone: '0712345678' },
        orderItems: [{ _id: 'i1', vendor: 'v1', name: 'Shoes', price: 500, quantity: 1 }],
        ...over,
    };
    state.orders.set(o._id, o); return o;
};
// Load a real model file with a stubbed pool (row mapper tests only).
const loadModel = (rel) => {
    const m = new Module(rel);
    m.filename = path.join(__dirname, rel);
    const src = fs.readFileSync(m.filename, 'utf8');
    const fn = new Function('module', 'exports', 'require', src);
    fn(m, m.exports, (req) => req.endsWith('config/db')
        ? { pool: {} } : Module.createRequire(m.filename)(req));
    return m.exports;
};

(async () => {
    // ---- CORS: Idempotency-Key allowed (frontend preflight) ----
    const serverSrc = fs.readFileSync(path.join(__dirname, 'src/server.js'), 'utf8');
    assert.match(serverSrc, /allowedHeaders:[^\]]*'Idempotency-Key'/,
        'CORS allowedHeaders must include Idempotency-Key');
    console.log('PASS cors: Idempotency-Key in allowedHeaders');

    // ---- KeepAlive: no-op unless KEEPALIVE_URL set, no Render ping ----
    assert.strictEqual(startKeepAlive(), null, 'no KEEPALIVE_URL = no-op');
    assert.strictEqual(resolveKeepAliveUrl({}), null);
    assert.strictEqual(resolveKeepAliveUrl({ KEEPALIVE_URL: 'ftp://x.test' }), null);
    assert.strictEqual(resolveKeepAliveUrl({ KEEPALIVE_URL: 'https://example.test/' }), 'https://example.test/');
    const keepSrc = fs.readFileSync(path.join(__dirname, 'src/utils/keepAlive.js'), 'utf8');
    assert.ok(!/onrender|RENDER_EXTERNAL/.test(keepSrc), 'dead Render ping removed');
    console.log('PASS keepAlive: no-op without KEEPALIVE_URL, Render ping gone');

    // ---- Daraja HTTP: default -> IPv6 -> IPv4, response errors final ----
    {
        const families = [];
        const fake = {
            get: async (url, config) => {
                families.push(config.family);
                assert.ok(config.timeout > 0, 'timeout set on every attempt');
                if (config.family !== 6) {
                    throw Object.assign(new Error(''), { code: 'ENETUNREACH' }); // no response, empty message
                }
                return { data: { access_token: 'tok' } };
            },
            post: async () => { throw new Error('unused'); },
        };
        const http = createDarajaHttp(fake);
        const res = await http.darajaGet('https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials', { headers: {} });
        assert.strictEqual(res.data.access_token, 'tok');
        assert.deepStrictEqual(families, [undefined, 6], 'default fails, IPv6 succeeds');
        console.log('PASS daraja: default -> family 6 fallback on network error');
    }
    {
        let calls = 0;
        const fake = {
            post: async () => {
                calls++;
                throw Object.assign(new Error('Request failed with status code 400'), {
                    response: { status: 400, data: { errorMessage: 'Bad Request - Invalid credentials' } },
                });
            },
            get: async () => { throw new Error('unused'); },
        };
        const http = createDarajaHttp(fake);
        await assert.rejects(() => http.darajaPost('https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest', {}));
        assert.strictEqual(calls, 1, 'Daraja answered: no retry on another family (no double STK)');
        const described = describeDarajaError(Object.assign(new Error(''), { code: 'ETIMEDOUT' }));
        assert.strictEqual(described.status, null);
        assert.match(described.message, /ETIMEDOUT/, 'empty message replaced with code, never blank');
        assert.match(formatDarajaError(new Error('')), /message=network error/);
        console.log('PASS daraja: HTTP response is final; error description never empty');
    }
    {
        const families = [];
        const fake = {
            get: async (url, config) => {
                families.push(config.family);
                throw Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' });
            },
            post: async () => { throw new Error('unused'); },
        };
        const http = createDarajaHttp(fake);
        await assert.rejects(() => http.darajaGet('https://api.safaricom.co.ke/oauth/v1/generate', {}),
            /ENETUNREACH/, 'fail-closed after all families');
        assert.deepStrictEqual(families, [undefined, 6, 4]);
        console.log('PASS daraja: default -> 6 -> 4 then fail-closed');
    }

    // ---- Delivery fee helpers ----
    assert.strictEqual(computeDeliveryFee([200, null, 0], 150), 350, 'vendor fee + flat fallback + explicit 0');
    assert.strictEqual(computeDeliveryFee([], 150), 0);
    assert.strictEqual(computeDeliveryFee([null, null], 0), 0, 'no vendor fee, no flat rate = 0');
    assert.strictEqual(computeDeliveryFee([null], 'not-a-number'), 0);
    assert.deepStrictEqual(parseDeliveryFee('250.5'), { ok: true, value: 250.5 });
    assert.deepStrictEqual(parseDeliveryFee(null), { ok: true, value: null });
    assert.deepStrictEqual(parseDeliveryFee(''), { ok: true, value: null });
    assert.strictEqual(parseDeliveryFee(-1).ok, false);
    assert.strictEqual(parseDeliveryFee(MAX_DELIVERY_FEE + 1).ok, false);
    assert.strictEqual(parseDeliveryFee('abc').ok, false);
    assert.ok(isCashOnDelivery('Cash on Delivery'));
    assert.ok(isCashOnDelivery('cash on delivery'));
    assert.ok(!isCashOnDelivery('M-Pesa'));
    // Schema ensure: applies ALTERs once per pool, fail-soft on error.
    {
        const queries = [];
        const fakePool = { query: async (sql) => { queries.push(sql); return { rows: [] }; } };
        await ensureDeliverySchema(fakePool);
        await ensureDeliverySchema(fakePool);
        assert.strictEqual(queries.length, DELIVERY_SCHEMA_SQL.length, 'ALTERs run once, then cached');
        assert.ok(queries.some((q) => /users ADD COLUMN IF NOT EXISTS delivery_fee/.test(q)));
        assert.ok(queries.some((q) => /payments ADD COLUMN IF NOT EXISTS purpose/.test(q)));
        const badPool = { query: async () => { throw new Error('permission denied'); } };
        await ensureDeliverySchema(badPool); // must resolve, not throw
    }
    // Manual delivery space: base + per-km x distance + per-litre x volume.
    {
        const q = computeDeliveryQuote({
            vendors: [{ vendorId: 'v1', storeName: 'Amina Shop', baseFee: 100, feePerKm: 20, feePerLitre: 5, volumeLitres: 40, quantity: 2 }],
            distanceKm: 10, manualVolumeLitres: 999,
            fallback: { baseFee: 150, feePerKm: 30, feePerLitre: 9 },
        });
        assert.strictEqual(q.total, 500, '100 base + 20x10km + 5x40L product volume (manual ignored)');
        assert.strictEqual(q.volumeLitres, 40);
        assert.strictEqual(q.breakdown[0].distanceFee, 200);
        assert.strictEqual(q.breakdown[0].volumeFee, 200);
        const manual = computeDeliveryQuote({
            vendors: [
                { vendorId: 'v1', baseFee: null, feePerKm: null, feePerLitre: null, volumeLitres: 0, quantity: 3 },
                { vendorId: 'v2', baseFee: 0, feePerKm: 10, feePerLitre: 2, volumeLitres: 0, quantity: 1 },
            ],
            distanceKm: 5, manualVolumeLitres: 40,
            fallback: { baseFee: 150, feePerKm: 30, feePerLitre: 9 },
        });
        // v1 fallback: 150 + 30x5 + 9x30L share = 570; v2: 0 + 10x5 + 2x10L = 70.
        assert.strictEqual(manual.total, 640, 'admin fallback rates + manual volume split by quantity');
        assert.deepStrictEqual(parseDeliveryInput({ deliveryDistanceKm: '12.5', deliveryVolumeLitres: 30 }),
            { ok: true, distanceKm: 12.5, distanceBeyondCbdKm: 12.5, manualVolumeLitres: 30,
              manualWeightKg: 0, adjustmentKsh: 0, adjustmentNote: null });
        assert.strictEqual(parseDeliveryInput({ deliveryDistanceKm: -1 }).ok, false);
        assert.strictEqual(parseDeliveryInput({ deliveryVolumeLitres: 'abc' }).ok, false);
        assert.ok(DELIVERY_SCHEMA_SQL.some((x) => /delivery_fee_per_km/.test(x)));
        assert.ok(DELIVERY_SCHEMA_SQL.some((x) => /products ADD COLUMN IF NOT EXISTS volume_litres/.test(x)));
        assert.ok(DELIVERY_SCHEMA_SQL.some((x) => /delivery_breakdown/.test(x)));
    }
    console.log('PASS delivery helpers: fee calc, validation, COD detection, schema ensure');
    console.log('PASS manual delivery quote: base + distance + volume, fallback, manual volume');

    // ---- Order creation: distinct-vendor fee, client shippingPrice ignored ----
    reset();
    seedProduct({ _id: 'p1', price: 500, vendor: 'v1', vendorDeliveryFee: 200 });
    seedProduct({ _id: 'p2', price: 100, vendor: 'v1', vendorDeliveryFee: 200 }); // same vendor: fee once
    seedProduct({ _id: 'p3', price: 300, vendor: 'v2', vendorDeliveryFee: null }); // flat fallback
    seedProduct({ _id: 'p4', price: 50, vendor: 'v3', vendorDeliveryFee: 0 });     // vendor charges 0
    state.settings.set('flat_rate_shipping_fee', 150);
    let r = await call(orders.addOrderItems, {
        user: { _id: 'buyer1', role: 'user' },
        body: {
            buyerAgreementAccepted: true, paymentMethod: 'Cash on Delivery',
            orderItems: [
                { product: 'p1', quantity: 1 }, { product: 'p2', quantity: 2 },
                { product: 'p3', quantity: 1 }, { product: 'p4', quantity: 1 },
            ],
            shippingPrice: 9999, totalPrice: 1,
            shippingAddress: { town: 'Nairobi', address: 'Kimathi Street' },
        },
    });
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.itemsPrice, 1050);
    assert.strictEqual(r.body.deliveryFee, 350, '200 (v1 once) + 150 flat (v2) + 0 (v3); client 9999 ignored');
    assert.strictEqual(r.body.shippingPrice, 350);
    assert.strictEqual(r.body.totalPrice, 1400);
    assert.strictEqual(r.body.amountPaid, 0);
    assert.strictEqual(r.body.balanceDue, 1400);
    assert.strictEqual(r.body.deliveryFeePaid, false);
    let codOrder = state.orders.get(r.body._id);
    console.log('PASS order create: distinct-vendor delivery fee server-computed');

    // ---- Order creation with manual distance/volume delivery space ----
    reset();
    seedProduct({ _id: 'pd1', price: 1000, vendor: 'v1', vendorDeliveryFee: 100, vendorDeliveryFeePerKm: 20, vendorDeliveryFeePerLitre: 5, volumeLitres: 20 });
    r = await call(orders.addOrderItems, {
        user: { _id: 'buyer1', role: 'user' },
        body: {
            buyerAgreementAccepted: true, paymentMethod: 'Cash on Delivery',
            orderItems: [{ product: 'pd1', quantity: 2 }],
            deliveryDistanceKm: 10, deliveryVolumeLitres: 999, shippingPrice: 1,
            shippingAddress: { town: 'Kakamega', address: 'Mumias Road' },
        },
    });
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.deliveryFee, 500, '100 + 20x10km + 5x(20Lx2); client fee ignored');
    assert.strictEqual(r.body.deliveryDistanceKm, 10);
    assert.strictEqual(r.body.deliveryVolumeLitres, 40);
    assert.strictEqual(r.body.deliveryBreakdown[0].fee, 500);
    assert.strictEqual(r.body.totalPrice, 2500);
    r = await call(orders.addOrderItems, {
        user: { _id: 'buyer1', role: 'user' },
        body: {
            buyerAgreementAccepted: true, paymentMethod: 'Cash on Delivery',
            orderItems: [{ product: 'pd1', quantity: 1 }],
            deliveryDistanceKm: -3,
            shippingAddress: { town: 'Kakamega', address: 'Mumias Road' },
        },
    });
    assert.strictEqual(r.code, 400, 'negative distance rejected');
    // Restore the COD order the STK tests below operate on.
    reset();
    seedProduct({ _id: 'p1', price: 500, vendor: 'v1', vendorDeliveryFee: 200 });
    seedProduct({ _id: 'p2', price: 100, vendor: 'v1', vendorDeliveryFee: 200 });
    seedProduct({ _id: 'p3', price: 300, vendor: 'v2', vendorDeliveryFee: null });
    seedProduct({ _id: 'p4', price: 50, vendor: 'v3', vendorDeliveryFee: 0 });
    state.settings.set('flat_rate_shipping_fee', 150);
    r = await call(orders.addOrderItems, {
        user: { _id: 'buyer1', role: 'user' },
        body: {
            buyerAgreementAccepted: true, paymentMethod: 'Cash on Delivery',
            orderItems: [
                { product: 'p1', quantity: 1 }, { product: 'p2', quantity: 2 },
                { product: 'p3', quantity: 1 }, { product: 'p4', quantity: 1 },
            ],
            shippingPrice: 9999, totalPrice: 1,
            shippingAddress: { town: 'Nairobi', address: 'Kimathi Street' },
        },
    });
    assert.strictEqual(r.code, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.deliveryFee, 350);
    assert.strictEqual(r.body.totalPrice, 1400, 'items 1050 + delivery 350; client total 1 ignored');
    assert.strictEqual(r.body.paymentPlan, 'cod-50-50');
    assert.strictEqual(r.body.depositPercent, 50);
    assert.strictEqual(r.body.depositAmount, 700, '50% of server total');
    assert.strictEqual(r.body.amountDueNow, 700);
    assert.strictEqual(r.body.balanceDueOnDelivery, 700, 'other 50% on delivery');
    assert.strictEqual(r.body.depositPaid, false);
    codOrder = state.orders.get(r.body._id);
    console.log('PASS order create manual delivery: distance/volume fee, breakdown stored, invalid rejected');

    // ---- STK push: COD charges the 50% deposit, purpose=deposit ----
    r = await call(payments.initiateStkPush, {
        user: { _id: 'buyer1', role: 'user' },
        body: { orderId: codOrder._id, phoneNumber: '0712345678', amount: 1 },
    });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(state.axiosCalls.at(-1).data.Amount, 700, 'COD STK = 50% of 1400, client amount 1 ignored');
    assert.strictEqual(r.body.purpose, 'deposit');
    assert.strictEqual(r.body.depositAmount, 700);
    assert.strictEqual(r.body.balanceDue, 700);
    assert.strictEqual(r.body.balanceDueOnDelivery, 700);
    const deliveryPayment = state.payments.at(-1);
    assert.strictEqual(deliveryPayment.purpose, 'deposit');
    assert.strictEqual(deliveryPayment.amount, 700);
    console.log('PASS stkpush COD: amount = 50% deposit, purpose=deposit');

    // COD with no delivery fee still pays the 50% deposit of the total.
    seedOrder({ _id: 'cod-free-fee', totalPrice: 500, itemsPrice: 500, shippingPrice: 0, deliveryFee: 0 });
    r = await call(payments.initiateStkPush, {
        user: { _id: 'buyer1', role: 'user' },
        body: { orderId: 'cod-free-fee', phoneNumber: '0712345678', amount: 500, depositAmount: 1 },
    });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(state.axiosCalls.at(-1).data.Amount, 250, 'zero-fee COD deposit = 50% of 500');
    assert.strictEqual(r.body.purpose, 'deposit');
    console.log('PASS stkpush COD zero fee: 50% deposit still charged');

    // Full M-Pesa: total, purpose=full.
    seedOrder({ _id: 'full1', paymentMethod: 'M-Pesa', totalPrice: 1100.5, itemsPrice: 1000.5, shippingPrice: 100, deliveryFee: 100 });
    r = await call(payments.initiateStkPush, {
        user: { _id: 'buyer1', role: 'user' },
        body: { orderId: 'full1', phoneNumber: '0712345678' },
    });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(state.axiosCalls.at(-1).data.Amount, 1101, 'full STK = ceil(total)');
    assert.strictEqual(state.payments.at(-1).purpose, 'full');
    assert.strictEqual(r.body.paymentPlan, 'upfront-100');
    assert.strictEqual(r.body.depositPercent, 100);
    assert.strictEqual(r.body.amountDueNow, 1100.5, '100% upfront');
    assert.strictEqual(r.body.balanceDueOnDelivery, 0);
    console.log('PASS stkpush full: 100% upfront, purpose=full');

    // ---- Callback: deposit payment does NOT mark order paid ----
    const callback = (payment, amount, receipt = 'TKBDELIV1') => call(payments.mpesaCallback, {
        body: { Body: { stkCallback: {
            MerchantRequestID: payment.merchantRequestID,
            CheckoutRequestID: payment.checkoutRequestID,
            ResultCode: 0, ResultDesc: 'ok',
            CallbackMetadata: { Item: [
                { Name: 'Amount', Value: amount },
                { Name: 'MpesaReceiptNumber', Value: receipt },
                { Name: 'PhoneNumber', Value: 254712345678 },
            ] },
        } } },
    });
    r = await callback(deliveryPayment, 700);
    assert.strictEqual(r.code, 200);
    assert.strictEqual(deliveryPayment.status, 'completed');
    assert.strictEqual(codOrder.isPaid, false, 'deposit payment must not mark order paid');
    assert.strictEqual(codOrder.depositPaid, true);
    assert.strictEqual(codOrder.amountPaid, 700);
    assert.strictEqual(codOrder.balanceDue, 700, 'remaining 50% due on delivery');
    assert.strictEqual(codOrder.paymentStatus, 'DEPOSIT_PAID');
    assert.strictEqual(codOrder.status, 'pending');
    // Duplicate callback: no double-count.
    r = await callback(deliveryPayment, 700);
    assert.strictEqual(r.body.result, 'already_processed');
    assert.strictEqual(codOrder.amountPaid, 700, 'duplicate callback does not double-count');
    assert.strictEqual(codOrder.isPaid, false);
    // Payment status reflects DEPOSIT_PAID + balance.
    r = await call(payments.getPaymentStatus, {
        user: { _id: 'buyer1', role: 'user' }, params: { orderId: codOrder._id },
    });
    assert.strictEqual(r.body.paymentStatus, 'DEPOSIT_PAID');
    assert.strictEqual(r.body.balanceDue, 700);
    assert.strictEqual(r.body.depositAmount, 700);
    assert.strictEqual(r.body.depositPaid, true);
    assert.strictEqual(r.body.amountDueNow, 0);
    assert.strictEqual(r.body.balanceDueOnDelivery, 700);
    assert.strictEqual(r.body.deliveryFee, 350);
    assert.strictEqual(r.body.latestPayment.purpose, 'deposit');
    // Second deposit STK after deposit paid: refused.
    r = await call(payments.initiateStkPush, {
        user: { _id: 'buyer1', role: 'user' },
        body: { orderId: codOrder._id, phoneNumber: '0712345678' },
    });
    assert.strictEqual(r.code, 400);
    assert.match(r.body.message, /50% deposit already paid/);
    console.log('PASS callback deposit: DEPOSIT_PAID, 50% balance due, no double-count');

    // Amount mismatch on a deposit payment settles nothing.
    const mismatchOrder = seedOrder({ _id: 'cod-mismatch' });
    const mismatchPayment = { _id: 'pay-mis', order: 'cod-mismatch', amount: 700, purpose: 'deposit', status: 'pending', checkoutRequestID: 'ws_MIS', merchantRequestID: 'm-mis', phoneNumber: '254712345678' };
    state.payments.push(mismatchPayment);
    r = await callback(mismatchPayment, 100);
    assert.strictEqual(r.body.result, 'amount_mismatch');
    assert.ok(!mismatchOrder.depositPaid);
    assert.strictEqual(mismatchOrder.amountPaid, 0);
    assert.strictEqual(mismatchOrder.isPaid, false);
    console.log('PASS callback deposit amount mismatch: nothing settled');

    // ---- Delivered: COD deposit-paid marks paid; guards hold ----
    r = await call(orders.updateOrderToDelivered, {
        user: { _id: 'adm', role: 'admin' }, params: { id: codOrder._id },
    });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(codOrder.status, 'delivered');
    assert.strictEqual(codOrder.isPaid, true, 'remaining 50% collected on delivery');
    assert.strictEqual(codOrder.amountPaid, 1400);
    assert.strictEqual(codOrder.balanceDue, 0);
    assert.ok(codOrder.paidAt);
    seedOrder({ _id: 'cod-unpaid-deposit' }); // 50% deposit 700, not paid
    r = await call(orders.updateOrderToDelivered, { user: { _id: 'adm', role: 'admin' }, params: { id: 'cod-unpaid-deposit' } });
    assert.strictEqual(r.code, 400);
    assert.match(r.body.message, /50% deposit of KSh 700 has not been paid/);
    // Zero delivery fee no longer waives the deposit.
    const codZero = seedOrder({ _id: 'cod-zero', totalPrice: 500, itemsPrice: 500, shippingPrice: 0, deliveryFee: 0 });
    r = await call(orders.updateOrderToDelivered, { user: { _id: 'adm', role: 'admin' }, params: { id: 'cod-zero' } });
    assert.strictEqual(r.code, 400, 'COD zero-fee still needs its 50% deposit');
    codZero.amountPaid = 250; codZero.depositPaid = true;
    r = await call(orders.updateOrderToDelivered, { user: { _id: 'adm', role: 'admin' }, params: { id: 'cod-zero' } });
    assert.strictEqual(r.code, 200, 'COD deposit-paid can be delivered');
    assert.strictEqual(codZero.isPaid, true);
    assert.strictEqual(codZero.amountPaid, 500);
    // Legacy order placed under delivery-fee-only COD: fee paid, deliverable.
    const codLegacy = seedOrder({ _id: 'cod-legacy', amountPaid: 350, deliveryFeePaid: true });
    r = await call(orders.updateOrderToDelivered, { user: { _id: 'adm', role: 'admin' }, params: { id: 'cod-legacy' } });
    assert.strictEqual(r.code, 200, 'legacy delivery-fee-paid COD can be delivered');
    assert.strictEqual(codLegacy.amountPaid, 1400);
    seedOrder({ _id: 'mpesa-unpaid', paymentMethod: 'M-Pesa' });
    r = await call(orders.updateOrderToDelivered, { user: { _id: 'adm', role: 'admin' }, params: { id: 'mpesa-unpaid' } });
    assert.strictEqual(r.code, 400, 'non-COD still requires payment');
    console.log('PASS delivered: COD deposit-paid/legacy marks paid, guards hold');

    // ---- Order form vs invoice ----
    seedOrder({
        _id: 'ord-form', amountPaid: 700, depositPaid: true,
        paymentStatus: 'DEPOSIT_PAID', balanceDue: 700,
        guestPhone: '+254712345678',
        orderItems: [{ _id: 'i1', vendor: 'v1', name: 'Shoes', price: 500, quantity: 1, vendorName: 'Amina', vendorPhone: '0798765432' }],
    });
    r = await call(orders.getOrderForm, {
        user: { _id: 'buyer1', role: 'user' }, params: { id: 'ord-form' }, query: { format: 'json' },
    });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.documentType, 'ORDER_FORM');
    assert.strictEqual(r.body.amountPaidUpfront, 700);
    assert.strictEqual(r.body.depositAmount, 700);
    assert.strictEqual(r.body.depositPaid, true);
    assert.strictEqual(r.body.amountDueNow, 0);
    assert.strictEqual(r.body.balanceDueOnDelivery, 700, 'remaining 50%');
    assert.strictEqual(r.body.deliveryFee, 350);
    assert.strictEqual(r.body.deliveryAddress.town, 'Nairobi');
    assert.ok(r.body.sellerContact.length >= 1, 'order form carries seller contact');
    r = await call(orders.getOrderInvoice, {
        user: { _id: 'buyer1', role: 'user' }, params: { id: 'ord-form' }, query: { format: 'json' },
    });
    assert.strictEqual(r.body.documentType, 'INVOICE');
    assert.strictEqual(r.body.itemsPrice, 1050);
    assert.strictEqual(r.body.shippingPrice, 350);
    assert.strictEqual(r.body.deliveryFee, 350);
    assert.strictEqual(r.body.amountPaid, 700);
    assert.strictEqual(r.body.balanceDue, 700);
    assert.strictEqual(r.body.depositAmount, 700);
    assert.strictEqual(r.body.depositPercent, 50);
    assert.strictEqual(r.body.balanceDueOnDelivery, 700);
    assert.strictEqual(r.body.paymentStatus, 'DEPOSIT_PAID');
    const formOrder = state.orders.get('ord-form');
    const formLines = generateInvoice.documentLines(formOrder, 'order-form').join('\n');
    const invoiceLines = generateInvoice.documentLines(formOrder, 'invoice').join('\n');
    assert.match(formLines, /ORDER FORM/);
    assert.match(formLines, /Delivery fee: KSh 350\.00/);
    assert.match(formLines, /50% deposit due now: KSh 700\.00/);
    assert.match(formLines, /50% balance due on delivery: KSh 700\.00/);
    assert.match(formLines, /Amount paid upfront: KSh 700\.00/);
    assert.match(formLines, /Balance due on delivery: KSh 700\.00/);
    assert.match(formLines, /Cash on Delivery: 50% deposit paid/);
    assert.match(formLines, /Deliver To:/);
    assert.match(invoiceLines, /^Invoice$/m);
    assert.match(invoiceLines, /Subtotal: KSh 1050\.00/);
    assert.match(invoiceLines, /Delivery fee: KSh 350\.00/);
    assert.match(invoiceLines, /Total: KSh 1400\.00/);
    assert.match(invoiceLines, /50% deposit due now: KSh 700\.00/);
    assert.match(invoiceLines, /Amount paid: KSh 700\.00/);
    assert.match(invoiceLines, /Balance Due: KSh 700\.00/);
    assert.match(invoiceLines, /Payment Status: DEPOSIT_PAID/);
    assert.ok(!/FREE/i.test(formLines + invoiceLines), 'never FREE delivery wording');
    assert.ok(!invoiceLines.includes('ORDER FORM'), 'invoice is not the order form');
    // Order-form PDF renders.
    const chunks = [];
    const sink = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
    sink.setHeader = () => {};
    generateInvoice.generateOrderForm(formOrder, sink);
    await new Promise((resolve) => sink.on('finish', resolve));
    assert.strictEqual(Buffer.concat(chunks).subarray(0, 4).toString(), '%PDF');
    console.log('PASS order form vs invoice: JSON + PDF wording distinct, no FREE');

    // ---- Reconciliation: deposit payments never mark order PAID ----
    const NOW = new Date('2026-12-16T10:00:00Z').getTime();
    const makeDeps = (payList, queryResult) => ({
        Payment: { findByOrder: async () => payList, save: async (p) => p },
        Order: { save: async (o) => o },
        queryStkPush: async () => queryResult,
        now: () => NOW,
    });
    {
        const order = seedOrder({ _id: 'rec1' });
        const pay = { _id: 'rp1', order: 'rec1', status: 'completed', purpose: 'deposit', amount: 700, checkoutRequestID: 'ws_R1', createdAt: new Date(NOW - 600000).toISOString(), transactionDate: new Date(NOW - 540000).toISOString() };
        await createReconciler(makeDeps([pay], { ResultCode: '0' })).reconcileOrder(order);
        assert.strictEqual(order.isPaid, false, 'completed deposit payment != order paid');
        assert.strictEqual(order.depositPaid, true);
        assert.strictEqual(order.amountPaid, 700);
        assert.strictEqual(order.balanceDue, 700);
        assert.strictEqual(order.paymentStatus, 'DEPOSIT_PAID');
    }
    {
        const order = seedOrder({ _id: 'rec2' });
        const pay = { _id: 'rp2', order: 'rec2', status: 'pending', purpose: 'deposit', amount: 700, checkoutRequestID: 'ws_R2', createdAt: new Date(NOW - 600000).toISOString() };
        await createReconciler(makeDeps([pay], { ResultCode: '0', ResultDesc: 'ok' })).reconcileOrder(order);
        assert.strictEqual(pay.status, 'completed');
        assert.strictEqual(order.isPaid, false, 'STK-query deposit success != order paid');
        assert.strictEqual(order.depositPaid, true);
        assert.strictEqual(order.paymentStatus, 'DEPOSIT_PAID');
    }
    {
        const order = seedOrder({ _id: 'rec3' });
        const pay = { _id: 'rp3', order: 'rec3', status: 'completed', purpose: 'deposit', amount: 100, checkoutRequestID: 'ws_R3', createdAt: new Date(NOW - 600000).toISOString() };
        await createReconciler(makeDeps([pay], { ResultCode: '0' })).reconcileOrder(order);
        assert.ok(!order.depositPaid, 'underpaid deposit does not reconcile');
        assert.strictEqual(order.amountPaid, 0);
        assert.strictEqual(order.isPaid, false);
    }
    {
        // Legacy delivery-fee payment still reconciles as DELIVERY_PAID
        // and counts toward the deposit (top-up due = 700 - 350).
        const order = seedOrder({ _id: 'rec4' });
        const pay = { _id: 'rp4', order: 'rec4', status: 'completed', purpose: 'delivery', amount: 350, checkoutRequestID: 'ws_R4', createdAt: new Date(NOW - 600000).toISOString(), transactionDate: new Date(NOW - 540000).toISOString() };
        await createReconciler(makeDeps([pay], { ResultCode: '0' })).reconcileOrder(order);
        assert.strictEqual(order.isPaid, false);
        assert.strictEqual(order.deliveryFeePaid, true);
        assert.strictEqual(order.paymentStatus, 'DELIVERY_PAID');
        assert.strictEqual(amountDueNow(order), 350, 'legacy fee counts toward 50% deposit');
    }
    console.log('PASS reconciliation: deposit marks DEPOSIT_PAID only, legacy delivery honoured');

    // ---- COD 50/50 arithmetic: odd totals, legacy top-up, schema ----
    assert.strictEqual(codDepositAmount(1400), 700);
    assert.strictEqual(codDepositAmount(999), 499.5);
    assert.strictEqual(codDepositAmount(1100.51), 550.26, 'exact half, round2');
    assert.strictEqual(balanceDueOnDelivery({ paymentMethod: 'Cash on Delivery', totalPrice: 1100.51, amountPaid: 0 }), 550.25);
    assert.strictEqual(amountDueNow({ paymentMethod: 'M-Pesa', totalPrice: 1100.51, amountPaid: 0 }), 1100.51, 'upfront = 100%');
    assert.strictEqual(paymentPlanFor({ paymentMethod: 'M-Pesa', totalPrice: 500, amountPaid: 0 }).paymentPlan, 'upfront-100');
    assert.ok(DELIVERY_SCHEMA_SQL.some((x) => /orders ADD COLUMN IF NOT EXISTS deposit_paid/.test(x)));
    assert.ok(DELIVERY_SCHEMA_SQL.some((x) => /orders ADD COLUMN IF NOT EXISTS deposit_amount/.test(x)));
    // Legacy fee paid (350 of 1400): next STK charges only the top-up to
    // the 50% deposit (700 - 350), purpose=deposit.
    seedOrder({ _id: 'cod-topup', amountPaid: 350, deliveryFeePaid: true, paymentStatus: 'DELIVERY_PAID' });
    r = await call(payments.initiateStkPush, {
        user: { _id: 'buyer1', role: 'user' },
        body: { orderId: 'cod-topup', phoneNumber: '0712345678', amount: 1400 },
    });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(state.axiosCalls.at(-1).data.Amount, 350, 'top-up to 50% deposit only');
    assert.strictEqual(r.body.purpose, 'deposit');
    assert.strictEqual(r.body.amountDueNow, 350);
    assert.strictEqual(r.body.balanceDueOnDelivery, 700);
    const topupOrder = state.orders.get('cod-topup');
    applyPaymentToOrder(topupOrder, state.payments.at(-1), 350);
    assert.strictEqual(topupOrder.amountPaid, 700);
    assert.strictEqual(topupOrder.depositPaid, true);
    assert.strictEqual(topupOrder.paymentStatus, 'DEPOSIT_PAID');
    assert.strictEqual(topupOrder.balanceDue, 700);
    console.log('PASS COD 50/50 arithmetic: odd totals, legacy top-up, deposit schema');

    // ---- Vendor sets own delivery fee via profile update ----
    reset();
    state.users.push({ _id: 'v1', role: 'vendor', name: 'Amina', phone: '+254798765432', deliveryFee: null });
    state.users.push({ _id: 'buyer1', role: 'user', name: 'Buyer', phone: '+254712345678', deliveryFee: null });
    r = await call(auth.updateProfile, { user: { _id: 'v1' }, body: { deliveryFee: 250 } });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.deliveryFee, 250);
    assert.strictEqual(state.users[0].deliveryFee, 250);
    r = await call(auth.updateProfile, { user: { _id: 'v1' }, body: { deliveryFee: -5 } });
    assert.strictEqual(r.code, 400, 'negative fee rejected');
    r = await call(auth.updateProfile, { user: { _id: 'v1' }, body: { deliveryFee: MAX_DELIVERY_FEE + 1 } });
    assert.strictEqual(r.code, 400, 'over-cap fee rejected');
    r = await call(auth.updateProfile, { user: { _id: 'v1' }, body: { deliveryFee: null } });
    assert.strictEqual(r.code, 200);
    assert.strictEqual(r.body.deliveryFee, null, 'null clears fee (flat-rate fallback)');
    r = await call(auth.updateProfile, { user: { _id: 'buyer1' }, body: { deliveryFee: 100 } });
    assert.strictEqual(r.code, 200);
    assert.strictEqual(state.users[1].deliveryFee, null, 'non-vendor fee not applied');
    console.log('PASS vendor profile: deliveryFee set/validate/clear');

    // ---- Row mappers: old rows + COD rows ----
    const { rowToOrder } = loadModel('src/models/Order.js');
    let row = rowToOrder({ id: '1', is_paid: false, status: 'pending', total_price: '1100' });
    assert.strictEqual(row.shippingPrice, 0, 'old row shipping defaults 0');
    assert.strictEqual(row.itemsPrice, 1100, 'old row itemsPrice falls back to total - shipping');
    assert.strictEqual(row.amountPaid, 0);
    assert.strictEqual(row.balanceDue, 1100);
    assert.strictEqual(row.paymentStatus, 'PENDING');
    row = rowToOrder({
        id: '2', is_paid: false, status: 'pending', total_price: '1400',
        items_price: '1050', shipping_price: '350', tax_price: '0', discount: '0',
        amount_paid: '350', delivery_fee_paid: true, payment_method: 'Cash on Delivery',
    });
    assert.strictEqual(row.deliveryFee, 350);
    assert.strictEqual(row.amountPaid, 350);
    assert.strictEqual(row.balanceDue, 1050);
    assert.strictEqual(row.deliveryFeePaid, true);
    assert.strictEqual(row.paymentStatus, 'DELIVERY_PAID', 'legacy fee-only row');
    assert.strictEqual(row.depositAmount, 700);
    assert.strictEqual(row.amountDueNow, 350, 'deposit top-up still due');
    assert.strictEqual(row.balanceDueOnDelivery, 700);
    row = rowToOrder({
        id: '2b', is_paid: false, status: 'pending', total_price: '1400',
        items_price: '1050', shipping_price: '350',
        amount_paid: '700', deposit_paid: true, payment_method: 'Cash on Delivery',
    });
    assert.strictEqual(row.depositPaid, true);
    assert.strictEqual(row.amountDueNow, 0);
    assert.strictEqual(row.balanceDueOnDelivery, 700);
    assert.strictEqual(row.paymentStatus, 'DEPOSIT_PAID');
    row = rowToOrder({ id: '3', is_paid: true, status: 'paid', total_price: '1100', amount_paid: null });
    assert.strictEqual(row.amountPaid, 1100, 'old paid row amountPaid = total');
    assert.strictEqual(row.balanceDue, 0);
    assert.strictEqual(row.paymentStatus, 'PAID');
    const { rowToPayment } = loadModel('src/models/Payment.js');
    assert.strictEqual(rowToPayment({ id: 'p', amount: '350', purpose: 'delivery' }).purpose, 'delivery');
    assert.strictEqual(rowToPayment({ id: 'p', amount: '700', purpose: 'deposit' }).purpose, 'deposit');
    assert.strictEqual(rowToPayment({ id: 'p', amount: '350' }).purpose, 'full', 'old payments default full');
    const { rowToUser } = loadModel('src/models/User.js');
    assert.strictEqual(rowToUser({ id: 'u', delivery_fee: '250.00' }).deliveryFee, 250);
    assert.strictEqual(rowToUser({ id: 'u', delivery_fee: null }).deliveryFee, null);
    const { rowToProduct } = loadModel('src/models/Product.js');
    assert.strictEqual(rowToProduct({ id: 'x', price: '500', vendor_delivery_fee: '200' }).vendorDeliveryFee, 200);
    assert.strictEqual(rowToProduct({ id: 'x', price: '500', vendor_delivery_fee: null }).vendorDeliveryFee, null);
    console.log('PASS row mappers: money fields, purpose, deliveryFee');

    console.log('ALL DELIVERY/COD TESTS PASS');
})().catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
