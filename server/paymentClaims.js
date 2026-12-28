// server/paymentClaims.js - "I paid you" claims survive until the creditor answers.
// wsHandler's MARK_DEBT_PAID saves each claim here; a 5 s watcher keeps prompting the creditor on every open
// socket of theirs (again every 45 s while it is unanswered, and right away when they come online), and sends
// them one web push when the claim is new. RESPOND_MARK_PAID resolves it. The debtor is told the answer
// (confirmed / denied) live, or the next time they come online, plus a push for a denial.
// Claims older than 30 days expire.
// One debt can only be settled once: a debtor has at most one open claim per creditor (session and lifetime
// together, they are the same money), a claim is capped at what is owed when it is sent (owedNow) and again
// when it is confirmed, and a confirmed lifetime payment also settles the tables' session balance
// (settleSessions), so the same debt can't be marked paid a second time from the other ledger.
const db = require('./db');
const sql = typeof db.prepare === 'function' ? db : db.db;

sql.exec(`
  CREATE TABLE IF NOT EXISTS payment_claims (
    id TEXT PRIMARY KEY, scope TEXT, code TEXT, debtor_id TEXT, debtor_name TEXT,
    creditor_id TEXT NOT NULL, creditor_name TEXT, amount REAL NOT NULL,
    created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', resolved_at INTEGER, pushed INTEGER DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_claims_creditor ON payment_claims(creditor_id, status);
  CREATE TABLE IF NOT EXISTS payment_notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, delivered INTEGER DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_notices_user ON payment_notices(user_id, delivered);
`);

// Duplicates saved before the one-open-claim rule: keep the newest per debtor + creditor
try {
    sql.prepare(`UPDATE payment_claims SET status = 'duplicate', resolved_at = ? WHERE status = 'pending' AND debtor_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM payment_claims n WHERE n.status = 'pending' AND n.debtor_id = payment_claims.debtor_id
                    AND n.creditor_id = payment_claims.creditor_id AND n.rowid > payment_claims.rowid)`).run(Date.now());
} catch (e) { console.error('[Claims] duplicate cleanup failed:', e.message); }

const REPROMPT_MS = 45 * 1000;
const EXPIRE_MS = 30 * 24 * 3600 * 1000;
let push = null;
try { push = require('./push'); } catch (e) {}

function socketsOf(userId) {
    const out = [];
    const wss = global.blitz31Wss;
    if (!wss || !wss.clients || !userId) return out;
    wss.clients.forEach(ws => { if (ws && ws.readyState === 1 && String(ws.userId || '') === String(userId)) out.push(ws); });
    return out;
}
function send(ws, obj) { try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; } }

function save(req) {
    if (!req || !req.requestId || !req.creditorId) return false;
    try {
        sql.prepare(`INSERT OR IGNORE INTO payment_claims (id, scope, code, debtor_id, debtor_name, creditor_id, creditor_name, amount, created_at)
                     VALUES (?,?,?,?,?,?,?,?,?)`).run(req.requestId, req.scope, req.code || null, req.debtorId || null, req.debtorUsername || null,
            String(req.creditorId), req.creditorUsername || null, Number(req.amount), req.createdAt || Date.now());
        return true;
    } catch (e) { console.error('[Claims] save failed:', e.message); return false; }
}
function rowToReq(r) {
    return { requestId: r.id, scope: r.scope, code: r.code, debtorId: r.debtor_id, debtorUsername: r.debtor_name,
        creditorId: r.creditor_id, creditorUsername: r.creditor_name, amount: Number(r.amount), createdAt: r.created_at };
}
function load(id) {
    try { const r = sql.prepare("SELECT * FROM payment_claims WHERE id = ? AND status = 'pending'").get(String(id || '')); return r ? rowToReq(r) : null; } catch (e) { return null; }
}
// returns true only for the first answer (stops double-applying a confirm)
function resolve(id, confirmed) {
    try {
        return sql.prepare("UPDATE payment_claims SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
            .run(confirmed ? 'confirmed' : 'denied', Date.now(), String(id)).changes > 0;
    } catch (e) { return true; }
}
function isResolved(id) {
    try { const r = sql.prepare('SELECT status FROM payment_claims WHERE id = ?').get(String(id)); return !!(r && r.status !== 'pending'); } catch (e) { return false; }
}
// the debtor's unanswered claim to this creditor, if any (either ledger)
function findOpen(debtorId, creditorId) {
    if (!debtorId || !creditorId) return null;
    try {
        const r = sql.prepare("SELECT * FROM payment_claims WHERE debtor_id = ? AND creditor_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
            .get(String(debtorId), String(creditorId));
        return r ? rowToReq(r) : null;
    } catch (e) { return null; }
}

const cents = n => Math.round((Number(n) || 0) * 100) / 100;
const lc = s => String(s || '').trim().toLowerCase();
// Net session debt (match + side bets) at one table, with the names the table's ledger uses.
// party = { id, name }: matched by account, or by handle when a ledger name has no account.
function sessionOwed(lobby, debtor, creditor) {
    const { resolveUserId } = require('./game/lobbyManager');
    const is = (name, who) => {
        const uid = who.id ? resolveUserId(lobby, name) : null;
        return uid ? String(uid) === String(who.id) : !!who.name && lc(name) === lc(who.name);
    };
    const out = { amount: 0, debtorName: null, creditorName: null };
    [lobby && lobby.mainGameLedger, lobby && lobby.sideBetLedger].forEach(L => {
        for (const d in L || {}) for (const c in L[d]) {
            const amt = Number(L[d][c]) || 0;
            if (is(d, debtor) && is(c, creditor)) { out.amount += amt; out.debtorName = d; out.creditorName = c; }
            else if (is(d, creditor) && is(c, debtor)) out.amount -= amt;
        }
    });
    out.amount = Math.max(0, cents(out.amount));
    return out;
}
function lifetimeOwed(debtorId, creditorId) {
    if (!debtorId || !creditorId) return 0;
    const r = sql.prepare('SELECT amount FROM lifetime_ledger WHERE debtor_id = ? AND creditor_id = ?').get(String(debtorId), String(creditorId));
    return Math.max(0, cents(r && r.amount));
}
// What the debtor of a claim owes its creditor right now, in the ledger the claim is about
function owedNow(req, lobby) {
    if (req.scope === 'session' && lobby) {
        return sessionOwed(lobby, { id: req.debtorId, name: req.debtorUsername }, { id: req.creditorId, name: req.creditorUsername }).amount;
    }
    return lifetimeOwed(req.debtorId, req.creditorId);
}
// A lifetime payment was applied: take it off the open tables' session balances too (lifetime is not touched
// again: the same amount is booked as already persisted). Returns the tables that changed.
// Also used for both old debts of a lifetime transfer (transferred = true).
function settleSessions(req, amount, transferred = false) {
    const { lobbies, addLedgerHistory } = require('./game/lobbyManager');
    const { recordDebt } = require('./game/ledger');
    const changed = [];
    let left = cents(amount);
    Object.values(lobbies).forEach(lobby => {
        if (!lobby || left <= 0) return;
        const s = sessionOwed(lobby, { id: req.debtorId }, { id: req.creditorId });
        const amt = cents(Math.min(left, s.amount));
        if (amt <= 0) return;
        left = cents(left - amt);
        recordDebt(lobby.mainGameLedger || (lobby.mainGameLedger = {}), s.creditorName, s.debtorName, amt);
        const saved = lobby.persistedLifetimeLedger || (lobby.persistedLifetimeLedger = { main: {}, side: {}, loggedSide: {} });
        recordDebt(saved.main || (saved.main = {}), s.creditorName, s.debtorName, amt);
        addLedgerHistory(lobby, transferred
            ? `🔄 Transferred: $${amt.toFixed(2)} that ${s.debtorName} owed ${s.creditorName} moved in the lifetime ledger`
            : `✅ Paid: ${s.debtorName} paid ${s.creditorName} $${amt.toFixed(2)} (lifetime ledger)`, transferred ? 'transfer' : 'credit');
        changed.push(lobby);
    });
    return changed;
}

// tell a user something now, or store it until they are online
function notify(userId, payload, pushText) {
    if (!userId) return;
    const socks = socketsOf(userId);
    if (socks.length) socks.forEach(ws => send(ws, payload));
    else {
        try { sql.prepare('INSERT INTO payment_notices (user_id, payload, created_at) VALUES (?,?,?)').run(String(userId), JSON.stringify(payload), Date.now()); } catch (e) {}
        if (pushText && push && typeof push.sendToUser === 'function') {
            try { push.sendToUser(userId, { title: 'Blitz 31', body: pushText, url: '/', tag: 'pay-' + (payload.requestId || '') }, { kind: 'payment-result' }); } catch (e) {}
        }
    }
}

function promptPayload(r) {
    return { type: 'PAYMENT_CONFIRM_PROMPT', requestId: r.id, scope: r.scope, code: r.code, debtorId: r.debtor_id,
        debtorUsername: r.debtor_name, creditorId: r.creditor_id, creditorUsername: r.creditor_name, amount: Number(r.amount) };
}
function tick() {
    const now = Date.now();
    try { sql.prepare("UPDATE payment_claims SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND created_at < ?").run(now, now - EXPIRE_MS); } catch (e) {}
    let rows = [];
    try { rows = sql.prepare("SELECT * FROM payment_claims WHERE status = 'pending' ORDER BY created_at").all(); } catch (e) { return; }
    rows.forEach(r => {
        const socks = socketsOf(r.creditor_id);
        socks.forEach(ws => {
            const seen = ws.__claimPrompted || (ws.__claimPrompted = {});
            if (seen[r.id] && now - seen[r.id] < REPROMPT_MS) return;
            if (send(ws, promptPayload(r))) seen[r.id] = now;
        });
        if (!socks.length && !r.pushed && push && typeof push.sendToUser === 'function') {
            try {
                push.sendToUser(r.creditor_id, { title: 'Blitz 31 💸', body: `${r.debtor_name || 'A player'} marked $${Number(r.amount).toFixed(2)} as paid to you. Open the app to confirm or deny.`, url: '/', tag: 'claim-' + r.id }, { kind: 'payment-claim' });
                sql.prepare('UPDATE payment_claims SET pushed = 1 WHERE id = ?').run(r.id);
            } catch (e) {}
        }
    });
    // deliver stored results to people who are back online
    let notes = [];
    try { notes = sql.prepare('SELECT * FROM payment_notices WHERE delivered = 0 ORDER BY id LIMIT 200').all(); } catch (e) { return; }
    notes.forEach(n => {
        const socks = socketsOf(n.user_id);
        if (!socks.length) return;
        let p = null; try { p = JSON.parse(n.payload); } catch (e) {}
        if (p) socks.forEach(ws => send(ws, p));
        try { sql.prepare('UPDATE payment_notices SET delivered = 1 WHERE id = ?').run(n.id); } catch (e) {}
    });
    try { sql.prepare('DELETE FROM payment_notices WHERE delivered = 1 AND created_at < ?').run(now - EXPIRE_MS); } catch (e) {}
}

function startPaymentClaims() {
    const t = setInterval(tick, 5000);
    if (t.unref) t.unref();
    console.log('[Claims] running');
}

module.exports = { save, load, findOpen, owedNow, settleSessions, resolve, isResolved, notify, startPaymentClaims, tick };
