const { darajaGet, formatDarajaError } = require('./darajaHttp');

const getMpesaToken = async () => {
    const consumerKey = process.env.MPESA_CONSUMER_KEY;
    const consumerSecret = process.env.MPESA_CONSUMER_SECRET;
    const url =
        process.env.MPESA_ENV === 'production'
            ? 'https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials'
            : 'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials';

    const auth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');

    try {
        // darajaGet falls back default -> IPv6 -> IPv4 on network errors
        // (production host has no IPv4 route; IPv6 reaches Daraja).
        const response = await darajaGet(url, {
            headers: {
                Authorization: `Basic ${auth}`,
            },
        });
        return response.data.access_token;
    } catch (error) {
        // Status + message only, never the credentials. formatDarajaError
        // is never empty (the old log printed a blank for route timeouts).
        console.error('M-Pesa Token Error:', formatDarajaError(error));
        throw new Error('Failed to get M-Pesa token');
    }
};

module.exports = getMpesaToken;
