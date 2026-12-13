const User = require('../models/User');
const Setting = require('../models/Setting');
const Notification = require('../models/Notification');
const generateToken = require('../utils/generateToken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const ActionLog = require('../models/ActionLog');
const { pool } = require('../config/db');
const sendSMS = require('../utils/sms');
const { normalizePhone, hashOtp, generateOtp, verifyOtpHash, OTP_TTL_MS, MAX_ATTEMPTS } = require('../utils/vendorOtp');
const { phoneOnlyVendorLogin } = require('../utils/vendorPhone');

// helper to fire-and-forget a notification
const notify = (type, title, message, data = {}) =>
    Notification.create({ type, title, message, data, forAdmin: true }).catch(() => { });

// @desc    Register a new user
// @route   POST /api/auth/register
// @access  Public
const registerUser = async (req, res) => {
    try {
        const { name, email, password, phone, role, storeName, idNumber, storeDescription } = req.body;
        const userRole = role || 'user';

        if (userRole !== 'user') {
            if (!phone && !(email && password)) return res.status(400).json({ message: 'Phone number is required for vendors (password no longer required)' });
            const userExists = email ? await User.findOne({ email }) : await User.findOne({ phone: normalizePhone(phone)||phone, role:'vendor' });
            if (userExists) return res.status(400).json({ message: 'User already exists with this email' });
        } else {
            if (!phone) return res.status(400).json({ message: 'Phone number is required for buyers' });
            const userExists = await User.findOne({ phone });
            if (userExists) return res.status(400).json({ message: 'User already exists with this phone number' });
        }

        let hashedPassword;
        if (password) {
            const salt = await bcrypt.genSalt(10);
            hashedPassword = await bcrypt.hash(password, salt);
        }

        let initialVendorStatus = 'pending';
        if (userRole === 'vendor') {
            const autoApproveSetting = await Setting.findOne({ key: 'auto_approve_vendors' });
            if (autoApproveSetting && autoApproveSetting.value === true) {
                initialVendorStatus = 'approved';
            }
        }

        const user = await User.create({
            name, email: email || null, password: hashedPassword, phone,
            role: userRole, storeName, idNumber, storeDescription,
            vendorStatus: userRole === 'vendor' ? initialVendorStatus : 'pending'
        });

        if (user) {
            const isVendor = user.role === 'vendor';
            notify(
                isVendor ? 'new_vendor' : 'new_user',
                isVendor ? `New Vendor: ${name}` : `New User: ${name}`,
                `${email || phone} just registered as a ${user.role}.`,
                { userId: user._id }
            );

            res.status(201).json({
                _id: user._id, name: user.name, email: user.email,
                role: user.role, token: generateToken(user._id), isVerified: user.isVerified,
            });
        } else {
            res.status(400).json({ message: 'Invalid user data' });
        }
    } catch (error) {
        console.error('Register error:', error.message);
        res.status(400).json({ message: error.message || 'Registration failed' });
    }
};

// @desc    Auth user & get token
// @route   POST /api/auth/login
// @access  Public
const loginUser = async (req, res) => {
    try {
        const { email, password, phone } = req.body;
        const ipAddress = req.ip || req.connection.remoteAddress || '0.0.0.0';
        const deviceInfo = req.headers['user-agent'] || 'Unknown Device';
        let user;

        if (phone) {
            user = await User.findOne({ phone, role: 'user' });
            if (!user) {
                await ActionLog.create({ emailAttempted: phone, action: 'login_failed', status: 'failed', ipAddress, deviceInfo, failureReason: 'Invalid phone number' }).catch(() => { });
                return res.status(401).json({ message: 'Invalid phone number' });
            }
        } else if (email && password) {
            user = await User.findOne({ email });
            if (!user || !(await bcrypt.compare(password, user.password))) {
                await ActionLog.create({ emailAttempted: email, action: 'login_failed', status: 'failed', ipAddress, deviceInfo, failureReason: 'Invalid credentials' }).catch(() => { });
                return res.status(401).json({ message: 'Invalid email or password' });
            }
        } else {
            return res.status(400).json({ message: 'Please provide phone number or email and password' });
        }

        await ActionLog.create({ user: user._id, emailAttempted: user.email || user.phone, action: 'login_success', status: 'success', ipAddress, deviceInfo }).catch(() => { });

        res.json({
            _id: user._id, name: user.name, email: user.email, role: user.role,
            token: generateToken(user._id), isVerified: user.isVerified,
            vendorStatus: user.vendorStatus, storeName: user.storeName,
            storeDescription: user.storeDescription, phone: user.phone,
            profileImage: user.profileImage,
        });
    } catch (error) {
        console.error('Login error:', error.message);
        res.status(500).json({ message: 'Server error during login' });
    }
};

// @desc    Get user profile
// @route   GET /api/auth/profile
// @access  Private
const getUserProfile = async (req, res) => {
    const user = await User.findById(req.user._id);
    if (user) {
        res.json({
            _id: user._id, name: user.name, email: user.email, role: user.role,
            phone: user.phone, isVerified: user.isVerified,
            storeName: user.storeName, storeDescription: user.storeDescription,
            vendorStatus: user.vendorStatus, profileImage: user.profileImage,
        });
    } else {
        res.status(404).json({ message: 'User not found' });
    }
};

// @desc    Update user profile
// @route   PUT /api/auth/profile
// @access  Private
const updateProfile = async (req, res) => {
    try {
        const user = await User.findById(req.user._id);
        if (!user) return res.status(404).json({ message: 'User not found' });

        const { name, phone, storeName, storeDescription, profileImage } = req.body;
        if (name !== undefined) user.name = name;
        if (phone !== undefined) user.phone = phone;
        if (storeName !== undefined) user.storeName = storeName;
        if (storeDescription !== undefined) user.storeDescription = storeDescription;
        if (profileImage !== undefined) user.profileImage = profileImage;

        const saved = await User.save(user);
        res.json({
            _id: saved._id, name: saved.name, email: saved.email, role: saved.role,
            phone: saved.phone, storeName: saved.storeName, storeDescription: saved.storeDescription,
            profileImage: saved.profileImage, token: generateToken(saved._id),
        });
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
};

// @desc    Forgot password — generate reset token
// @route   POST /api/auth/forgot-password
// @access  Public
const forgotPassword = async (req, res) => {
    try {
        const { email, reason } = req.body;
        const user = await User.findOne({ email });
        if (!user) return res.status(404).json({ message: 'No account found with that email.' });

        const resetToken = crypto.randomBytes(32).toString('hex');
        user.passwordResetToken = crypto.createHash('sha256').update(resetToken).digest('hex');
        user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
        user.passwordResetReason = reason || '';
        await User.save(user);

        if (user.role === 'vendor') {
            notify(
                'password_reset_request',
                `Password Reset Request: ${user.storeName || user.name}`,
                `Reason: ${reason || 'Not specified'}`,
                { userId: user._id }
            );
        }

        const resetUrl = `${process.env.FRONTEND_URL || 'http://localhost:8080'}/reset-password/${resetToken}`;
        console.log('[Dev] Password reset link:', resetUrl);

        res.json({
            message: 'Password reset link sent! Check your email (or console in dev mode).',
            ...(process.env.NODE_ENV !== 'production' && { resetToken, resetUrl })
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// @desc    Reset password with token
// @route   POST /api/auth/reset-password/:token
// @access  Public
const resetPassword = async (req, res) => {
    try {
        const hashedToken = crypto.createHash('sha256').update(req.params.token).digest('hex');
        const user = await User.findOne({
            passwordResetToken: hashedToken,
            passwordResetExpires: { $gt: Date.now() },
        });

        if (!user) return res.status(400).json({ message: 'Reset token is invalid or has expired.' });

        const { password } = req.body;
        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(password, salt);
        user.passwordResetToken = null;
        user.passwordResetExpires = null;
        user.passwordResetReason = null;
        await User.save(user);

        res.json({ message: 'Password reset successful. You can now log in.' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};


const ensureOtpTable=async()=>pool.query(`CREATE TABLE IF NOT EXISTS vendor_otps (phone VARCHAR(20) PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, attempts INT DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW())`);
// POST /api/auth/vendor/request-otp {phone} — no password, SMS code only
const requestVendorOtp=async(req,res)=>{try{
 const phone=normalizePhone(req.body.phone); if(!phone) return res.status(400).json({message:'Enter a valid Kenyan phone number e.g. 0712345678'});
 await ensureOtpTable();
 const {rows}=await pool.query('SELECT created_at FROM vendor_otps WHERE phone=$1',[phone]);
 if(rows[0] && Date.now()-new Date(rows[0].created_at).getTime()<60000) return res.status(429).json({message:'Wait 1 minute before requesting another code'});
 const code=generateOtp();
 await pool.query(`INSERT INTO vendor_otps(phone,code_hash,expires_at,attempts,created_at) VALUES($1,$2,$3,0,NOW()) ON CONFLICT(phone) DO UPDATE SET code_hash=$2,expires_at=$3,attempts=0,created_at=NOW()`,[phone,hashOtp(phone,code),new Date(Date.now()+OTP_TTL_MS)]);
 await sendSMS(phone,`Your Jeien vendor code is ${code}. Valid 10 minutes. Do not share it.`);
 res.json({message:'Code sent by SMS',phone,expiresInSeconds:600});
}catch(e){res.status(500).json({message:e.message});}};
// POST /api/auth/vendor/verify-otp {phone,code,name?,storeName?,storeDescription?}
// Creates vendor on first verify, logs in existing vendor. No password ever.
const verifyVendorOtp=async(req,res)=>{try{
 const phone=normalizePhone(req.body.phone); const code=String(req.body.code||'').trim();
 if(!phone||!/^\d{6}$/.test(code)) return res.status(400).json({message:'Phone and 6-digit code required'});
 await ensureOtpTable();
 const {rows}=await pool.query('SELECT * FROM vendor_otps WHERE phone=$1',[phone]); const rec=rows[0];
 if(!rec||new Date(rec.expires_at)<new Date()) return res.status(401).json({message:'Code expired, request a new one'});
 if(rec.attempts>=MAX_ATTEMPTS) return res.status(429).json({message:'Too many attempts, request a new code'});
 if(!verifyOtpHash(phone,code,rec.code_hash)){await pool.query('UPDATE vendor_otps SET attempts=attempts+1 WHERE phone=$1',[phone]);return res.status(401).json({message:'Wrong code'});}
 await pool.query('DELETE FROM vendor_otps WHERE phone=$1',[phone]);
 let user=await User.findOne({phone,role:'vendor'})||await User.findOne({phone:phone.replace('+',''),role:'vendor'})||await User.findOne({phone:'0'+phone.slice(4),role:'vendor'});
 if(user && user.role!=='vendor') return res.status(409).json({message:'Phone already registered as buyer/admin'});
 if(!user){
   const auto=await Setting.findOne({key:'auto_approve_vendors'}).catch(()=>null);
   user=await User.create({name:req.body.name||req.body.storeName||'Jeien Vendor',email:req.body.email||null,password:null,phone,role:'vendor',storeName:req.body.storeName||req.body.name||'My Store',storeDescription:req.body.storeDescription||'',vendorStatus:auto&&auto.value===true?'approved':'pending',isVerified:true});
 } else { user.isVerified=true; if(req.body.storeName)user.storeName=req.body.storeName; if(req.body.name)user.name=req.body.name; user=await User.save(user); }
 res.json({_id:user._id,name:user.name,email:user.email,phone:user.phone,role:user.role,vendorStatus:user.vendorStatus,storeName:user.storeName,token:generateToken(user._id),nextStep:'Upload your first product: POST /api/products/quick (photos, name, price, description)'});
}catch(e){res.status(500).json({message:e.message});}};

// POST /api/auth/vendor/phone-login {phone,name?,storeName?,storeDescription?}
// Phone number only: no password, no OTP. Creates the vendor on first use,
// logs in afterwards. WARNING: knowing a number is enough to act as that
// vendor (impersonation risk) — rate-limited, new vendors pending, products
// pending approval. OTP endpoints above remain as the verified option.
const vendorPhoneLogin=async(req,res)=>{try{
 const {user,created}=await phoneOnlyVendorLogin({User,body:req.body});
 if(created) notify('new_vendor',`New Vendor: ${user.name}`,`${user.phone} registered as a vendor (phone-only, unverified).`,{userId:user._id});
 await ActionLog.create({user:user._id,emailAttempted:user.phone,action:'login_success',status:'success',ipAddress:req.ip||'0.0.0.0',deviceInfo:req.headers['user-agent']||'Unknown Device'}).catch(()=>{});
 res.status(created?201:200).json({_id:user._id,name:user.name,email:user.email,phone:user.phone,role:user.role,vendorStatus:user.vendorStatus,isVerified:user.isVerified,storeName:user.storeName,token:generateToken(user._id),authMethod:'phone_only',created,nextStep:'Upload your first product: POST /api/products/quick (photos, name, price, description). Products appear on jeien.com after approval.'});
}catch(e){res.status(e.status||500).json({message:e.message});}};

module.exports = { vendorPhoneLogin, requestVendorOtp, verifyVendorOtp, registerUser, loginUser, getUserProfile, updateProfile, forgotPassword, resetPassword };
