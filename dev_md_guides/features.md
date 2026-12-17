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
## 2026-12-16 delivery/COD
- PUT /api/auth/profile {deliveryFee} (vendor): set own delivery fee 0..100000, null clears (flat_rate_shipping_fee fallback). Product/vendor payloads expose deliveryFee/vendorDeliveryFee.
- POST /api/orders: delivery fee server-computed per distinct vendor (client shippingPrice ignored); response carries itemsPrice/deliveryFee/shippingPrice/amountPaid/balanceDue/deliveryFeePaid/paymentStatus.
- POST /api/payments/stkpush: Cash on Delivery orders charge only the delivery fee upfront (purpose 'delivery', balance cash on delivery); others charge total (purpose 'full'). Zero-fee COD -> 400, skip STK.
- GET /api/orders/:id/order-form?format=json|PDF: order form separate from invoice (amountPaidUpfront, balanceDueOnDelivery). Invoice JSON/PDF show Subtotal/Delivery fee (vendor)/Total/Amount paid/Balance due.
- PUT /api/orders/:id/deliver: COD allowed once delivery fee paid upfront (or zero fee); marks paid with amountPaid=totalPrice.
## 2026-12-16 shipping zones + Nairobi CBD minimum
- GET /api/vendors/shipping-zones?vendorIds=a,b -> {zones, platformZones, vendorZones/byVendor, vendorIds} active only. Vendor: GET/POST /api/vendors/me/shipping-zones {name, areas|regions, baseRate|rate|fee 0..100000, freeAbove?, isActive?}, PUT/PATCH/DELETE /:id (own only). Admin: /api/admin/shipping-zones CRUD + {vendorId|null} owner.
- POST /api/orders += shippingZoneSelections [{vendorId, zoneId}] | shippingZoneId, deliveryDistanceBeyondCbdKm, deliveryWeightKg?, deliveryAdjustmentKsh? (>=0), deliveryAdjustmentNote?. Response/order/invoice += shippingZoneId/Name/Areas/Regions, shippingZone, shippingZoneSelections, deliveryDistanceBeyondCbdKm, deliveryWeightKg, deliveryAdjustmentKsh/Note, deliveryMinimumFee/Adjustment. Minimum delivery fee KSh 200/order.
- Products += weightKg (create/update/quick/admin), exposed on product payloads.
## 2026-12-17 COD 50% deposit
- POST /api/payments/stkpush: Cash on Delivery charges 50% deposit of total now (purpose 'deposit', balanceDueOnDelivery = other 50%); other methods charge 100% upfront (purpose 'full'). Deposit already paid -> 400.
- Order/invoice/order-form/payment-status += paymentPlan, depositPercent, depositAmount, depositPaid, amountDueNow, upfrontAmount, balanceDueOnDelivery; paymentStatus DEPOSIT_PAID after deposit.
