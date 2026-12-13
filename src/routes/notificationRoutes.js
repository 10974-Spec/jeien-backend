const express = require('express');
const router = express.Router();
const { getNotifications, markRead, markAllRead, unreadCount } = require('../controllers/notificationController');
const { protect, admin } = require('../middleware/authMiddleware');

router.get('/', protect, admin, getNotifications);
router.get('/unread-count', protect, admin, unreadCount);
router.put('/read-all', protect, admin, markAllRead);
router.put('/:id/read', protect, admin, markRead);

module.exports = router;
