// Mock-only: no DB, no SMS. Run: node test.vendor-phone.js
const assert = require('assert');
const { phoneOnlyVendorLogin, buildQuickProduct } = require('./src/utils/vendorPhone');

const makeUserModel = (seed = []) => {
  const rows = [...seed];
  let seq = rows.length;
  return {
    rows,
    findOne: async (q) => rows.find((r) =>
      (q.phone === undefined || r.phone === q.phone) &&
      (q.role === undefined || r.role === q.role)) || null,
    create: async (data) => { const u = { _id: `u${++seq}`, ...data }; rows.push(u); return u; },
    save: async (u) => u,
  };
};

(async () => {
  const User = makeUserModel();

  // Create: phone only, no password/OTP, pending + unverified
  let r = await phoneOnlyVendorLogin({ User, body: { phone: '0712345678', name: 'Amina', storeName: 'Amina Shop', vendorAgreementAccepted:true, vendorAgreementTicks:[true,true,true,true,true,true] } });
  assert.strictEqual(r.created, true);
  assert.strictEqual(r.user.phone, '+254712345678');
  assert.strictEqual(r.user.role, 'vendor');
  assert.strictEqual(r.user.vendorStatus, 'pending');
  assert.strictEqual(r.user.isVerified, false);
  assert.strictEqual(r.user.password, null);
  console.log('PASS phone-only: create vendor pending/unverified, no password/OTP');

  // Login again with another format: same vendor, no duplicate, profile not rewritten
  r = await phoneOnlyVendorLogin({ User, body: { phone: '254712345678', name: 'Attacker', storeName: 'Hijacked' } });
  assert.strictEqual(r.created, false);
  assert.strictEqual(User.rows.length, 1);
  assert.strictEqual(r.user.name, 'Amina');
  assert.strictEqual(r.user.storeName, 'Amina Shop');
  console.log('PASS phone-only: repeat login same vendor, profile not overwritten');

  // Invalid phone rejected
  await assert.rejects(() => phoneOnlyVendorLogin({ User, body: { phone: '123' } }), /valid Kenyan/);
  console.log('PASS phone-only: invalid number rejected');

  // Buyer number cannot become vendor
  const User2 = makeUserModel([{ _id: 'b1', phone: '+254798765432', role: 'user' }]);
  await assert.rejects(
    () => phoneOnlyVendorLogin({ User: User2, body: { phone: '0798765432' } }),
    (e) => e.status === 409
  );
  console.log('PASS phone-only: buyer number conflict 409');

  // Quick product: pending approval + inactive, hidden until admin approves
  const p = buildQuickProduct({
    body: { name: 'Smart watch', price: '10', description: 'Nice' },
    files: [{ path: 'photo.jpg' }],
    vendorId: r.user._id,
  });
  assert.strictEqual(p.isApproved, false);
  assert.strictEqual(p.isActive, false);
  assert.strictEqual(p.price, 10);
  assert.deepStrictEqual(p.images, ['photo.jpg']);
  assert.throws(() => buildQuickProduct({ body: { name: 'x', price: 5, description: 'y' }, files: [], vendorId: 'v' }), /photo/);
  console.log('PASS quick product: pending_approval, inactive, photo required');

  console.log('ALL MOCK TESTS PASS');
})().catch((e) => { console.error(e); process.exit(1); });
