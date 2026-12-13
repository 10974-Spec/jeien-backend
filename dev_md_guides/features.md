# features
- POST /api/auth/vendor/request-otp {phone}; POST /api/auth/vendor/verify-otp {phone,code,name,storeName} -> JWT
- POST /api/products/quick multipart images[] + name,price,description,category?,stock? -> pending approval, readyForJeien
- POST /api/auth/vendor/phone-login {phone,name?,storeName?} -> JWT (creates vendor pending/unverified; OTP optional via request-otp/verify-otp)
- POST /api/products/quick -> pending_approval, isApproved=false, isActive=false until admin approval
