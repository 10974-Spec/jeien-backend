// Mock tests: vendor 6-tick gate + buyer agreement gate. No DB/network.
const assert = require('assert');
const { parseVendorAgreement, parseBuyerAgreement, VENDOR_TICKS } = require('./src/utils/agreements');
const { phoneOnlyVendorLogin } = require('./src/utils/vendorPhone');
const ticks = [true,true,true,true,true,true];
(async () => {
  assert.strictEqual(VENDOR_TICKS.length, 6);
  assert.throws(() => parseVendorAgreement({}), /Tick all 6/);
  assert.throws(() => parseVendorAgreement({ vendorAgreementAccepted:true, vendorAgreementTicks:[true,true,true,true,true,false] }), /Tick all 6/);
  assert.strictEqual(parseVendorAgreement({ vendorAgreementAccepted:true, vendorAgreementTicks:ticks, vendorAgreementVersion:'vendor-v3.2' }).version, 'vendor-v3.2');
  assert.throws(() => parseBuyerAgreement({}), /buyer agreement/);
  assert.strictEqual(parseBuyerAgreement({ buyerAgreementAccepted:true, buyerAgreementVersion:'buyer-v3.2' }).version, 'buyer-v3.2');
  // New vendor blocked without ticks, created with version+timestamp with ticks.
  const store = [];
  const User = { findOne: async f => store.find(u => (!f.phone || u.phone===f.phone) && (!f.role || u.role===f.role) && (!f.email || u.email===f.email)) || null,
    create: async d => { const u={_id:'v1',...d}; store.push(u); return u; }, save: async u => u };
  await assert.rejects(phoneOnlyVendorLogin({ User, body:{ phone:'0712345678', name:'A', storeName:'S' } }), /Tick all 6/);
  assert.strictEqual(store.length, 0);
  const { user, created } = await phoneOnlyVendorLogin({ User, body:{ phone:'0712345678', name:'A', storeName:'S', vendorAgreementAccepted:true, vendorAgreementTicks:ticks } });
  assert.ok(created && user.vendorAgreementVersion==='vendor-v3.2' && user.vendorAgreementAcceptedAt instanceof Date);
  // Existing vendor with acceptance logs in without re-ticking.
  const again = await phoneOnlyVendorLogin({ User, body:{ phone:'0712345678' } });
  assert.ok(!again.created);
  console.log('agreements: all pass');
})().catch(e => { console.error(e); process.exit(1); });
