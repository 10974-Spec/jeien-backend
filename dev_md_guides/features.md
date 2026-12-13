# features
- POST /api/auth/vendor/request-otp {phone}; POST /api/auth/vendor/verify-otp {phone,code,name,storeName} -> JWT
- POST /api/products/quick multipart images[] + name,price,description,category?,stock? -> pending approval, readyForJeien
- POST /api/auth/vendor/phone-login {phone,name?,storeName?} -> JWT (creates vendor pending/unverified; OTP optional via request-otp/verify-otp)
- POST /api/products/quick -> pending_approval, isApproved=false, isActive=false until admin approval
- POST /api/orders: client prices/totals ignored; send orderItems[{product,quantity}], shippingPrice?, taxPrice?, couponCode? -> server totalPrice
- POST /api/payments/stkpush {orderId,phoneNumber}: amount is order total (client amount ignored), buyer/admin only
- PUT /api/orders/:id/pay: admin only (buyers settle via M-Pesa callback/reconciliation)
