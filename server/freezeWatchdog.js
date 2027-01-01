// server/freezeWatchdog.js - Restarts the game by itself when it freezes
//
// An endless loop in the game code stops everything: no moves, no page loads, and no crash either, so pm2
// keeps showing "online" and never steps in (that happened on Dec 31, 2026). Nothing on the frozen thread can
// notice it, so a second, tiny thread watches from outside:
//
//   - the game thread adds 1 to a shared counter every second
//   - the watcher looks at the counter every second. If it has not moved for FREEZE_RESTART_MS (15 s), the
//     game is frozen. Looks are counted, not clock time, so a paused or sleeping server is not taken for one.
//   - it pauses the frozen code to read which function and line it is stuck in, writes that down with a copy of
//     the tables, then stops the process hard. pm2 starts it again and persistence.js brings the tables back.
//
// Reports: ~/blitz31-freezes/<time>/ (newest 10 kept; change the folder with FREEZE_DIR)
//   cause.json          where it was stuck, and at which table
//   stuck-tables.json   the tables at the moment of the freeze
//   lobbies-state.json  the last normal save, which is what the restart brings back
//
// If bringing a table back freezes the game again (2 freezes at the same table within 10 minutes), the next
// start leaves that table out. 3 freezes in 10 minutes with no known table: it starts with no tables.
//
// Turn it off with FREEZE_RESTART_MS=off in .env (needed when stopping at breakpoints in a debugger).

const { Worker, isMainThread, workerData } = require('worker_threads');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RECENT_MS = 10 * 60 * 1000;
const KEEP_REPORTS = 10;
const reportsDir = () => process.env.FREEZE_DIR || path.join(os.homedir(), 'blitz31-freezes');

function readReports(dir) {
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(n)).sort(); } catch (e) {}
    return names.map(name => {
        try { return { name, ...JSON.parse(fs.readFileSync(path.join(dir, name, 'cause.json'), 'utf8')) }; } catch (e) { return { name }; }
    });
}

// -------------------------------------------------------------
// Game thread
// -------------------------------------------------------------

// Before the saved tables are restored: leave out a table that keeps freezing the game
function dropFreezingTables(stateFile, dir = reportsDir(), now = Date.now()) {
    const recent = readReports(dir).filter(r => r.at && now - r.at < RECENT_MS && now >= r.at);
    if (!recent.length) return [];
    const last = recent[recent.length - 1];
    console.warn(`[Freeze] the game froze at ${new Date(last.at).toISOString()} (${last.where || 'place unknown'}) and was restarted. Details: ${path.join(dir, last.name)}`);

    const times = {};
    recent.forEach(r => { const t = r.table || ''; times[t] = (times[t] || 0) + 1; });
    try {
        const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const codes = Object.keys(saved.lobbies || {});
        const drop = (times[''] || 0) >= 3 ? codes : codes.filter(c => times[c] >= 2);
        if (!drop.length) return [];
        drop.forEach(c => { delete saved.lobbies[c]; });
        fs.writeFileSync(stateFile + '.tmp', JSON.stringify(saved));
        fs.renameSync(stateFile + '.tmp', stateFile);
        console.warn(`[Freeze] not bringing back table(s) ${drop.join(', ')}: the game kept freezing there. Copies are in ${dir}`);
        return drop;
    } catch (e) { return []; }
}

// getTables() returns the tables as a JSON string; it is only called while the game is frozen
function startFreezeWatchdog({ stateFile, getTables } = {}) {
    const setting = String(process.env.FREEZE_RESTART_MS || '').trim().toLowerCase();
    if (setting === 'off' || setting === '0') { console.log('[Freeze] watchdog is off'); return null; }
    const limitMs = Math.max(3000, Number(setting) || 15000);

    try {
        if (stateFile) dropFreezingTables(stateFile);
        const beat = new Int32Array(new SharedArrayBuffer(4));
        global.__blitzFreezeTables = typeof getTables === 'function' ? getTables : () => null;
        const timer = setInterval(() => { Atomics.add(beat, 0, 1); }, 1000);
        timer.unref();

        const worker = new Worker(__filename, {
            workerData: { freezeWatch: true, beat, limitMs, stateFile, dir: reportsDir() },
            resourceLimits: { maxOldGenerationSizeMb: 64 }
        });
        worker.unref();
        // Trouble in the watcher never touches the game; it only means freezes are not caught until the next start
        worker.on('error', e => console.warn('[Freeze] watchdog stopped:', e && e.message));
        console.log(`[Freeze] watchdog on: restarts the game after ${Math.round(limitMs / 1000)} s without a heartbeat`);
        return { worker, beat, stop() { clearInterval(timer); return worker.terminate(); } };
    } catch (e) {
        console.warn('[Freeze] watchdog could not start:', e.message);
        return null;
    }
}

// -------------------------------------------------------------
// Watcher thread
// -------------------------------------------------------------

// Pause the frozen thread and read where it is. Resolves null when it cannot be paused (stuck outside JavaScript).
async function inspectGameThread() {
    const { Session } = require('inspector');
    const session = new Session();
    session.connectToMainThread();
    const post = (method, params) => new Promise((resolve, reject) => {
        session.post(method, params, (err, res) => (err ? reject(new Error(err.message)) : resolve(res)));
    });
    const files = {};
    session.on('Debugger.scriptParsed', m => { files[m.params.scriptId] = m.params.url; });
    const paused = new Promise(resolve => session.once('Debugger.paused', m => resolve(m.params.callFrames)));
    await post('Debugger.enable');
    await post('Debugger.pause');
    const frames = await paused;

    const stack = frames.slice(0, 30).map(f => {
        const url = String(f.url || files[f.location.scriptId] || '').replace('file://', '');
        const file = url.startsWith(ROOT) ? path.relative(ROOT, url) : url;
        return `${f.functionName || '(anonymous)'} (${file}:${f.location.lineNumber + 1})`;
    });
    const ask = async (frame, expression) => {
        try {
            const r = await post('Debugger.evaluateOnCallFrame', { callFrameId: frame.callFrameId, expression, returnByValue: true, silent: true, timeout: 1000 });
            return r.exceptionDetails ? null : r.result.value;
        } catch (e) { return null; }
    };
    let table = null;
    for (const f of frames.slice(0, 12)) {
        table = await ask(f, `(typeof lobby === 'object' && lobby && typeof lobby.code === 'string') ? lobby.code : null`);
        if (table) break;
    }
    const tables = await ask(frames[0], 'globalThis.__blitzFreezeTables()');
    return { stack, table, tables: typeof tables === 'string' ? tables : null };
}

function saveReport(found, { dir, stateFile, limitMs }) {
    const at = Date.now();
    const folder = path.join(dir, new Date(at).toISOString().replace(/[:.]/g, '-'));
    const attempt = fn => { try { fn(); } catch (e) {} };
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const ours = found && (found.stack.find(s => s.includes('(server')) || found.stack[0]);
    fs.writeFileSync(path.join(folder, 'cause.json'), JSON.stringify({
        at, time: new Date(at).toISOString(), where: ours || null, table: (found && found.table) || null,
        stack: (found && found.stack) || [], noHeartbeatForMs: limitMs, upForSeconds: Math.round(process.uptime()), node: process.version
    }, null, 2));
    if (found && found.tables) attempt(() => fs.writeFileSync(path.join(folder, 'stuck-tables.json'), found.tables));
    if (stateFile) attempt(() => fs.copyFileSync(stateFile, path.join(folder, 'lobbies-state.json')));
    attempt(() => readReports(dir).slice(0, -KEEP_REPORTS).forEach(r => fs.rmSync(path.join(dir, r.name), { recursive: true, force: true })));
    return { folder, where: ours || 'place unknown' };
}

function watch(data) {
    const { beat, limitMs } = data;
    const say = text => { try { fs.writeSync(2, `[Freeze] ${text}\n`); } catch (e) {} };   // console.log needs the frozen thread
    const stopGame = () => process.kill(process.pid, 'SIGKILL');   // a frozen process cannot act on a polite signal
    const wait = ms => new Promise(resolve => setTimeout(() => resolve(null), ms));
    let last = Atomics.load(beat, 0), still = 0;

    const timer = setInterval(async () => {
        const now = Atomics.load(beat, 0);
        if (now !== last) { last = now; still = 0; return; }
        still += 1;
        if (still * 1000 < limitMs) return;

        clearInterval(timer);
        setTimeout(stopGame, 8000);   // whatever goes wrong below, the restart still happens
        let found = null;
        try { found = await Promise.race([inspectGameThread(), wait(4000)]); } catch (e) {}
        let report = null;
        try { report = saveReport(found, data); } catch (e) { say(`could not save the report: ${e.message}`); }
        say(`the game was frozen for ${Math.round(limitMs / 1000)} s (${report ? report.where : 'place unknown'}); restarting it.${report ? ' Details: ' + report.folder : ''}`);
        stopGame();
    }, 1000);
}

if (!isMainThread && workerData && workerData.freezeWatch) watch(workerData);

module.exports = { startFreezeWatchdog, dropFreezingTables };
