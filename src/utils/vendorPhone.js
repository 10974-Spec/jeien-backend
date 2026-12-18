const { normalizePhone } = require('./vendorOtp');
const { parseVendorAgreement, VENDOR_AGREEMENT_VERSION } = require('./agreements');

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

  const clean = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const name = clean(body.name, 255)?.replace(/\s+/g, ' ') || null;
  const storeName = clean(body.storeName, 120);
  const email = clean(body.email, 254)?.toLowerCase() || null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error('Enter a valid email address'), { status: 400 });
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
    // An unverified phone login must not squat someone else's email either.
    if (email && await User.findOne({ email })) {
      throw Object.assign(new Error('Email already registered'), { status: 409 });
    }
    const agreement = parseVendorAgreement(body); // all 6 ticks, before registration completes
    user = await User.create({
      vendorAgreementVersion: agreement.version, vendorAgreementAcceptedAt: agreement.acceptedAt,
      name: name || storeName || 'Jeien Vendor',
      email,
      password: null,
      phone,
      role: 'vendor',
      storeName: storeName || name || 'My Store',
      storeDescription: clean(body.storeDescription, 2000) || '',
      // Unverified phone: never auto-approve, whatever the setting says.
      vendorStatus: 'pending',
      isVerified: false,
    });
    return { user, created: true };
  }

  // Existing vendor who never accepted (or old version) must tick all 6 now;
  // acceptance is recorded, product upload stays blocked until then.
  let changed = false;
  if (user.vendorAgreementVersion !== VENDOR_AGREEMENT_VERSION) {
    const agreement = parseVendorAgreement(body);
    user.vendorAgreementVersion = agreement.version;
    user.vendorAgreementAcceptedAt = agreement.acceptedAt;
    changed = true;
  }
  if (!user.storeName && storeName) { user.storeName = storeName; changed = true; }
  if ((!user.name || user.name === 'Jeien Vendor') && name) { user.name = name; changed = true; }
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
  const allImages = [...images, ...imageUrls.map((x) => String(x).trim()).filter(Boolean)].slice(0, 10);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (!name || !description) throw Object.assign(new Error('Product name and description required'), { status: 400 });
  const price = Number(body.price);
  if (!Number.isFinite(price) || price <= 0 || price > 100000000) throw Object.assign(new Error('Enter a valid price in KSh'), { status: 400 });
  if (!allImages.length) throw Object.assign(new Error('Add at least one product photo'), { status: 400 });
  const stock = body.stock === undefined || body.stock === '' ? 1 : Number(body.stock);
  const volumeLitres = body.volumeLitres === undefined || body.volumeLitres === '' ? 0 : Number(body.volumeLitres);
  if (!Number.isFinite(volumeLitres) || volumeLitres < 0 || volumeLitres > 100000) throw Object.assign(new Error('Product volume must be between 0 and 100000 litres'), { status: 400 });
  const weightKg = body.weightKg === undefined || body.weightKg === '' ? 0 : Number(body.weightKg);
  if (!Number.isFinite(weightKg) || weightKg < 0 || weightKg > 100000) throw Object.assign(new Error('Product weight must be between 0 and 100000 kg'), { status: 400 });
  if (!Number.isInteger(stock) || stock < 0 || stock > 1000000) throw Object.assign(new Error('Enter a valid stock quantity'), { status: 400 });
  return {
    name: name.slice(0, 255),
    price: Math.round(price * 100) / 100,
    description: description.slice(0, 5000),
    category: (typeof body.category === 'string' && body.category.trim() ? body.category.trim() : 'General').slice(0, 255),
    stock,
    volumeLitres,
    weightKg,
    images: allImages,
    vendor: vendorId,
    isApproved: false,
    isActive: false,
  };
};

module.exports = { phoneOnlyVendorLogin, buildQuickProduct, phoneVariants };
