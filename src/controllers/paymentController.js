const axios = require('axios');
const getMpesaToken = require('../utils/mpesaToken');
const sendSMS = require('../utils/sms');
const Payment = require('../models/Payment');
const Order = require('../models/Order');
const { normalizePhone } = require('../utils/vendorOtp');

// M-Pesa sends TransactionDate as YYYYMMDDHHmmss in East Africa Time
// (e.g. 20261210192942). payments.transaction_date is TIMESTAMPTZ, and
// PostgreSQL rejects the raw value ("date/time field value out of range"),
// which made Payment.save() throw before the order could be marked paid.
// Convert it to an ISO timestamp first; return null if unparseable.
const parseMpesaTransactionDate = (value) => {
    if (!value) return null;
    const match = String(value).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (!match) {
        const parsed = new Date(value);
        return isNaN(parsed) ? null : parsed.toISOString();
    }
    const [, year, month, day, hour, minute, second] = match;
    // EAT is UTC+3, so subtract 3 hours to get UTC.
    return new Date(Date.UTC(+year, +month - 1, +day, +hour - 3, +minute, +second)).toISOString();
};

// @desc    Initiate STK Push
// @route   POST /api/payments/stkpush
// @access  Private
const initiateStkPush = async (req, res) => {
    const { phoneNumber, orderId } = req.body;

    if (!phoneNumber || !orderId) {
        return res.status(400).json({ message: 'Missing required fields' });
    }
    const normalizedPhone = normalizePhone(phoneNumber);
    if (!normalizedPhone) return res.status(400).json({ message: 'Enter a valid Kenyan phone number e.g. 0712345678' });
    const darajaPhone = normalizedPhone.replace('+', '');

    // The amount is the order's server-side total and only the buyer (or an
    // admin) may pay it: a client-supplied amount must never let a KSh 1
    // STK push settle a full-price order via the callback.
    const order = await Order.findById(orderId).catch(() => null);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    const ownerId = order.user?._id?.toString() || order.user?.toString();
    if (ownerId !== req.user._id.toString() && req.user.role !== 'admin') {
        return res.status(403).json({ message: 'Not authorized to pay for this order' });
    }
    if (order.isPaid) return res.status(400).json({ message: 'Order is already paid' });
    if (['cancelled', 'Cancelled', 'refunded'].includes(order.status)) {
        return res.status(400).json({ message: `Order is ${order.status}` });
    }
    const amount = Math.ceil(Number(order.totalPrice));
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ message: 'Order total is not payable' });

    try {
        const token = await getMpesaToken();
        const date = new Date();
        const timestamp =
            date.getFullYear() +
            ('0' + (date.getMonth() + 1)).slice(-2) +
            ('0' + date.getDate()).slice(-2) +
            ('0' + date.getHours()).slice(-2) +
            ('0' + date.getMinutes()).slice(-2) +
            ('0' + date.getSeconds()).slice(-2);

        const shortCode = process.env.MPESA_SHORTCODE;
        const passkey = process.env.MPESA_PASSKEY;
        const password = Buffer.from(shortCode + passkey + timestamp).toString('base64');

        const callbackUrl = `${(process.env.API_URL || '').replace(/\/$/, '')}/api/payments/callback`;
        // Log the exact URL Safaricom will call back. If paid orders stay
        // PENDING, check this first: it must be the public HTTPS address of
        // THIS backend (an http:// URL gets a 301 redirect from nginx, which
        // Safaricom does not follow for POST callbacks, and a stale domain
        // means the callback never arrives here at all).
        console.log(`[M-Pesa] STK push for order ${orderId}, callback URL: ${callbackUrl}`);

        const stkUrl =
            process.env.MPESA_ENV === 'production'
                ? 'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest'
                : 'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest';

        const data = {
            BusinessShortCode: shortCode,
            Password: password,
            Timestamp: timestamp,
            TransactionType: 'CustomerPayBillOnline',
            Amount: amount, // Whole KSh, rounded up so the order is never underpaid
            PartyA: darajaPhone,
            PartyB: shortCode,
            PhoneNumber: darajaPhone,
            CallBackURL: callbackUrl,
            AccountReference: `Order ${orderId}`,
            TransactionDesc: 'Payment for Order',
        };

        const response = await axios.post(stkUrl, data, {
            headers: {
                Authorization: `Bearer ${token}`,
            },
        });

        // Save partial payment info
        await Payment.create({
            order: orderId,
            user: req.user._id,
            amount: amount,
            phoneNumber: darajaPhone,
            checkoutRequestID: response.data.CheckoutRequestID,
            merchantRequestID: response.data.MerchantRequestID,
            status: 'pending'
        });

        // Developer Mode webock bypass to trigger SMS automatically locally
        if (process.env.NODE_ENV !== 'production' && req.hostname && (req.hostname.includes('localhost') || req.hostname.includes('127.0.0.1'))) {
            setTimeout(async () => {
                try {
                    console.log('--- SIMULATING MPESA CALLBACK LOCALLY ---');
                    const mockReq = {
                        body: {
                            Body: {
                                stkCallback: {
                                    MerchantRequestID: response.data.MerchantRequestID,
                                    CheckoutRequestID: response.data.CheckoutRequestID,
                                    ResultCode: 0,
                                    ResultDesc: 'The service request is processed successfully.',
                                    CallbackMetadata: {
                                        Item: [
                                            { Name: 'Amount', Value: amount },
                                            { Name: 'MpesaReceiptNumber', Value: 'MOCK' + Math.floor(Math.random() * 1000000) },
                                            { Name: 'PhoneNumber', Value: darajaPhone }
                                        ]
                                    }
                                }
                            }
                        }
                    };
                    const mockRes = { status: () => ({ send: () => { }, json: () => { } }), send: () => { }, json: () => { } };
                    await module.exports.mpesaCallback(mockReq, mockRes);
                    console.log('--- LOCAL SMS & PAYMENT SIMULATION FIRED ---');
                } catch (e) { console.error('Mock callback failed', e); }
            }, 6000); // Wait 6s then fire
        }

        res.json(response.data);
    } catch (error) {
        console.error('STK Push Error:', error.response?.data || error.message);
        res.status(500).json({ message: 'STK Push failed', error: error.response?.data || error.message });
    }
};

// @desc    M-Pesa Callback
// @route   POST /api/payments/callback
// @access  Public (Callback)
const mpesaCallback = async (req, res) => {
    try {
        const { Body } = req.body;

        if (!Body || !Body.stkCallback) {
            return res.status(400).send('Invalid callback');
        }

        const { MerchantRequestID, CheckoutRequestID, ResultCode, ResultDesc, CallbackMetadata } = Body.stkCallback;

        console.log(`[M-Pesa] Callback received: CheckoutRequestID=${CheckoutRequestID} ResultCode=${ResultCode}`);

        const payment = await Payment.findOne({ checkoutRequestID: CheckoutRequestID });

        if (!payment) {
            console.error('[M-Pesa] Payment not found for callback', CheckoutRequestID);
            return res.status(404).send('Payment not found');
        }

        if (payment.status === 'completed') {
            // Payment was recorded but a previous callback may have failed
            // before marking the order paid (the two saves are not atomic).
            // Reconcile instead of short-circuiting, or the order would stay
            // PENDING/Unpaid forever despite the customer having paid.
            const existingOrder = await Order.findById(payment.order);
            if (existingOrder && !existingOrder.isPaid) {
                existingOrder.isPaid = true;
                existingOrder.paidAt = existingOrder.paidAt || new Date().toISOString();
                if (!existingOrder.status || String(existingOrder.status).toLowerCase() === 'pending') existingOrder.status = 'paid';
                existingOrder.paymentStatus = 'PAID';
                existingOrder.invoiceStatus = 'PAID';
                await Order.save(existingOrder);
                console.log(`[M-Pesa] Reconciled order ${existingOrder._id} to PAID on duplicate callback`);
            }
            return res.json({ result: 'already_processed' });
        }

        if (Number(ResultCode) === 0) {
            // Success. CallbackMetadata should always be present on success,
            // but never let a missing/odd shape crash the callback before the
            // order is marked paid.
            const metadataItems = CallbackMetadata?.Item || [];
            const amountItem = metadataItems.find(item => item.Name === 'Amount');
            const mpesaReceiptItem = metadataItems.find(item => item.Name === 'MpesaReceiptNumber');
            const phoneItem = metadataItems.find(item => item.Name === 'PhoneNumber');
            const dateItem = metadataItems.find(item => item.Name === 'TransactionDate');

            // Underpayment must not settle the order. (Missing metadata is
            // still accepted, as before: Daraja only calls back on success
            // for the amount we requested, which is now server-derived.)
            const paidAmount = amountItem ? Number(amountItem.Value) : null;
            if (paidAmount !== null && Number.isFinite(paidAmount) && paidAmount + 0.01 < Number(payment.amount)) {
                console.error(`[M-Pesa] Amount mismatch for ${CheckoutRequestID}: paid ${paidAmount}, expected ${payment.amount}`);
                payment.resultDesc = `Amount mismatch: paid ${paidAmount}, expected ${payment.amount}`;
                await Payment.save(payment);
                return res.json({ result: 'amount_mismatch' });
            }

            payment.status = 'completed';
            payment.mpesaReceiptNumber = mpesaReceiptItem?.Value;
            payment.transactionDate = parseMpesaTransactionDate(dateItem?.Value);
            payment.resultDesc = ResultDesc;
            await Payment.save(payment);

            // Update Order
            const order = await Order.findById(payment.order);
            if (order) {
                order.isPaid = true;
                order.paidAt = new Date().toISOString();
                order.paymentResult = {
                    id: mpesaReceiptItem?.Value,
                    status: 'completed',
                    update_time: new Date().toISOString(),
                    email_address: order.user?.email || '', // simplified
                };
                if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
                order.paymentStatus = 'PAID';
                order.invoiceStatus = 'PAID';
                await Order.save(order);
                console.log(`[M-Pesa] Order ${order._id} marked PAID (receipt ${mpesaReceiptItem?.Value || 'n/a'})`);

                // Format Phone Number for SMS (ensure starting with +)
                const rawPhone = payment.phoneNumber?.toString() || order.shippingAddress?.phone || (order.user && order.user.phone);
                if (rawPhone) {
                    let smsPhone = rawPhone.toString().trim();
                    if (smsPhone.startsWith('0')) smsPhone = '+254' + smsPhone.substring(1);
                    else if (smsPhone.startsWith('254')) smsPhone = '+' + smsPhone;
                    else if (!smsPhone.startsWith('+')) smsPhone = '+' + smsPhone;

                    const msg = `Dear customer, your Jeien order ${order._id.toString().slice(-8).toUpperCase()} of KSh ${payment.amount} has been paid successfully. We are now processing it. Thank you!`;
                    await sendSMS(smsPhone, msg);
                }
            }

        } else {
            // Failed
            payment.status = 'failed';
            payment.resultDesc = ResultDesc;
            await Payment.save(payment);
        }

        res.json({ result: 'queued' });
    } catch (error) {
        console.error(error);
        res.status(500).send('Server Error');
    }
};

module.exports = { initiateStkPush, mpesaCallback, parseMpesaTransactionDate };
