// public/js/ledgerActivity.js - activity log under the lifetime balances (server/ledgerActivity.js).
// Lists transfers, payments, credits and match results; new entries caused by other players are marked NEW and
// counted on the menu's Ledger button. A debt transferred by someone else also shows a notice on screen.
(function () {
    'use strict';
    if (window.__ledgerActivityLoaded) return;
    window.__ledgerActivityLoaded = true;

    const ICONS = { transfer: '🔄', debt: '🏆', paid: '✅', credit: '💵', admin: '🛠️' };
    let ws = null, items = null, failed = false, onlyTransfers = false;

    const token = () => { try { return sessionStorage.getItem('31_jwt') || localStorage.getItem('31_jwt'); } catch (e) { return null; } };
    const modal = () => document.getElementById('lifetime-ledger-modal');
    const isOpen = () => { const m = modal(); return !!m && m.style.display !== 'none' && !m.classList.contains('hidden'); };
    function el(tag, css, text) {
        const e = document.createElement(tag);
        if (css) e.style.cssText = css;
        if (text !== undefined) e.textContent = text;
        return e;
    }
    function when(ts) {
        const d = new Date(ts), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + t;
    }
    function badge(n) {
        document.querySelectorAll('button[onclick="openLifetimeLedgerModal()"]').forEach(b => {
            let s = b.querySelector('.la-badge');
            if (!n) { if (s) s.remove(); return; }
            if (!s) { s = el('span', 'margin-left:5px;background:#dc2626;color:#fff;border-radius:9px;padding:1px 6px;font-size:0.7rem;font-weight:800;'); s.className = 'la-badge'; b.appendChild(s); }
            s.textContent = n > 99 ? '99+' : String(n);
        });
    }
    function box() {
        const c = document.getElementById('lifetime-ledger-table-container');
        if (!c) return null;
        let b = document.getElementById('ledger-activity');
        if (!b) {
            b = el('div', 'margin-top:14px;border-top:1px solid rgba(212,175,55,0.3);padding-top:10px;');
            b.id = 'ledger-activity';
            c.insertAdjacentElement('afterend', b);
        }
        return b;
    }
    function render() {
        const b = box();
        if (!b) return;
        b.textContent = '';
        const head = el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;');
        head.appendChild(el('span', 'color:#fbbf24;font-weight:700;font-size:0.88rem;', '📜 Activity'));
        const f = el('button', 'background:#334155;color:#e2e8f0;border:1px solid #64748b;border-radius:5px;padding:5px 10px;font-size:0.76rem;font-weight:700;cursor:pointer;', onlyTransfers ? 'Show all' : 'Transfers only');
        f.type = 'button';
        f.onclick = () => { onlyTransfers = !onlyTransfers; render(); };
        head.appendChild(f);
        b.appendChild(head);
        const list = el('div', 'display:flex;flex-direction:column;gap:6px;max-height:34vh;overflow-y:auto;-webkit-overflow-scrolling:touch;');
        const shown = (items || []).filter(i => !onlyTransfers || i.kind === 'transfer');
        if (!shown.length) {
            list.appendChild(el('div', 'color:#94a3b8;font-size:0.82rem;text-align:center;padding:8px 0;',
                failed ? 'Could not load the activity. Close and reopen to try again.' : !items ? 'Loading…' : onlyTransfers ? 'No transfers yet.' : 'No activity yet. New changes will show up here.'));
        }
        shown.forEach(i => {
            const isT = i.kind === 'transfer';
            const row = el('div', 'flex-shrink:0;background:rgba(255,255,255,0.05);padding:7px 9px;border-radius:5px;font-size:0.82rem;color:#e2e8f0;line-height:1.35;border-left:3px solid ' + (isT ? '#fbbf24' : 'transparent') + ';');
            row.appendChild(el('div', '', (ICONS[i.kind] || '•') + ' ' + i.text));
            const meta = el('div', 'color:#94a3b8;font-size:0.72rem;margin-top:2px;', when(i.at));
            if (i.isNew) meta.insertBefore(el('span', 'background:#dc2626;color:#fff;border-radius:4px;padding:0 5px;margin-right:6px;font-weight:800;', 'NEW'), meta.firstChild);
            row.appendChild(meta);
            list.appendChild(row);
        });
        b.appendChild(list);
    }
    function api(path, body) {
        const t = token();
        if (!t) return Promise.reject(new Error('signed out'));
        return fetch('/api/ledger/' + path, { method: body ? 'POST' : 'GET', cache: 'no-store',
            headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
            .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json(); });
    }
    function load() {
        return api('activity').then(d => {
            const fresh = new Set((items || []).filter(i => i.isNew && isOpen()).map(i => i.id));   // keep NEW while the ledger stays open
            items = d.items.map(i => (fresh.has(i.id) ? Object.assign(i, { isNew: true }) : i));
            failed = false;
            if (!isOpen()) { badge(d.unseen); return; }
            render();
            badge(0);
            if (d.unseen && d.items[0]) return api('seen', { upTo: d.items[0].id }).then(r => badge(r.unseen));
        }).catch(() => { if (!items) failed = true; if (isOpen()) render(); });
    }
    function notice(text) {
        let n = document.getElementById('la-notice');
        if (!n) {
            n = el('div', 'position:fixed;inset:0;z-index:100070;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;');
            n.id = 'la-notice';
            const card = el('div', 'background:#061c11;border:2px solid #fbbf24;border-radius:10px;max-width:360px;width:100%;padding:18px;text-align:center;color:#f8fafc;');
            card.appendChild(el('div', 'font-weight:800;color:#fbbf24;margin-bottom:10px;', '🔄 Debt transferred'));
            const texts = el('div', 'max-height:50vh;overflow-y:auto;'); texts.className = 'la-texts';
            card.appendChild(texts);
            const ok = el('button', 'width:100%;margin-top:14px;background:#334155;color:#fff;border:1px solid #94a3b8;border-radius:6px;padding:10px;font-weight:700;cursor:pointer;', 'OK');
            ok.type = 'button'; ok.onclick = () => n.remove();
            card.appendChild(ok); n.appendChild(card); document.body.appendChild(n);
        }
        n.querySelector('.la-texts').appendChild(el('p', 'margin:0 0 8px;font-size:0.92rem;line-height:1.4;', text));
    }
    function onMessage(e) {
        let d; try { d = JSON.parse(e.data); } catch (x) { return; }
        if (!d) return;
        if (d.type === 'LEDGER_ACTIVITY') { if (isOpen()) load(); else badge(Number(d.unseen) || 0); }
        else if (d.type === 'LEDGER_TRANSFER' && d.text) notice(String(d.text));
        else if (d.type === 'AUTH_SUCCESS') { items = null; load(); }
    }
    setInterval(() => {
        const cur = window.appGlobals && window.appGlobals.ws;
        if (cur && cur !== ws) { ws = cur; ws.addEventListener('message', onMessage); if (token()) load(); }
        if (!token()) { items = null; badge(0); }
    }, 500);

    const open = window.openLifetimeLedgerModal;
    if (typeof open === 'function') {
        window.openLifetimeLedgerModal = function () {
            const r = open.apply(this, arguments);
            items = null; failed = false;
            render();
            load();
            return r;
        };
    }
})();
