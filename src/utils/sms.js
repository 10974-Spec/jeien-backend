const sendSMS = async (to, message) => {
    try {
        // SMS is optional/future config: unconfigured means skip quietly.
        // Checkout/notifications must never depend on or fail because of SMS.
        if (!process.env.AFRICASTALKING_API_KEY || !process.env.AFRICASTALKING_USERNAME) {
            return { skipped: true, reason: 'sms_not_configured' };
        }

        const credentials = {
            apiKey: process.env.AFRICASTALKING_API_KEY,
            username: process.env.AFRICASTALKING_USERNAME,
        };
        const AfricasTalking = require('africastalking')(credentials);
        const sms = AfricasTalking.SMS;

        const options = {
            to: [to],
            message: message,
            from: process.env.AFRICASTALKING_SENDER_ID || undefined
        };

        await sms.send(options);
        console.log(`SMS sent to ${to}`);
        return { sent: true };
    } catch (error) {
        console.error('SMS Error:', error);
        // Fail-soft: never throw into checkout/payment flows.
        return { skipped: true, reason: 'sms_failed' };
    }
};

module.exports = sendSMS;
