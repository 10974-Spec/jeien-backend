const { pool } = require('../config/db');
const { ensureGuestSchema } = require('../utils/guestCheckout');
const { ensureDeliverySchema } = require('../utils/delivery');

const rowToPayment = (row) => {
    if (!row) return null;
    return {
        _id: row.id, id: row.id,
        order: row.order_id,
        user: row.user_id,
        amount: parseFloat(row.amount),
        phoneNumber: row.phone_number,
        checkoutRequestID: row.checkout_request_id,
        merchantRequestID: row.merchant_request_id,
        mpesaReceiptNumber: row.mpesa_receipt_number,
        status: row.status,
        // 'full' (100% upfront) settles the order; 'deposit' is the COD
        // 50% upfront payment and 'delivery' the legacy COD delivery-fee
        // payment — neither may mark the order paid on its own.
        purpose: ['deposit', 'delivery'].includes(row.purpose) ? row.purpose : 'full',
        resultDesc: row.result_desc,
        transactionDate: row.transaction_date,
        createdAt: row.created_at,
        // joined
        orderTotalPrice: row.order_total_price,
        orderStatus: row.order_status,
        orderCreatedAt: row.order_created_at,
        userName: row.user_name,
        userEmail: row.user_email,
        userPhone: row.user_phone,
    };
};

const Payment = {
    async findById(id) {
        await ensureDeliverySchema(pool);
        const { rows } = await pool.query('SELECT * FROM payments WHERE id = $1', [id]);
        return rowToPayment(rows[0]);
    },
    async findOne(filter) {
        await ensureDeliverySchema(pool);
        if (filter.checkoutRequestID) {
            const { rows } = await pool.query(
                'SELECT * FROM payments WHERE checkout_request_id = $1', [filter.checkoutRequestID]
            );
            return rowToPayment(rows[0]);
        }
        return null;
    },
    async findByOrder(orderId) {
        await ensureDeliverySchema(pool);
        const { rows } = await pool.query(
            'SELECT * FROM payments WHERE order_id = $1 ORDER BY created_at DESC', [orderId]
        );
        return rows.map(rowToPayment);
    },
    async find(filter = {}) {
        await ensureDeliverySchema(pool);
        const { rows } = await pool.query(
            `SELECT p.*,
              o.total_price AS order_total_price, o.status AS order_status, o.created_at AS order_created_at,
              u.name AS user_name, u.email AS user_email, u.phone AS user_phone
             FROM payments p
             LEFT JOIN orders o ON p.order_id = o.id
             LEFT JOIN users u ON p.user_id = u.id
             ORDER BY p.created_at DESC`
        );
        return rows.map(row => {
            const pay = rowToPayment(row);
            pay.order = { _id: row.order_id, id: row.order_id, totalPrice: row.order_total_price, status: row.order_status, createdAt: row.order_created_at };
            pay.user = row.user_id
                ? { _id: row.user_id, id: row.user_id, name: row.user_name, email: row.user_email, phone: row.user_phone }
                : null; // guest payment
            return pay;
        });
    },
    async create(data) {
        await ensureGuestSchema(pool); await ensureDeliverySchema(pool);
        const { rows } = await pool.query(
            `INSERT INTO payments (order_id, user_id, amount, phone_number, checkout_request_id, merchant_request_id, status, purpose)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
            [data.order, data.user || null, data.amount, data.phoneNumber, data.checkoutRequestID, data.merchantRequestID, data.status || 'pending', ['deposit', 'delivery'].includes(data.purpose) ? data.purpose : 'full']
        );
        return rowToPayment(rows[0]);
    },
    async save(payment) {
        await ensureDeliverySchema(pool);
        const { rows } = await pool.query(
            `UPDATE payments SET status=$1, mpesa_receipt_number=$2, transaction_date=$3, result_desc=$4, purpose=$5
             WHERE id=$6 RETURNING *`,
            [payment.status, payment.mpesaReceiptNumber || null, payment.transactionDate || null, payment.resultDesc || null, ['deposit', 'delivery'].includes(payment.purpose) ? payment.purpose : 'full', payment._id]
        );
        return rowToPayment(rows[0]);
    },
};

module.exports = Payment;
module.exports.rowToPayment = rowToPayment; // exported for mock tests
