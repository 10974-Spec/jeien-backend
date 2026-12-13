const { normalizePhone } = require('./vendorOtp');

// Phone-only vendor access, as requested: no password and no OTP required.
// SECURITY: a phone number is an identifier, not proof of ownership. Anyone
// who knows a vendor's number can obtain that vendor's token through this
// flow (impersonation risk). Mitigations here: strict rate limiting on the
// route, new vendors start pending/unverified, profile fields are only
// filled when blank, and products stay pending approval (hidden from the
// public catalogue) until an admin approves them. The OTP endpoints remain
// available for anyone who wants verified access.
const phoneVariants = (phone) => [phone, phone.replace('+', ''), '0' + phone.slice(4)];

const findVendorByPhone = async (User, phone) => {
  for (const variant of phoneVariants(phone)) {
    const user = await User.findOne({ phone: variant, role: 'vendor' });
    if (user) return user;
  }
  return null;
};

const phoneOnlyVendorLogin = async ({ User, body = {} }) => {
  const phone = normalizePhone(body.phone);
  if (!phone) {
    const err = new Error('Enter a valid Kenyan phone number e.g. 0712345678');
    err.status = 400;
    throw err;
  }

  let user = await findVendorByPhone(User, phone);
  if (!user) {
    // Same number registered as buyer/admin must not silently become vendor.
    for (const variant of phoneVariants(phone)) {
      const other = await User.findOne({ phone: variant });
      if (other && other.role !== 'vendor') {
        const err = new Error('Phone already registered as buyer/admin');
        err.status = 409;
        throw err;
      }
    }
    user = await User.create({
      name: body.name || body.storeName || 'Jeien Vendor',
      email: body.email || null,
      password: null,
      phone,
      role: 'vendor',
      storeName: body.storeName || body.name || 'My Store',
      storeDescription: body.storeDescription || '',
      // Unverified phone: never auto-approve, whatever the setting says.
      vendorStatus: 'pending',
      isVerified: false,
    });
    return { user, created: true };
  }

  // Only fill blanks; never let an unverified caller rewrite a profile.
  let changed = false;
  if (!user.storeName && body.storeName) { user.storeName = body.storeName; changed = true; }
  if ((!user.name || user.name === 'Jeien Vendor') && body.name) { user.name = body.name; changed = true; }
  if (changed && User.save) user = await User.save(user);
  return { user, created: false };
};

// Quick product payload: always pending approval + inactive, so it cannot
// appear on jeien.com until an admin approves it (public list also filters
// isApproved && isActive).
const buildQuickProduct = ({ body = {}, files = [], vendorId }) => {
  const images = files.map((f) => f.path);
  const imageUrls = body.imageUrls
    ? (Array.isArray(body.imageUrls) ? body.imageUrls : String(body.imageUrls).split(','))
    : [];
  const allImages = [...images, ...imageUrls.map((x) => String(x).trim()).filter(Boolean)];
  if (!body.name || !body.description) throw Object.assign(new Error('Product name and description required'), { status: 400 });
  if (!(Number(body.price) > 0)) throw Object.assign(new Error('Enter a valid price in KSh'), { status: 400 });
  if (!allImages.length) throw Object.assign(new Error('Add at least one product photo'), { status: 400 });
  return {
    name: String(body.name).trim(),
    price: Number(body.price),
    description: String(body.description).trim(),
    category: body.category || 'General',
    stock: Number(body.stock) || 1,
    images: allImages,
    vendor: vendorId,
    isApproved: false,
    isActive: false,
  };
};

module.exports = { phoneOnlyVendorLogin, buildQuickProduct, phoneVariants };
