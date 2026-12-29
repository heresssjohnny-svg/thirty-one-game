// server/ledgerActivity.js - the lifetime ledger's activity log.
// Each player has their own entries (ledger_activity, newest 100 kept), worded for them, with account names:
//   transfer  a debt was moved between players (all three get an entry; the two who didn't do it are also told
//             on screen, or by push / next time they open the app)
//   debt      match pot or side bet, paid = confirmed payment, credit = manual credit, admin = changed by an admin
// Entries caused by someone else start as unseen (badge on the Ledger button); own actions and match results don't.
//   GET  /api/ledger/activity -> { items:[{id, kind, text, amount, at, isNew}], unseen }
//   POST /api/ledger/seen {upTo}
// Sockets get { type:'LEDGER_ACTIVITY', unseen } when something is added.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('./db');
const config = require('./config');

const sql = typeof db.prepare === 'function' ? db : db.db;
const KEEP = 100;
const router = express.Router();

sql.exec(`
  CREATE TABLE IF NOT EXISTS ledger_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_ledger_activity_user ON ledger_activity(user_id, id);
`);

const isReal = id => !!id && !String(id).startsWith('gst_') && !String(id).startsWith('usr_guest_');
const money = n => '$' + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
function nameOf(id) {
    try { return (sql.prepare('SELECT username FROM users WHERE id = ?').get(String(id)) || {}).username || 'a player'; } catch (e) { return 'a player'; }
}
function unseen(userId) {
    try { return sql.prepare('SELECT COUNT(*) AS n FROM ledger_activity WHERE user_id = ? AND seen = 0').get(String(userId)).n; } catch (e) { return 0; }
}
function eachSocket(userId, fn) {
    const wss = global.blitz31Wss;
    if (!wss || !wss.clients) return;
    wss.clients.forEach(ws => { if (ws && ws.readyState === 1 && String(ws.userId || '') === String(userId)) { try { fn(ws); } catch (e) {} } });
}
function add(userId, kind, text, amount, own) {
    if (!isReal(userId)) return;
    try {
        sql.prepare('INSERT INTO ledger_activity (user_id, kind, text, amount, created_at, seen) VALUES (?,?,?,?,?,?)')
            .run(String(userId), kind, text, Number(amount) || 0, Date.now(), own ? 1 : 0);
        sql.prepare(`DELETE FROM ledger_activity WHERE user_id = ? AND id <= (
            SELECT id FROM ledger_activity WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ${KEEP})`).run(String(userId), String(userId));
        const msg = JSON.stringify({ type: 'LEDGER_ACTIVITY', unseen: unseen(userId) });
        eachSocket(userId, ws => ws.send(msg));
    } catch (e) { console.error('[LedgerActivity] add failed:', e.message); }
}
// send fresh lifetime balances to these players' open sockets
function refresh(ids) {
    ids.filter(isReal).forEach(id => {
        const balances = db.getLifetimeBalances(id) || [];
        const msg = JSON.stringify({ type: 'LIFETIME_LEDGER_DATA', balances, ledger: balances, debts: balances });
        eachSocket(id, ws => ws.send(msg));
    });
}

// viaId moved what fromId owed them over to toId (whom viaId owed)
function transfer(viaId, fromId, toId, amount) {
    if (!viaId || !fromId || !toId) return;
    const via = nameOf(viaId), from = nameOf(fromId), to = nameOf(toId), amt = money(amount);
    const toDebtor = `${via} transferred your ${amt} debt to ${to}. You now owe that ${amt} to ${to} instead of ${via}.`;
    const toCreditor = `${via} transferred a ${amt} debt to you. ${from} now owes you that ${amt} instead of ${via}.`;
    add(viaId, 'transfer', `You transferred ${from}'s ${amt} debt to ${to}.`, amount, true);
    add(fromId, 'transfer', toDebtor, amount, false);
    add(toId, 'transfer', toCreditor, amount, false);
    const { notify } = require('./paymentClaims');
    [[fromId, toDebtor], [toId, toCreditor]].forEach(([id, text]) => {
        if (isReal(id)) notify(id, { type: 'LEDGER_TRANSFER', text }, `🔄 ${text}`);
    });
    refresh([viaId, fromId, toId]);
}
function debt(debtorId, creditorId, amount, side) {
    const what = side ? 'side bet' : 'match';
    add(debtorId, 'debt', `You lost a ${what} to ${nameOf(creditorId)}: you owe ${money(amount)}.`, amount, true);
    add(creditorId, 'debt', `You won a ${what} against ${nameOf(debtorId)}: they owe you ${money(amount)}.`, amount, true);
}
function paid(debtorId, creditorId, amount) {
    add(debtorId, 'paid', `${nameOf(creditorId)} confirmed your ${money(amount)} payment.`, amount, false);
    add(creditorId, 'paid', `You confirmed a ${money(amount)} payment from ${nameOf(debtorId)}.`, amount, true);
}
function credit(debtorId, creditorId, amount) {
    add(debtorId, 'credit', `${nameOf(creditorId)} credited you ${money(amount)}.`, amount, false);
    add(creditorId, 'credit', `You credited ${nameOf(debtorId)} ${money(amount)}.`, amount, true);
}
// an admin edited the pair's balance: say what it is now
function admin(aId, bId) {
    [[aId, bId], [bId, aId]].forEach(([me, other]) => {
        const row = (db.getLifetimeBalances(me) || []).find(r => String(r.other_id) === String(other));
        const net = row ? Number(row.net) : 0, who = nameOf(other);
        const now = Math.abs(net) < 0.005 ? 'it is now settled' : net > 0 ? `${who} now owes you ${money(net)}` : `you now owe ${who} ${money(-net)}`;
        add(me, 'admin', `An admin changed your balance with ${who}: ${now}.`, Math.abs(net), false);
    });
}
function adminWipe() {
    const ids = new Set();
    try { sql.prepare('SELECT debtor_id, creditor_id FROM lifetime_ledger WHERE amount > 0').all().forEach(r => { ids.add(r.debtor_id); ids.add(r.creditor_id); }); } catch (e) {}
    return () => ids.forEach(id => add(id, 'admin', 'An admin cleared all lifetime balances.', 0, false));
}
function forget(userId) {
    try { sql.prepare('DELETE FROM ledger_activity WHERE user_id = ?').run(String(userId)); } catch (e) {}
}

function authId(req) {
    const h = String((req.headers && req.headers.authorization) || '');
    if (!/^Bearer\s+\S+/.test(h)) return null;
    try {
        const d = jwt.verify(h.split(/\s+/)[1], config.JWT_SECRET);
        const id = d && (d.userId || d.id);
        return isReal(id) && !d.guest ? String(id) : null;
    } catch (e) { return null; }
}
router.get('/ledger/activity', (req, res) => {
    const me = authId(req);
    if (!me) return res.status(401).json({ error: 'Sign in first.' });
    const items = sql.prepare('SELECT id, kind, text, amount, created_at, seen FROM ledger_activity WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(me, KEEP)
        .map(r => ({ id: r.id, kind: r.kind, text: r.text, amount: r.amount, at: r.created_at, isNew: !r.seen }));
    res.set('Cache-Control', 'no-store');
    res.json({ items, unseen: unseen(me) });
});
router.post('/ledger/seen', (req, res) => {
    const me = authId(req);
    if (!me) return res.status(401).json({ error: 'Sign in first.' });
    sql.prepare('UPDATE ledger_activity SET seen = 1 WHERE user_id = ? AND id <= ?').run(me, Number(req.body && req.body.upTo) || 0);
    res.json({ unseen: unseen(me) });
});

module.exports = { router, transfer, debt, paid, credit, admin, adminWipe, forget };
