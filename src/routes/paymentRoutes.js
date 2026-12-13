const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const { initiateStkPush, mpesaCallback, getPaymentStatus } = require('../controllers/paymentController');
const { optionalProtect } = require('../middleware/authMiddleware');

// STK push is public for guests (phone/token proof checked in the
// controller), so rate-limit prompt spam.
const stkLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: 'Too many payment attempts, please try again later.',
});

router.post('/stkpush', stkLimiter, optionalProtect, initiateStkPush);
router.get('/status/:orderId', stkLimiter, optionalProtect, getPaymentStatus);
router.post('/callback', mpesaCallback);

module.exports = router;
