const express = require('express');
const router = express.Router();
const { getTopVendors, getVendorProfile, toggleFollowVendor, getMyFollowers } = require('../controllers/vendorController');
const {
    getMyShippingZones, createMyShippingZone, updateMyShippingZone,
    deleteMyShippingZone, getPublicShippingZones,
} = require('../controllers/shippingZoneController');
const { protect, vendor } = require('../middleware/authMiddleware');

// Public routes (shipping-zones must precede /:id)
router.get('/top', getTopVendors);
router.get('/shipping-zones', getPublicShippingZones);
router.get('/:id', getVendorProfile);

// Vendor's own shipping zones (admin's own = platform zones)
router.route('/me/shipping-zones')
    .get(protect, vendor, getMyShippingZones)
    .post(protect, vendor, createMyShippingZone);
router.route('/me/shipping-zones/:id')
    .put(protect, vendor, updateMyShippingZone)
    .patch(protect, vendor, updateMyShippingZone)
    .delete(protect, vendor, deleteMyShippingZone);

// Private Routes
router.post('/:id/follow', protect, toggleFollowVendor);
router.get('/me/followers', protect, getMyFollowers);

module.exports = router;
