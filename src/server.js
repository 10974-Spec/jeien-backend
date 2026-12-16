const express = require('express');
const dotenv = require('dotenv');
const path = require('path');

// Load env vars FIRST before importing DB config
dotenv.config({ path: path.join(__dirname, '../.env') });

const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const passport = require('passport');
const { connectDB } = require('./config/db');
const { initSettings } = require('./controllers/settingController');
const { startKeepAlive } = require('./utils/keepAlive');

// Connect to Neon PostgreSQL and init settings
connectDB().then(() => {
    initSettings().catch(console.error);
});

const app = express();

// Security
app.use(helmet({ contentSecurityPolicy: false }));

// CORS. Idempotency-Key must be allowed: the frontend sends it on
// POST /api/orders and /api/payments/stkpush, and without it the browser
// preflight blocks those requests ("Order Failed / Failed to fetch").
app.use(cors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Guest-Token', 'X-Guest-Phone', 'Idempotency-Key']
}));

// Rate Limiting
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
    message: 'Too many requests from this IP, please try again later.',
    // Never rate-limit Safaricom's payment callback: a 429 there means a
    // paid order never gets marked paid. (Behind nginx without trust proxy,
    // every visitor also shares one bucket, so the limit is easy to hit.)
    skip: (req) => req.path === '/api/payments/callback'
});
app.use(limiter);

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Too many login attempts, please try again later.'
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(passport.initialize());

// Routes
const authRoutes = require('./routes/authRoutes');
const productRoutes = require('./routes/productRoutes');
const categoryRoutes = require('./routes/categoryRoutes');
const adminRoutes = require('./routes/adminRoutes');
const vendorRoutes = require('./routes/vendorRoutes');
const orderRoutes = require('./routes/orderRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const settingRoutes = require('./routes/settingRoutes');
const messageRoutes = require('./routes/messageRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const bannerRoutes = require('./routes/bannerRoutes');
const disputeRoutes = require('./routes/disputeRoutes');
const sitemapRoutes = require('./routes/sitemapRoutes');

app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/products', productRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/vendors', vendorRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/settings', settingRoutes);
app.use('/api/banners', bannerRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/disputes', disputeRoutes);
app.use('/api', sitemapRoutes);

// Health Check
app.get('/', (req, res) => {
    res.json({ status: 'ok', message: 'API is running (Neon PostgreSQL)...', timestamp: new Date().toISOString() });
});

// Global Error Handler
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({ message: 'Server Error', error: process.env.NODE_ENV === 'development' ? err.message : undefined });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);
    startKeepAlive();
});
