# features
- POST /api/auth/vendor/request-otp {phone}; POST /api/auth/vendor/verify-otp {phone,code,name,storeName} -> JWT
- POST /api/products/quick multipart images[] + name,price,description,category?,stock? -> pending approval, readyForJeien
- POST /api/auth/vendor/phone-login {phone,name?,storeName?} -> JWT (creates vendor pending/unverified; OTP optional via request-otp/verify-otp)
- POST /api/products/quick -> pending_approval, isApproved=false, isActive=false until admin approval
- POST /api/orders: client prices/totals ignored; send orderItems[{product,quantity}], shippingPrice?, taxPrice?, couponCode? -> server totalPrice
- POST /api/payments/stkpush {orderId,phoneNumber}: amount is order total (client amount ignored), buyer/admin only
- PUT /api/orders/:id/pay: admin only (buyers settle via M-Pesa callback/reconciliation)
- Guest checkout: POST /api/orders or /api/orders/guest {orderItems, phone, shippingAddress, email?} -> 201 order + guestToken (once) + tracking + sellerContact/manualInstructions/nextSteps/notifications. No account, no email required.
- Track: POST /api/orders/track {orderId, phone|guestToken}; GET /api/orders/track/:id?phone=|guestToken=; GET /api/orders/:id?phone=|guestToken=; GET /api/orders/:id/invoice?phone=|guestToken=&format=json (PDF without format); PUT /api/orders/:id/complete {phone|guestToken}.
- Guest payment: POST /api/payments/stkpush {orderId, phone} (STK to checkout phone; phoneNumber optional; different number needs guestToken); GET /api/payments/status/:orderId?phone=|guestToken=.
- Manual contact config: settings seller_phone / seller_whatsapp / manual_payment_instructions / support_phone, or env SELLER_PHONE / SELLER_WHATSAPP / SUPPORT_PHONE / MANUAL_PAYMENT_INSTRUCTIONS. Vendor phone from order items is the default seller contact. Placeholder +254700000000 is treated as unconfigured.
## 2026-12-14 SEO/categories
- Categories deduped by normalized name/slug (image preferred, ?all=1 raw), create rejects normalized dupes + auto-slug; product category match name/slug/plural, tag search fixed (unnest), reviewCount alias; dynamic GET /api/sitemap.xml. Test: node test.seo-categories.js.
