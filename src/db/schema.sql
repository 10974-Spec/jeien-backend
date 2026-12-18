-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- USERS
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) UNIQUE,
    password TEXT,
    phone VARCHAR(50),
    profile_image TEXT DEFAULT '',
    role VARCHAR(20) DEFAULT 'user' CHECK (role IN ('user', 'vendor', 'admin')),
    is_verified BOOLEAN DEFAULT false,
    store_name VARCHAR(255),
    store_description TEXT,
    store_logo TEXT,
    store_banner TEXT,
    followers_count INTEGER DEFAULT 0,
    id_number VARCHAR(100),
    id_image TEXT,
    vendor_status VARCHAR(20) DEFAULT 'pending' CHECK (vendor_status IN ('pending', 'approved', 'rejected', 'suspended')),
    -- Vendor's own delivery fee; NULL = not set (flat_rate_shipping_fee fallback)
    delivery_fee NUMERIC(12,2),
    delivery_fee_per_km NUMERIC(12,2),
    delivery_fee_per_litre NUMERIC(12,2),
    password_reset_token TEXT,
    password_reset_expires TIMESTAMPTZ,
    password_reset_reason TEXT,
    wishlist UUID[] DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- CATEGORIES
CREATE TABLE IF NOT EXISTS categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) UNIQUE NOT NULL,
    slug VARCHAR(255) UNIQUE NOT NULL,
    image TEXT DEFAULT '',
    is_active BOOLEAN DEFAULT true,
    parent_category_id UUID REFERENCES categories(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- PRODUCTS
CREATE TABLE IF NOT EXISTS products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    price NUMERIC(12,2) NOT NULL,
    original_price NUMERIC(12,2),
    category VARCHAR(255) NOT NULL,
    stock INTEGER NOT NULL DEFAULT 0,
    images TEXT[] DEFAULT '{}',
    colors TEXT[] DEFAULT '{}',
    sizes TEXT[] DEFAULT '{}',
    tags TEXT[] DEFAULT '{}',
    sales_type VARCHAR(20) DEFAULT 'retail' CHECK (sales_type IN ('retail', 'wholesale', 'both')),
    wholesale_price NUMERIC(12,2),
    wholesale_min_qty INTEGER DEFAULT 5,
    volume_litres NUMERIC(12,3) DEFAULT 0,
    weight_kg NUMERIC(12,3) DEFAULT 0,
    is_active BOOLEAN DEFAULT true,
    is_approved BOOLEAN DEFAULT false,
    is_featured BOOLEAN DEFAULT false,
    rating NUMERIC(3,2) DEFAULT 0,
    reviews_count INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ORDERS
CREATE TABLE IF NOT EXISTS orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Nullable: guest checkout (phone + shipping address, email optional)
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    guest_name VARCHAR(255),
    guest_phone VARCHAR(50),
    guest_email VARCHAR(255),
    guest_token_hash TEXT,
    is_guest BOOLEAN DEFAULT false,
    shipping_address JSONB DEFAULT '{}',
    payment_method VARCHAR(50) DEFAULT 'M-Pesa',
    payment_result JSONB DEFAULT '{}',
    total_price NUMERIC(12,2) NOT NULL DEFAULT 0,
    -- Money breakdown (server-computed; shipping_price = vendor delivery fee)
    items_price NUMERIC(12,2),
    shipping_price NUMERIC(12,2) DEFAULT 0,
    tax_price NUMERIC(12,2) DEFAULT 0,
    discount NUMERIC(12,2) DEFAULT 0,
    amount_paid NUMERIC(12,2) DEFAULT 0,
    delivery_fee_paid BOOLEAN DEFAULT false,
    delivery_paid_at TIMESTAMPTZ,
    -- COD 50/50: deposit_amount = 50% of total_price (server-recomputed)
    deposit_amount NUMERIC(12,2),
    deposit_paid BOOLEAN DEFAULT false,
    deposit_paid_at TIMESTAMPTZ,
    -- km beyond Nairobi CBD (KSh 200 CBD base/minimum covers CBD + first 5 kg)
    delivery_distance_km NUMERIC(12,2) DEFAULT 0,
    delivery_volume_litres NUMERIC(12,3) DEFAULT 0,
    delivery_weight_kg NUMERIC(12,3) DEFAULT 0,
    delivery_adjustment_ksh NUMERIC(12,2) DEFAULT 0,
    delivery_adjustment_note TEXT,
    delivery_breakdown JSONB DEFAULT '[]',
    -- Shipping-zone snapshot (name/areas survive zone deletion)
    shipping_zone_id UUID,
    shipping_zone_name VARCHAR(255),
    shipping_zone_areas TEXT,
    is_paid BOOLEAN DEFAULT false,
    paid_at TIMESTAMPTZ,
    status VARCHAR(30) DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'Cancelled')),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ORDER ITEMS (replaces nested array in MongoDB)
CREATE TABLE IF NOT EXISTS order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id UUID REFERENCES products(id) ON DELETE SET NULL,
    vendor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    name VARCHAR(255),
    quantity INTEGER NOT NULL,
    price NUMERIC(12,2) NOT NULL,
    image TEXT DEFAULT '',
    status VARCHAR(30) DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded'))
);

-- PAYMENTS
CREATE TABLE IF NOT EXISTS payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    -- Nullable: guest payments have no account
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    amount NUMERIC(12,2) NOT NULL,
    phone_number VARCHAR(20) NOT NULL,
    checkout_request_id VARCHAR(255) UNIQUE NOT NULL,
    merchant_request_id VARCHAR(255) NOT NULL,
    mpesa_receipt_number VARCHAR(100),
    status VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
    -- 'full' = 100% upfront, settles the order; 'deposit' = COD 50% upfront;
    -- 'delivery' = legacy COD delivery-fee-only payment
    purpose VARCHAR(20) DEFAULT 'full',
    result_desc TEXT,
    transaction_date TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- PAYOUTS
CREATE TABLE IF NOT EXISTS payouts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
    amount NUMERIC(12,2) NOT NULL,
    commission NUMERIC(12,2) NOT NULL,
    status VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'paid', 'failed')),
    transaction_id VARCHAR(255),
    paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- REVIEWS
CREATE TABLE IF NOT EXISTS reviews (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    comment TEXT NOT NULL,
    status VARCHAR(20) DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Flagged')),
    flags INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- FOLLOWS
CREATE TABLE IF NOT EXISTS follows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    follower_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(follower_id, vendor_id)
);

-- MESSAGES
CREATE TABLE IF NOT EXISTS messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
    subject VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    is_read BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- NOTIFICATIONS
CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type VARCHAR(50) NOT NULL CHECK (type IN ('new_user', 'new_vendor', 'new_order', 'low_stock', 'product_approved', 'product_pending', 'payment_received', 'password_reset_request')),
    title VARCHAR(255) NOT NULL,
    message TEXT NOT NULL,
    data JSONB DEFAULT '{}',
    is_read BOOLEAN DEFAULT false,
    for_admin BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- SETTINGS
CREATE TABLE IF NOT EXISTS settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key VARCHAR(255) UNIQUE NOT NULL,
    value JSONB NOT NULL,
    type VARCHAR(20) NOT NULL CHECK (type IN ('string', 'number', 'boolean', 'json', 'array')),
    category VARCHAR(100) NOT NULL,
    is_public BOOLEAN DEFAULT false,
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- SHIPPING ZONES (vendor_id NULL = platform/admin zone for every vendor;
-- otherwise the owning vendor's zone only)
CREATE TABLE IF NOT EXISTS shipping_zones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_id UUID REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    areas TEXT NOT NULL,
    base_rate NUMERIC(10,2) NOT NULL DEFAULT 0,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- BANNERS
CREATE TABLE IF NOT EXISTS banners (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    image_url TEXT NOT NULL,
    subtitle TEXT DEFAULT '',
    title VARCHAR(255) NOT NULL,
    description TEXT DEFAULT '',
    link_url TEXT DEFAULT '/',
    link_label VARCHAR(100) DEFAULT 'Shop Now',
    bg_color VARCHAR(100) DEFAULT 'bg-navy',
    "order" INTEGER DEFAULT 0,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ACTION LOGS
CREATE TABLE IF NOT EXISTS action_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    email_attempted VARCHAR(255) NOT NULL,
    action VARCHAR(30) NOT NULL CHECK (action IN ('login_success', 'login_failed', 'logout', 'password_reset')),
    ip_address VARCHAR(45) NOT NULL DEFAULT '0.0.0.0',
    device_info TEXT DEFAULT 'Unknown Device',
    status VARCHAR(10) NOT NULL CHECK (status IN ('success', 'failed')),
    failure_reason TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- DISPUTES
CREATE TABLE IF NOT EXISTS disputes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vendor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    reason VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    status VARCHAR(20) DEFAULT 'Pending' CHECK (status IN ('Pending', 'In Review', 'Resolved', 'Closed')),
    resolution TEXT,
    evidence TEXT[] DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- DISPUTE MESSAGES (replaces nested messages array)
CREATE TABLE IF NOT EXISTS dispute_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dispute_id UUID NOT NULL REFERENCES disputes(id) ON DELETE CASCADE,
    sender_id UUID REFERENCES users(id) ON DELETE SET NULL,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_products_vendor ON products(vendor_id);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_products_approved_active ON products(is_approved, is_active);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_vendor ON order_items(vendor_id);
CREATE INDEX IF NOT EXISTS idx_payments_checkout ON payments(checkout_request_id);
CREATE INDEX IF NOT EXISTS idx_follows_vendor ON follows(vendor_id);
CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower_id);
CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_id);
CREATE INDEX IF NOT EXISTS idx_settings_key ON settings(key);
CREATE INDEX IF NOT EXISTS idx_action_logs_created ON action_logs(created_at);

CREATE TABLE IF NOT EXISTS vendor_otps (phone VARCHAR(20) PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, attempts INT DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW());

-- Guest checkout upgrade for existing databases (idempotent; the server
-- also applies these lazily via ensureGuestSchema on first guest use).
ALTER TABLE orders ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_name VARCHAR(255);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_phone VARCHAR(50);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_email VARCHAR(255);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_token_hash TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_guest BOOLEAN DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_orders_guest_phone ON orders(guest_phone);
ALTER TABLE payments ALTER COLUMN user_id DROP NOT NULL;

-- Delivery-fee / Cash-on-Delivery upgrade for existing databases
-- (idempotent; the server also applies these lazily via
-- ensureDeliverySchema on connect/first use).
ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS items_price NUMERIC(12,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_price NUMERIC(12,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax_price NUMERIC(12,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(12,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_paid BOOLEAN DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_paid_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS purpose VARCHAR(20) DEFAULT 'full';
ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee_per_km NUMERIC(12,2);
ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee_per_litre NUMERIC(12,2);
ALTER TABLE products ADD COLUMN IF NOT EXISTS volume_litres NUMERIC(12,3) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_distance_km NUMERIC(12,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_volume_litres NUMERIC(12,3) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_breakdown JSONB DEFAULT '[]';
-- Agreement columns (also applied lazily via ensureAgreementSchema).
ALTER TABLE users ADD COLUMN IF NOT EXISTS vendor_agreement_version VARCHAR(32);
ALTER TABLE users ADD COLUMN IF NOT EXISTS vendor_agreement_accepted_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_agreement_version VARCHAR(32);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_agreement_accepted_at TIMESTAMPTZ;

-- Shipping zones + Nairobi CBD minimum upgrade for existing databases
-- (idempotent; the server also applies these lazily via
-- ensureShippingZoneSchema / ensureDeliverySchema on first use).
ALTER TABLE shipping_zones ADD COLUMN IF NOT EXISTS vendor_id UUID REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_shipping_zones_vendor ON shipping_zones(vendor_id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_zone_id UUID REFERENCES shipping_zones(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_zone_name VARCHAR(255);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_zone_areas TEXT;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_shipping_zone_id_fk') THEN
        ALTER TABLE orders ADD CONSTRAINT orders_shipping_zone_id_fk
            FOREIGN KEY (shipping_zone_id) REFERENCES shipping_zones(id) ON DELETE SET NULL;
    END IF;
END $$;
ALTER TABLE products ADD COLUMN IF NOT EXISTS weight_kg NUMERIC(12,3) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_weight_kg NUMERIC(12,3) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_adjustment_ksh NUMERIC(12,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_adjustment_note TEXT;
-- Default platform zone: Nairobi CBD, KSh 200 base (first 5 kg).
-- Seeded only by this migration, never resurrected at runtime: an
-- admin may deactivate or delete it. Note that while an active
-- platform zone exists, checkout requires a zone selection per vendor.
INSERT INTO shipping_zones (vendor_id, name, areas, base_rate, is_active)
SELECT NULL, 'Nairobi CBD', 'Nairobi CBD', 200, true
WHERE NOT EXISTS (
    SELECT 1 FROM shipping_zones
    WHERE vendor_id IS NULL AND LOWER(name) = 'nairobi cbd'
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfilment_type VARCHAR(20) DEFAULT 'local';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_mode VARCHAR(30);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_status VARCHAR(40);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_quote_total NUMERIC(12,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_eta TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_quote_note TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_quote_confirmed_at TIMESTAMPTZ;
