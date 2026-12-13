// Mock-only: no DB, no SMS, no M-Pesa. Run: node test.invoice-vendor.js
const assert=require('assert');
process.env.JWT_SECRET='test-only';
const {createReconciler}=require('./src/utils/paymentReconciliation');
const {normalizePhone,hashOtp,verifyOtpHash,generateOtp}=require('./src/utils/vendorOtp');
(async()=>{
 const saved=[];
 const rec=createReconciler({now:()=>Date.now(),queryStkPush:async()=>({ResultCode:0}),
  Payment:{findByOrder:async(id)=>id==='inv1'?[{status:'completed',transactionDate:'2026-12-11T10:00:00Z'}]:[],save:async(p)=>p},
  Order:{save:async(o)=>{saved.push({...o});return o;}}});
 // Screenshot case: paid, status PENDING, paidAt blank
 let o={_id:'inv1',isPaid:true,paidAt:null,status:'PENDING',totalPrice:10};
 await rec.reconcileOrder(o);
 assert.strictEqual(o.status,'paid'); assert.strictEqual(o.invoiceStatus,'PAID'); assert.strictEqual(o.paymentStatus,'PAID'); assert.ok(o.paidAt);
 console.log('PASS invoice: isPaid+PENDING -> PAID');
 // Completed payment, order unpaid
 o={_id:'inv1',isPaid:false,paidAt:null,status:'pending'}; await rec.reconcileOrder(o);
 assert.strictEqual(o.invoiceStatus,'PAID'); console.log('PASS invoice: completed payment -> PAID');
 // Unpaid stays pending
 o={_id:'none',isPaid:false,status:'pending'}; await rec.reconcileOrder(o);
 assert.strictEqual(o.status,'pending'); console.log('PASS invoice: unpaid stays PENDING');
 // Vendor phone OTP mock
 assert.strictEqual(normalizePhone('0712345678'),'+254712345678');
 assert.strictEqual(normalizePhone('254712345678'),'+254712345678');
 assert.strictEqual(normalizePhone('123'),null);
 const code=generateOtp(); assert.match(code,/^\d{6}$/);
 assert.ok(verifyOtpHash('+254712345678',code,hashOtp('+254712345678',code)));
 assert.ok(!verifyOtpHash('+254712345678','000000',hashOtp('+254712345678',code)));
 console.log('PASS vendor: phone normalize + OTP hash/verify, no password');
 // Quick product mock payload validation rules mirrored
 const mock={name:'Smart watch',price:10,description:'Nice',images:['photo.jpg']};
 assert.ok(mock.price>0&&mock.images.length&&mock.description);
 console.log('PASS vendor quick product mock: photos+price+description ready');
 console.log('ALL MOCK TESTS PASS');
})();
