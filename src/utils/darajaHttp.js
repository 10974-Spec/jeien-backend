// Daraja (Safaricom M-Pesa) HTTP with address-family fallback.
//
// The production host has no IPv4 route (ENETUNREACH) but IPv6 works, so
// a default-family request can hang/fail with an empty error message
// while family:6 succeeds. Every Daraja call therefore tries, in order:
// default family, then IPv6 (family 6), then IPv4 (family 4) — retrying
// ONLY on network errors where no response was received. If Daraja
// actually answered (4xx/5xx), that answer is final: retrying an STK
// push that reached Safaricom could prompt the customer twice.
//
// Fail-closed: if every attempt fails, the last error is thrown and no
// payment state changes. Logs carry status/code/message only — never
// headers, credentials, or request bodies.
const axios = require('axios');

const DEFAULT_TIMEOUT_MS = 10000;
const FAMILY_ATTEMPTS = [undefined, 6, 4];

// Human-readable, never-empty summary of a Daraja/axios error. The old
// logging printed `error.response?.data || error.message`, which was an
// empty string for the IPv4-route timeouts and hid the real cause.
const describeDarajaError = (error) => {
    const status = error?.response?.status || null;
    const code = error?.code || null;
    const data = error?.response?.data;
    let message = (data && typeof data === 'object' && (data.errorMessage || data.ResultDesc || data.message))
        || (typeof data === 'string' && data)
        || error?.message
        || '';
    message = String(message).trim();
    if (!message) {
        message = code
            ? `network error (${code}, no response from Daraja)`
            : 'network error (no response from Daraja)';
    }
    return { status, code, message };
};

const formatDarajaError = (error) => {
    const { status, code, message } = describeDarajaError(error);
    return `status=${status ?? 'none'} code=${code ?? 'none'} message=${message}`;
};

// Path only (no query string) so logs stay free of anything sensitive.
const safePath = (url) => {
    try { return new URL(url).pathname; } catch (_) { return '(daraja url)'; }
};

const createDarajaHttp = (httpClient) => {
    const darajaRequest = async (method, url, data, config = {}) => {
        const timeout = config.timeout || DEFAULT_TIMEOUT_MS;
        let lastError = null;
        for (let i = 0; i < FAMILY_ATTEMPTS.length; i++) {
            const family = FAMILY_ATTEMPTS[i];
            const attemptConfig = { ...config, timeout };
            if (family !== undefined) attemptConfig.family = family;
            else delete attemptConfig.family;
            try {
                if (String(method).toLowerCase() === 'get') {
                    return await httpClient.get(url, attemptConfig);
                }
                return await httpClient.post(url, data, attemptConfig);
            } catch (error) {
                lastError = error;
                // Daraja answered: do not retry on another family.
                if (error?.response) throw error;
                const next = FAMILY_ATTEMPTS[i + 1];
                console.warn(
                    `[Daraja] ${String(method).toUpperCase()} ${safePath(url)} `
                    + `family=${family ?? 'default'} failed: ${formatDarajaError(error)}`
                    + (next !== undefined ? ` — retrying family=${next}` : ' — no more fallbacks')
                );
            }
        }
        throw lastError;
    };
    return {
        darajaRequest,
        darajaGet: (url, config) => darajaRequest('get', url, undefined, config),
        darajaPost: (url, data, config) => darajaRequest('post', url, data, config),
    };
};

const { darajaRequest, darajaGet, darajaPost } = createDarajaHttp(axios);

module.exports = {
    darajaRequest,
    darajaGet,
    darajaPost,
    createDarajaHttp,
    describeDarajaError,
    formatDarajaError,
    FAMILY_ATTEMPTS,
    DEFAULT_TIMEOUT_MS,
};
