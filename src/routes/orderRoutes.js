const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const {
    addOrderItems,
    getOrderById,
    trackGuestOrder,
    getOrderInvoice,
    getOrderForm,
    updateOrderToPaid,
    updateOrderToDelivered,
    updateOrderToCompleted,
    getMyOrders,
    getOrders,
    getVendorOrders,
    updateOrderItemStatus,
} = require('../controllers/orderController');
const { protect, optionalProtect, admin, vendor } = require('../middleware/authMiddleware');

// Guest endpoints are public, so keep brute-force guessing of
// phone + order-id pairs slow.
const guestLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: 'Too many checkout/tracking attempts, please try again later.',
});

// Checkout works logged in or as a guest (phone + shipping address,
// email optional). optionalProtect attaches the account when present.
router.route('/').post(guestLimiter, optionalProtect, addOrderItems).get(protect, admin, getOrders);
router.route('/guest').post(guestLimiter, optionalProtect, addOrderItems);
router.route('/myorders').get(protect, getMyOrders);
router.route('/vendor').get(protect, vendor, getVendorOrders);
// Tracking/invoice before /:id so 'track' is not read as an order id.
router.route('/track').post(guestLimiter, optionalProtect, trackGuestOrder);
router.route('/track/:id').get(guestLimiter, optionalProtect, trackGuestOrder);
router.route('/:id/invoice').get(guestLimiter, optionalProtect, getOrderInvoice);
router.route('/:id/order-form').get(guestLimiter, optionalProtect, getOrderForm);
router.route('/:id').get(optionalProtect, getOrderById);
// Manual mark-paid is admin-only; buyers pay via M-Pesa callback/reconciliation.
router.route('/:id/pay').put(protect, admin, updateOrderToPaid);
router.route('/:id/deliver').put(protect, admin, updateOrderToDelivered);
// Owner/admin, or guest buyer proving phone/token in the body.
router.route('/:id/complete').put(optionalProtect, updateOrderToCompleted);
router.route('/:id/items/:itemId/status').put(protect, vendor, updateOrderItemStatus);

module.exports = router;
