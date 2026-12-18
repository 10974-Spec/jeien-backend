const { pool } = require('../config/db');
const { ensureGuestSchema } = require('../utils/guestCheckout');
const { ensureAgreementSchema } = require('../utils/agreements');
const { ensureDeliverySchema, round2, isCashOnDelivery, isImportOrder, importModeOf, codDepositAmount, depositCovered, paymentPlanFor, paymentStatusFor } = require('../utils/delivery');
const { ensureShippingZoneSchema, orderShippingZone, selectionsFromBreakdown } = require('../utils/shippingZones');

const rowToOrder = (row) => {
    if (!row) return null;
    // Money breakdown. Old rows predate these columns: shipping defaults
    // to 0 and itemsPrice falls back to total - shipping.
    const totalPrice = parseFloat(row.total_price || 0);
    const shippingPrice = row.shipping_price === null || row.shipping_price === undefined
        ? 0 : parseFloat(row.shipping_price || 0);
    const itemsPrice = row.items_price === null || row.items_price === undefined
        ? round2(Math.max(0, totalPrice - shippingPrice)) : parseFloat(row.items_price || 0);
    const isPaid = Boolean(row.is_paid);
    let amountPaid = parseFloat(row.amount_paid || 0);
    if (!Number.isFinite(amountPaid) || amountPaid < 0) amountPaid = 0;
    if (isPaid && totalPrice > amountPaid) amountPaid = totalPrice;
    const deliveryFeePaid = Boolean(row.delivery_fee_paid) || isPaid;
    const cod = isCashOnDelivery(row.payment_method);
    const imp = isImportOrder({ paymentMethod: row.payment_method, importMode: row.import_mode, fulfilmentType: row.fulfilment_type });
    const importMode = imp ? importModeOf({ paymentMethod: row.payment_method, importMode: row.import_mode }) : null;
    const importStatus = imp ? (['deposit_pending','deposit_paid'].includes(String(row.import_status || '')) && !isPaid ? 'payment_pending' : (row.import_status || (importMode==='confirm-first' ? 'quote_pending' : 'payment_pending'))) : null;
    const depositAmount = cod ? codDepositAmount(totalPrice) : 0;
    const depositPaid = isPaid || Boolean(row.deposit_paid)
        || (cod && depositAmount > 0 && amountPaid + 0.01 >= depositAmount);
    const paymentStatus = paymentStatusFor({
        isPaid, paymentMethod: row.payment_method, totalPrice,
        amountPaid, deliveryFeePaid, depositPaid, importMode, importStatus,
        fulfilmentType: row.fulfilment_type,
    });
    return {
        _id: row.id, id: row.id,
        user: row.user_id,
        orderItems: [],
        shippingAddress: row.shipping_address || {},
        paymentMethod: row.payment_method,
        paymentResult: row.payment_result || {},
        totalPrice,
        itemsPrice,
        shippingPrice,
        deliveryFee: shippingPrice,
        taxPrice: parseFloat(row.tax_price || 0),
        discount: parseFloat(row.discount || 0),
        amountPaid: round2(amountPaid),
        balanceDue: isPaid ? 0 : round2(Math.max(0, totalPrice - amountPaid)),
        deliveryFeePaid,
        deliveryPaidAt: row.delivery_paid_at || null,
        // COD 50/50 plan, recomputed from the stored total every read.
        ...paymentPlanFor({
            paymentMethod: row.payment_method, totalPrice, amountPaid,
            isPaid, depositPaid, depositPaidAt: row.deposit_paid_at || null,
            importMode, importStatus, fulfilmentType: row.fulfilment_type,
            importQuoteTotal: row.import_quote_total, importEta: row.import_eta,
            importQuoteNote: row.import_quote_note,
            importQuoteConfirmedAt: row.import_quote_confirmed_at,
        }),
        fulfilmentType: imp ? 'import' : (row.fulfilment_type || 'local'),
        importMode, importStatus,
        importQuoteTotal: row.import_quote_total === null || row.import_quote_total === undefined ? null : parseFloat(row.import_quote_total),
        importEta: row.import_eta || null,
        importQuoteNote: row.import_quote_note || null,
        importQuoteConfirmedAt: row.import_quote_confirmed_at || null,
        // delivery_distance_km stores km beyond Nairobi CBD.
        deliveryDistanceKm: parseFloat(row.delivery_distance_km || 0),
        deliveryDistanceBeyondCbdKm: parseFloat(row.delivery_distance_km || 0),
        deliveryVolumeLitres: parseFloat(row.delivery_volume_litres || 0),
        deliveryWeightKg: parseFloat(row.delivery_weight_kg || 0),
        deliveryAdjustmentKsh: parseFloat(row.delivery_adjustment_ksh || 0),
        deliveryAdjustmentNote: row.delivery_adjustment_note || null,
        deliveryMinimumFee: 200,
        deliveryMinimumAdjustment: (Array.isArray(row.delivery_breakdown)
            ? row.delivery_breakdown : [])
            .reduce((sum, b) => sum + (Number(b?.minimumAdjustment) || 0), 0),
        deliveryBreakdown: Array.isArray(row.delivery_breakdown) ? row.delivery_breakdown : [],
        // Shipping-zone snapshot (name/areas survive zone deletion).
        shippingZoneId: row.shipping_zone_id || null,
        shippingZoneName: row.shipping_zone_name || null,
        shippingZoneAreas: row.shipping_zone_areas || null,
        shippingZoneRegions: row.shipping_zone_areas || null,
        shippingZone: orderShippingZone({
            shippingZoneId: row.shipping_zone_id || null,
            shippingZoneName: row.shipping_zone_name || null,
            shippingZoneAreas: row.shipping_zone_areas || null,
        }),
        shippingZoneSelections: selectionsFromBreakdown(row.delivery_breakdown),
        isPaid: row.is_paid,
        paidAt: row.paid_at,
        // Invoice truth is is_paid: paid+pending reads 'paid', and an unpaid
        // row can never read 'paid' (admin status edits included).
        status: row.is_paid && (!row.status || String(row.status).toLowerCase()==='pending') ? 'paid'
            : (!row.is_paid && String(row.status).toLowerCase()==='paid' ? 'pending' : row.status),
        paymentStatus,
        invoiceStatus: paymentStatus,
        createdAt: row.created_at, updatedAt: row.updated_at,
        // guest checkout (phone + shipping address, email optional)
        isGuest: row.is_guest === true || !row.user_id,
        guestName: row.guest_name || null,
        guestPhone: row.guest_phone || null,
        guestEmail: row.guest_email || null,
        guestTokenHash: row.guest_token_hash || null,
        buyerAgreementVersion: row.buyer_agreement_version || null,
        buyerAgreementAcceptedAt: row.buyer_agreement_accepted_at || null,
        // joined user fields (guest fallbacks so admin/vendor views show
        // the buyer phone/name even with no account and no email)
        userName: row.user_name || row.guest_name || null,
        userEmail: row.user_email || row.guest_email || null,
        userPhone: row.user_phone || row.guest_phone || null,
    };
};

const rowToItem = (row) => ({
    _id: row.id, id: row.id,
    product: row.product_id,
    vendor: row.vendor_id,
    name: row.name,
    quantity: row.quantity,
    price: parseFloat(row.price),
    image: row.image,
    status: row.status,
    // populated
    productName: row.product_name,
    productImages: row.product_images,
    vendorName: row.vendor_name,
    vendorStoreName: row.vendor_store_name,
    vendorPhone: row.vendor_phone || null,
    // full product object if populated
    ...(row.product_name ? {
        product: {
            _id: row.product_id, id: row.product_id,
            name: row.product_name, images: row.product_images || [],
            price: parseFloat(row.product_price || 0),
        }
    } : {}),
});

async function attachItems(orders, populateProduct = false, populateVendor = false) {
    if (!orders.length) return orders;
    const ids = orders.map(o => o._id);
    let itemQuery = `
        SELECT oi.*,
          p.name AS product_name, p.images AS product_images, p.price AS product_price,
          u.name AS vendor_name, u.store_name AS vendor_store_name, u.phone AS vendor_phone
        FROM order_items oi
        LEFT JOIN products p ON oi.product_id = p.id
        LEFT JOIN users u ON oi.vendor_id = u.id
        WHERE oi.order_id = ANY($1::uuid[])`;
    const { rows: items } = await pool.query(itemQuery, [ids]);
    const itemMap = {};
    items.forEach(i => {
        if (!itemMap[i.order_id]) itemMap[i.order_id] = [];
        itemMap[i.order_id].push(rowToItem(i));
    });
    orders.forEach(o => { o.orderItems = itemMap[o._id] || []; });
    return orders;
}

const Order = {
    async findById(id, opts = {}) {
        await ensureDeliverySchema(pool); await ensureShippingZoneSchema(pool);
        const { rows } = await pool.query(
            `SELECT o.*, u.name AS user_name, u.email AS user_email, u.phone AS user_phone
             FROM orders o LEFT JOIN users u ON o.user_id = u.id
             WHERE o.id = $1`, [id]
        );
        if (!rows[0]) return null;
        const order = rowToOrder(rows[0]);
        if (rows[0].user_id) {
            order.user = { _id: rows[0].user_id, id: rows[0].user_id, name: order.userName, email: order.userEmail, phone: order.userPhone };
        } else {
            order.user = null; // guest order: no account behind it
        }
        const [withItems] = await attachItems([order]);
        return withItems;
    },
    async find(filter = {}) {
        await ensureDeliverySchema(pool); await ensureShippingZoneSchema(pool);
        let query = `SELECT o.*, u.name AS user_name, u.email AS user_email, u.phone AS user_phone
                     FROM orders o LEFT JOIN users u ON o.user_id = u.id WHERE 1=1`;
        const values = [];
        if (filter.user || filter.user_id) {
            values.push(filter.user || filter.user_id);
            query += ` AND o.user_id = $${values.length}`;
        }
        if (filter['orderItems.vendor']) {
            // Find orders that have items from this vendor
            values.push(filter['orderItems.vendor']);
            query += ` AND o.id IN (SELECT order_id FROM order_items WHERE vendor_id = $${values.length})`;
        }
        if (filter.isPaid !== undefined) {
            values.push(filter.isPaid);
            query += ` AND o.is_paid = $${values.length}`;
        }
        if (filter.guestPhone) {
            values.push(filter.guestPhone);
            query += ` AND o.guest_phone = $${values.length}`;
        }
        query += ` ORDER BY o.created_at DESC`;
        const { rows } = await pool.query(query, values);
        const orders = rows.map(row => {
            const o = rowToOrder(row);
            o.user = row.user_id
                ? { _id: row.user_id, id: row.user_id, name: row.user_name, email: row.user_email, phone: row.user_phone }
                : null;
            return o;
        });
        return attachItems(orders);
    },
    async create(data) {
        await ensureGuestSchema(pool); await ensureAgreementSchema(pool); await ensureDeliverySchema(pool); await ensureShippingZoneSchema(pool);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const { rows } = await client.query(
                `INSERT INTO orders (user_id, shipping_address, payment_method, total_price, status,
                     guest_name, guest_phone, guest_email, guest_token_hash, is_guest,
                     buyer_agreement_version, buyer_agreement_accepted_at,
                     items_price, shipping_price, tax_price, discount, amount_paid,
                     delivery_fee_paid, delivery_paid_at,
                     deposit_amount, deposit_paid, deposit_paid_at,
                     delivery_distance_km, delivery_volume_litres, delivery_breakdown,
                     shipping_zone_id, shipping_zone_name, shipping_zone_areas,
                     delivery_weight_kg, delivery_adjustment_ksh, delivery_adjustment_note,
                     fulfilment_type, import_mode, import_status,
                     import_quote_total, import_eta, import_quote_note, import_quote_confirmed_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38) RETURNING *`,
                [
                    data.user || null, JSON.stringify(data.shippingAddress || {}),
                    data.paymentMethod || 'M-Pesa',
                    data.totalPrice || 0, data.status || 'pending',
                    data.guestName || null, data.guestPhone || null,
                    data.guestEmail || null, data.guestTokenHash || null,
                    Boolean(data.isGuest || !data.user),
                    data.buyerAgreementVersion || null, data.buyerAgreementAcceptedAt || null,
                    data.itemsPrice ?? null,
                    data.shippingPrice ?? data.deliveryFee ?? 0,
                    data.taxPrice || 0, data.discount || 0,
                    data.amountPaid || 0,
                    Boolean(data.deliveryFeePaid), data.deliveryPaidAt || null,
                    isCashOnDelivery(data.paymentMethod)
                        ? codDepositAmount(data.totalPrice) : null,
                    Boolean(data.depositPaid), data.depositPaidAt || null,
                    data.deliveryDistanceKm || 0, data.deliveryVolumeLitres || 0,
                    JSON.stringify(data.deliveryBreakdown || []),
                    data.shippingZoneId || null,
                    data.shippingZoneName || null,
                    data.shippingZoneAreas ?? data.shippingZoneRegions ?? null,
                    data.deliveryWeightKg || 0,
                    data.deliveryAdjustmentKsh || 0,
                    data.deliveryAdjustmentNote || null,
                    data.fulfilmentType || (isImportOrder(data) ? 'import' : 'local'),
                    data.importMode || null,
                    data.importStatus || null,
                    data.importQuoteTotal ?? null,
                    data.importEta || null,
                    data.importQuoteNote || null,
                    data.importQuoteConfirmedAt || null,
                ]
            );
            const order = rowToOrder(rows[0]);
            const items = data.orderItems || [];
            for (const item of items) {
                await client.query(
                    `INSERT INTO order_items (order_id, product_id, vendor_id, name, quantity, price, image, status)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                    [order._id, item.product, item.vendor, item.name || '', item.quantity, item.price, item.image || '', item.status || 'pending']
                );
            }
            await client.query('COMMIT');
            return this.findById(order._id);
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    },
    async save(order) {
        await ensureDeliverySchema(pool); await ensureShippingZoneSchema(pool);
        const shippingPrice = order.shippingPrice ?? order.deliveryFee ?? 0;
        const { rows } = await pool.query(
            `UPDATE orders SET payment_method=$1, payment_result=$2, total_price=$3,
             is_paid=$4, paid_at=$5, status=$6,
             items_price=$7, shipping_price=$8, tax_price=$9, discount=$10,
             amount_paid=$11, delivery_fee_paid=$12, delivery_paid_at=$13,
             delivery_distance_km=$14, delivery_volume_litres=$15, delivery_breakdown=$16,
             shipping_zone_id=$17, shipping_zone_name=$18, shipping_zone_areas=$19,
             delivery_weight_kg=$20, delivery_adjustment_ksh=$21,
             delivery_adjustment_note=$22,
             deposit_amount=$23, deposit_paid=$24, deposit_paid_at=$25,
             fulfilment_type=$26, import_mode=$27, import_status=$28,
             import_quote_total=$29, import_eta=$30, import_quote_note=$31,
             import_quote_confirmed_at=$32,
             updated_at=NOW()
             WHERE id=$33 RETURNING *`,
            [
                order.paymentMethod, JSON.stringify(order.paymentResult || {}),
                order.totalPrice, order.isPaid || false, order.paidAt || null,
                order.status,
                order.itemsPrice ?? null, shippingPrice,
                order.taxPrice || 0, order.discount || 0,
                order.amountPaid || 0, Boolean(order.deliveryFeePaid),
                order.deliveryPaidAt || null,
                order.deliveryDistanceKm || 0, order.deliveryVolumeLitres || 0,
                JSON.stringify(order.deliveryBreakdown || []),
                order.shippingZoneId || null,
                order.shippingZoneName || null,
                order.shippingZoneAreas ?? order.shippingZoneRegions ?? null,
                order.deliveryWeightKg || 0,
                order.deliveryAdjustmentKsh || 0,
                order.deliveryAdjustmentNote || null,
                isCashOnDelivery(order.paymentMethod)
                    ? codDepositAmount(order.totalPrice) : null,
                Boolean(order.isPaid || (isCashOnDelivery(order.paymentMethod) && depositCovered(order)) || (isImportOrder(order) && order.depositPaid)),
                order.depositPaidAt || null,
                order.fulfilmentType || (isImportOrder(order) ? 'import' : 'local'),
                order.importMode || null,
                order.importStatus || null,
                order.importQuoteTotal ?? null,
                order.importEta || null,
                order.importQuoteNote || null,
                order.importQuoteConfirmedAt || null,
                order._id,
            ]
        );
        const updated = rowToOrder(rows[0]);
        const [withItems] = await attachItems([updated]);
        return withItems;
    },
    async countDocuments(filter = {}) {
        let query = 'SELECT COUNT(*) FROM orders WHERE 1=1';
        const values = [];
        if (filter.isPaid !== undefined) {
            values.push(filter.isPaid);
            query += ` AND is_paid = $${values.length}`;
        }
        const { rows } = await pool.query(query, values);
        return parseInt(rows[0].count, 10);
    },
    // replaces Order.aggregate for stats
    async sumPaidTotalPrice() {
        const { rows } = await pool.query(`SELECT COALESCE(SUM(total_price),0) AS total FROM orders WHERE is_paid = true`);
        return parseFloat(rows[0].total);
    },
    async monthlyRevenue(sinceDate) {
        const { rows } = await pool.query(
            `SELECT EXTRACT(YEAR FROM created_at) AS year, EXTRACT(MONTH FROM created_at) AS month,
             SUM(total_price) AS total, COUNT(*) AS count
             FROM orders WHERE is_paid = true AND created_at >= $1
             GROUP BY year, month ORDER BY year, month`,
            [sinceDate]
        );
        return rows.map(r => ({ _id: { year: r.year, month: r.month }, total: parseFloat(r.total), count: parseInt(r.count) }));
    },
    async topCategories() {
        const { rows } = await pool.query(
            `SELECT p.category AS name, SUM(oi.price * oi.quantity) AS sales
             FROM order_items oi
             JOIN orders o ON oi.order_id = o.id
             JOIN products p ON oi.product_id = p.id
             WHERE o.is_paid = true
             GROUP BY p.category ORDER BY sales DESC LIMIT 4`
        );
        return rows.map(r => ({ name: r.name, sales: parseFloat(r.sales) }));
    },
    // Update a single order item's status
    async updateItemStatus(orderId, itemId, status) {
        const { rows } = await pool.query(
            `UPDATE order_items SET status=$1 WHERE id=$2 AND order_id=$3 RETURNING *`,
            [status, itemId, orderId]
        );
        return rows[0];
    },
    toObject() { return this; },
};

module.exports = Order;
module.exports.rowToOrder = rowToOrder; // exported for mock tests
