const { Pool } = require('@neondatabase/serverless');
const { ensureGuestSchema } = require('../utils/guestCheckout');
const { ensureDeliverySchema } = require('../utils/delivery');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const connectDB = async () => {
    try {
        await pool.query('SELECT 1');
        console.log('✅ Neon PostgreSQL connected');
        // Guest checkout columns (idempotent). Fail-soft here: order/payment
        // creation retries and surfaces a real error if this cannot apply.
        await ensureGuestSchema(pool).catch((e) =>
            console.warn('Guest checkout schema ensure failed:', e.message));
        // Delivery-fee / COD columns (idempotent, fail-soft here: model
        // writes retry and surface a real error if this cannot apply).
        await ensureDeliverySchema(pool).catch((e) =>
            console.warn('Delivery schema ensure failed:', e.message));
    } catch (error) {
        console.error(`Neon DB connection error: ${error.message}`);
        process.exit(1);
    }
};

module.exports = { connectDB, pool };
