const crypto = require('crypto');
const normalizePhone = (input='') => {
  let d=String(input ?? '').replace(/\D/g,'');
  // Accept 0712…, 0112…, 0101…, bare 712…/112…, 254712… and 2540712…
  if(/^[17]\d{8}$/.test(d)) d='254'+d;
  else if(d.startsWith('0')) d='254'+d.slice(1);
  if(d.startsWith('2540')) d='254'+d.slice(4);
  return /^254[17]\d{8}$/.test(d) ? '+'+d : null;
};
const hashOtp=(phone,code)=>crypto.createHash('sha256').update(`${phone}:${code}:${process.env.JWT_SECRET||'jeien-otp'}`).digest('hex');
const generateOtp=()=>String(crypto.randomInt(100000,1000000));
const verifyOtpHash=(phone,code,hash)=>{const a=Buffer.from(hashOtp(phone,code));const b=Buffer.from(hash||'');return a.length===b.length&&crypto.timingSafeEqual(a,b);};
module.exports={normalizePhone,hashOtp,generateOtp,verifyOtpHash,OTP_TTL_MS:10*60*1000,MAX_ATTEMPTS:5};
