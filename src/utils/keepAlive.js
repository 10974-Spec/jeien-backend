/**
 * keepAlive.js
 *
 * The backend runs on Scaleway under PM2 now — it does not spin down, so
 * the old Render free-tier self-ping (which was hitting a dead Render
 * service and logging 503s) is gone. This is a no-op unless KEEPALIVE_URL
 * is explicitly set in the environment, in which case that URL is pinged
 * every 14 minutes.
 */

const https = require('https');
const http  = require('http');

const PING_INTERVAL_MS = 14 * 60 * 1000; // 14 minutes

// Only an explicit, valid http(s) KEEPALIVE_URL enables pinging.
function resolveKeepAliveUrl(env = process.env) {
    const raw = String(env.KEEPALIVE_URL || '').trim();
    if (!raw) return null;
    try {
        const url = new URL(raw);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.toString();
    } catch (_) {
        return null;
    }
}

function pingServer(url) {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, (res) => {
        console.log(`[KeepAlive] Ping \u2192 ${url} — HTTP ${res.statusCode}`);
        res.resume(); // drain body so socket is released
    });

    req.on('error', (err) => {
        console.warn(`[KeepAlive] Ping error: ${err.message}`);
    });

    req.setTimeout(10_000, () => {
        req.destroy();
        console.warn('[KeepAlive] Ping timed out (10s)');
    });
}

/**
 * Start the keep-alive loop if KEEPALIVE_URL is set; otherwise no-op.
 * Returns the interval handle, or null when disabled.
 */
function startKeepAlive() {
    const url = resolveKeepAliveUrl();
    if (!url) {
        console.log('[KeepAlive] Disabled — KEEPALIVE_URL not set (Scaleway/PM2 does not spin down).');
        return null;
    }

    console.log(`[KeepAlive] Started — pinging ${url} every ${PING_INTERVAL_MS / 60_000} min`);

    // Immediate ping on boot to warm the DB connection pool fast
    pingServer(url);

    const timer = setInterval(() => pingServer(url), PING_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
}

module.exports = { startKeepAlive, resolveKeepAliveUrl };
