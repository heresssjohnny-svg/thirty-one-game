// server/authLimits.js - Limits on sign-in tries, sign-ups, recovery emails and recovery-code guesses.
//
// Kept in memory like the other limits (guest.js, friends.js): a restart clears them.
// Nothing here reads or writes the database, so there is no migration.

const net = require('net');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// Every limit in one place. max = how many are allowed inside each window.
const LIMITS = {
    loginFailPerAccountIp: { max: 10, windowMs: 15 * MIN },  // wrong passwords, one account from one network
    loginFailPerIp:        { max: 40, windowMs: 15 * MIN },  // wrong passwords, one network, any account
    loginFailPerAccount:   { max: 60, windowMs: 15 * MIN },  // wrong passwords, one account, any network
    registerTryPerIp:      { max: 40, windowMs: HOUR },      // sign-up attempts, including typos
    registerDonePerIp:     { max: 10, windowMs: HOUR },      // accounts actually made
    recoverPerAccount:     { max: 3,  windowMs: HOUR },      // recovery emails to one account
    recoverPerIp:          { max: 10, windowMs: HOUR },      // recovery requests from one network
    recoverAll:            { max: 60, windowMs: HOUR },      // recovery emails in total (protects the Gmail sender)
    resetFailPerIp:        { max: 20, windowMs: HOUR },      // wrong recovery codes from one network
    deleteAskPerIp:        { max: 5,  windowMs: HOUR },      // deletion requests from one network
    deleteAskAll:          { max: 30, windowMs: HOUR }       // deletion-request emails in total
};
const WRONG_CODES_PER_CODE = 5;   // after this many wrong guesses the emailed code stops working
const MAX_KEYS = 20000;           // memory cap for each limit

class Counter {
    constructor({ max, windowMs }) { this.max = max; this.windowMs = windowMs; this.map = new Map(); }
    live(key, now) {
        const rec = this.map.get(key);
        if (rec && now >= rec.resetAt) { this.map.delete(key); return null; }
        return rec || null;
    }
    // Seconds until this key may try again; 0 = allowed now
    wait(key, now = Date.now()) {
        const rec = this.live(key, now);
        return rec && rec.n >= this.max ? Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) : 0;
    }
    hit(key, now = Date.now()) {
        let rec = this.live(key, now);
        if (!rec) {
            if (this.map.size >= MAX_KEYS) this.prune(now);
            rec = { n: 0, resetAt: now + this.windowMs };
            this.map.set(key, rec);
        }
        rec.n += 1;
    }
    unhit(key) {
        const rec = this.map.get(key);
        if (rec && rec.n > 0) rec.n -= 1;
    }
    clear(key) { this.map.delete(key); }
    prune(now) {
        for (const [k, v] of this.map) if (now >= v.resetAt) this.map.delete(k);
        // Still full: drop the oldest tenth, so a flood of new addresses can't grow memory
        if (this.map.size >= MAX_KEYS) {
            let drop = Math.ceil(MAX_KEYS / 10);
            for (const k of this.map.keys()) { this.map.delete(k); if (--drop <= 0) break; }
        }
    }
}

const counters = {};
for (const name of Object.keys(LIMITS)) counters[name] = new Counter(LIMITS[name]);

setInterval(() => { const now = Date.now(); Object.values(counters).forEach(c => c.prune(now)); }, 10 * MIN).unref();

// ---- who is asking ----------------------------------------------------------------------------
const plainIp = (ip) => String(ip || '').trim().replace(/^::ffff:/i, '');

function isLocalPeer(ip) {
    return ip === '::1' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || /^f[cd]/i.test(ip);
}

// X-Forwarded-For counts only when the connection comes from our own proxy (Caddy on this machine).
// The proxy writes the last entry, so anything a caller puts in front of it is ignored.
function callerIp(req) {
    const peer = plainIp(req.socket && req.socket.remoteAddress);
    let ip = peer;
    if (!peer || isLocalPeer(peer)) {
        const last = plainIp(String(req.headers['x-forwarded-for'] || '').split(',').pop());
        if (net.isIP(last)) ip = last;
    }
    return ip || 'unknown';
}

// One home or phone holds a whole IPv6 /64, so count it as one network
function networkOf(req) {
    const ip = callerIp(req);
    if (net.isIP(ip) !== 6) return ip;
    const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
    return full.slice(0, 4).map(p => p.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// ---- answers ----------------------------------------------------------------------------------
function waitText(seconds) {
    const minutes = Math.ceil(seconds / 60);
    return minutes <= 1 ? 'in a minute' : `in ${minutes} minutes`;
}

function tooMany(res, seconds, what) {
    res.set('Retry-After', String(seconds));
    return res.status(429).json({ error: `${what} Please try again ${waitText(seconds)}.` });
}

// Longest wait among [counterName, key] pairs; 0 = all allowed
function waitFor(...pairs) {
    return Math.max(0, ...pairs.map(([name, key]) => counters[name].wait(key)));
}
const hit = (...pairs) => pairs.forEach(([name, key]) => counters[name].hit(key));
const unhit = (...pairs) => pairs.forEach(([name, key]) => counters[name].unhit(key));
const clear = (...pairs) => pairs.forEach(([name, key]) => counters[name].clear(key));

// ---- wrong guesses per emailed code -------------------------------------------------------------
const wrongCodes = new Map(); // userId -> wrong guesses against the current code
const newCode = (userId) => { wrongCodes.delete(String(userId)); };
// Returns true when the code has now had too many wrong guesses and must be cancelled
function wrongCode(userId) {
    const id = String(userId);
    const n = (wrongCodes.get(id) || 0) + 1;
    if (n >= WRONG_CODES_PER_CODE) { wrongCodes.delete(id); return true; }
    wrongCodes.set(id, n);
    return false;
}

module.exports = { LIMITS, WRONG_CODES_PER_CODE, Counter, callerIp, networkOf, tooMany, waitFor, hit, unhit, clear, newCode, wrongCode };
