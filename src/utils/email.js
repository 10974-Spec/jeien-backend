const nodemailer = require('nodemailer');

/**
 * Send an email using the configured SMTP credentials.
 * Falls back gracefully if credentials are missing.
 *
 * @param {object} options
 * @param {string} options.email   - Recipient address
 * @param {string} options.subject - Email subject
 * @param {string} options.message - Plain-text body
 * @param {string} [options.html]  - HTML body (optional)
 */
const sendEmail = async ({ email, subject, message, html }) => {
    const host = process.env.SMTP_HOST || 'smtp.gmail.com';
    const port = parseInt(process.env.SMTP_PORT || '587', 10);
    const user = process.env.SMTP_USER || process.env.EMAIL_FROM;
    const pass = process.env.SMTP_PASS || process.env.EMAIL_PASS;

    // Email is optional/future config (configured later): unconfigured or
    // failing email is fail-soft and must never fail checkout or an order.
    if (!email || !user || !pass) {
        return { skipped: true, reason: 'email_not_configured' };
    }
    try {
        const transporter = nodemailer.createTransport({
            host,
            port,
            secure: port === 465,
            auth: { user, pass },
        });
        await transporter.sendMail({
            from: `"Jeien Support" <${user}>`,
            to: email,
            subject,
            text: message,
            html: html || message,
        });
        console.log(`[sendEmail] Email sent to ${email}: ${subject}`);
        return { sent: true };
    } catch (error) {
        console.error('[sendEmail] failed (fail-soft):', error.message);
        return { skipped: true, reason: 'email_failed' };
    }
};

module.exports = { sendEmail };
