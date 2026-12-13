# changelog
- Invoice PAID normalization + paymentStatus/invoiceStatus; vendor phone SMS OTP (no password); POST /api/products/quick photos/price/description. Mock tests test.invoice-vendor.js.
- Vendor phone-only login/create (no password, no OTP): POST /api/auth/vendor/phone-login; OTP endpoints kept optional. Rate-limited 10/15min per IP+phone; new vendors pending/unverified; quick products pending approval + inactive until admin approves. Mock test test.vendor-phone.js. WARNING: phone-only = impersonation risk, anyone knowing a vendor number can act as them.
