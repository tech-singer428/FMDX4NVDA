#!/usr/bin/env node
// FMDX4NVDA: a screen-reader friendly client for fm-dx-webserver.
// Reuses the original Connection / audio / RDS code; replaces only the UI.
// Every piece of output is a plain line of text. Nothing is redrawn, so
// NVDA / JAWS / Orca read each new line once, in order.

import process from 'node:process';
import readline from 'node:readline';
import minimist from 'minimist';
import { Connection, isValidURL, normalizeUrl } from './lib/connection.js';
import { loadConfig, saveConfig, configPath } from './lib/config.js';
import { fetchServers, filterServers, sortEntries } from './lib/servers.js';
import { pickServer } from './serverpicker.js';
import { showMenu } from './menuwindow.js';
import { bandwidthProfile, AGC_OPTIONS, PTY_NAMES, RT_PLUS_LABELS } from './lib/profiles.js';

const VERSION = '0.1.0';
const USER_AGENT = `FMDX4NVDA/${VERSION}`;

const argv = minimist(process.argv.slice(2), {
    string: ['url'],
    boolean: ['debug', 'auto-play', 'help', 'no-resume', 'quiet'],
});

// ---------- output ----------

const rl = readline.createInterface({
    input: process.stdin, output: process.stdout, prompt: '> ', historySize: 200,
    terminal: process.stdin.isTTY || !!process.env.FMDX_TEST_TTY,
});

// Print a line without mangling what the user is typing.
function say(text) {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    process.stdout.write(text + '\n');
    rl.prompt(true);
}

// Automatic announcements (kept separate so they can be treated differently later).
function sayAuto(text) { say(text); }

// ---------- formatting helpers ----------

function clean(s) {
    return (s ?? '').toString()
        .replace(/\[0x[0-9A-Fa-f]{2}\]/g, '')
        .replace(/[\x00-\x1f]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function convertToFrequency(input) {
    if (input === null || input === undefined) return null;
    const s = String(input).trim().replace(',', '.');
    if (s === '') return null;
    let n = parseFloat(s);
    if (Number.isNaN(n) || n <= 0) return null;
    while (n >= 200) n /= 10;          // 985 -> 98.5, 10070 -> 100.7
    if (n < 64) n *= 10;               // 9.85 -> 98.5
    return Math.round(n * 1000) / 1000;
}

function freqText(f) {
    const n = Number(f);
    if (!Number.isFinite(n) || n === 0) return 'unknown frequency';
    return `${n.toFixed(3).replace(/0{1,2}$/, '')} MHz`;
}

function unitLabel(u) { return u === 'dBuV' ? 'dBuV' : u === 'dBm' ? 'dBm' : 'dBf'; }
function convertSig(dBf, u) { return u === 'dBuV' ? dBf - 11.25 : u === 'dBm' ? dBf - 120 : dBf; }

function bwText(bw) {
    if (bw === undefined || bw === null || bw === '') return 'unknown';
    const n = Number(bw);
    if (Number.isNaN(n)) return String(bw);
    return n === 0 ? 'Auto' : `${Math.round(n / 1000)} kHz`;
}

function ptyText(p) {
    const i = parseInt(p, 10);
    if (Number.isNaN(i)) return 'none';
    return `${i}, ${PTY_NAMES[i] || 'unknown'}`;
}

function onOff(v) { return v && v != '0' ? 'on' : 'off'; }

// ---------- state ----------

const config = loadConfig();
let signalUnit = config.signalUnit || 'dBf';
let conn = null;
let url = null;
let tunerInfo = { tunerName: '', tunerDesc: '', tunerType: '', antNames: ['Default'], activeAnt: 0 };
let rdsAdv = null;
let ping = null;
let audioPlaying = false;
let peak = { L: 0, R: 0, t: 0 };
let watchTimer = null;
let lastCommand = '';

const ann = { freq: true, ps: true, rt: true, station: true, stereo: false, conn: true };
if (argv.quiet) for (const k of Object.keys(ann)) ann[k] = false;

// Values already spoken, plus timers that wait for RDS to settle so we
// don't read half-received names.
const spoken = { freq: null, ps: null, rt0: null, rt1: null, tx: null, st: null, song: null };
const settle = {};
function afterStable(key, value, ms, fn) {
    if (settle[key] && settle[key].value === value) return;
    clearTimeout(settle[key]?.timer);
    settle[key] = { value, timer: setTimeout(fn, ms) };
}
function resetSpoken() {
    for (const k of Object.keys(spoken)) spoken[k] = null;
    for (const k of Object.keys(settle)) clearTimeout(settle[k]?.timer);
}

// ---------- descriptions ----------

function sigText(d) {
    const dBf = Number(d?.sig);
    if (!Number.isFinite(dBf)) return 'signal unknown';
    return `signal ${convertSig(dBf, signalUnit).toFixed(1)} ${unitLabel(signalUnit)}`;
}

function stereoText(d) {
    if (!d) return 'unknown';
    return d.st ? (d.stForced == '1' || d.stForced === true ? 'stereo, forced' : 'stereo') : 'mono';
}

function stationText(d) {
    const tx = d?.txInfo || {};
    if (!tx.tx) return null;
    const parts = [tx.tx];
    const loc = [tx.city, tx.itu].filter(Boolean).join(', ');
    if (loc) parts.push(loc);
    if (tx.dist) parts.push(`${tx.dist} km`);
    const az = tx.azi ?? tx.azimuth;
    if (az) parts.push(`bearing ${az} degrees`);
    if (tx.erp) parts.push(`${tx.erp} kW`);
    if (tx.pol) parts.push(`polarisation ${tx.pol}`);
    return parts.join(', ');
}

function songText() {
    const tags = Array.isArray(rdsAdv?.rtPlusData) ? rdsAdv.rtPlusData : [];
    const by = new Map();
    for (const t of tags) { const s = clean(t.text); if (s) by.set(t.contentType, s); }
    if (by.size === 0) return null;
    const parts = [];
    if (by.has(1) || by.has(4)) parts.push(`${by.get(1) || 'unknown title'} by ${by.get(4) || 'unknown artist'}`);
    for (const [ct, s] of by) {
        if (ct === 1 || ct === 4) continue;
        parts.push(`${RT_PLUS_LABELS[ct] || 'tag ' + ct}: ${s}`);
    }
    return parts.join('. ');
}

function statusText() {
    const d = conn?.data;
    if (!d) return url ? 'Connected, waiting for tuner data.' : 'Not connected. Type "servers" to choose one.';
    const ps = clean(d.ps);
    const bits = [freqText(d.freq)];
    if (ps) bits.push(ps);
    bits.push(sigText(d), stereoText(d));
    if (d.users !== undefined) bits.push(`${d.users} ${d.users == 1 ? 'user' : 'users'}`);
    if (ping !== null) bits.push(`ping ${ping} ms`);
    bits.push(audioPlaying ? `audio playing, volume ${conn.volume}` : 'audio stopped');
    return bits.join('. ') + '.';
}

function rdsDetails() {
    const d = rdsAdv || conn?.data || {};
    const lines = [];
    const add = (label, v) => { if (v !== undefined && v !== null && String(v).trim() !== '') lines.push(`${label}: ${v}`); };
    add('PI', d.pi);
    add('PS', clean(d.ps));
    add('Long PS', clean(d.longPs));
    add('PTY', ptyText(d.pty));
    add('PTYN', clean(d.ptyn));
    add('RadioText A', clean(d.rtA || d.rt0));
    add('RadioText B', clean(d.rtB || d.rt1));
    const flags = [];
    flags.push(d.tp ? 'TP on' : 'TP off', d.ta ? 'TA on' : 'TA off');
    flags.push(d.ms == 1 || d.ms === true ? 'music' : 'speech');
    lines.push(`Flags: ${flags.join(', ')}`);
    const di = [];
    if (d.diStereo) di.push('stereo');
    if (d.diArtificialHead) di.push('artificial head');
    if (d.diCompressed) di.push('compressed');
    if (d.diDynamicPty) di.push('dynamic PTY');
    add('Decoder info', di.join(', ') || 'none');
    if (d.stableFlags && typeof d.stableFlags === 'object') {
        const st = Object.entries(d.stableFlags).filter(([, v]) => !v).map(([k]) => k.replace(/Stable$/, ''));
        add('Not yet stable', st.join(', ') || 'nothing, all stable');
    }
    add('Local time', clean(d.localTime));
    add('UTC time', clean(d.utcTime));
    add('ECC', d.ecc); add('LIC', d.lic); add('PIN', d.pin);
    const af = d.afList || d.af;
    if (Array.isArray(af) && af.length) add(`Alternative frequencies (${af.length})`, af.join(', ') + (d.afType ? `, method ${d.afType}` : ''));
    const song = songText();
    if (song) add('RT+', song);
    const eon = d.eonData || d.eon;
    if (eon && typeof eon === 'object') {
        const list = Array.isArray(eon) ? eon.map((e) => [e.pi || e.PI, e.ps || e.psName]) : Object.entries(eon).map(([k, e]) => [k, e?.ps || e?.psName]);
        if (list.length) add('EON', list.map(([pi, ps]) => clean(ps) ? `${pi} ${clean(ps)}` : pi).join('; '));
    }
    if (Array.isArray(d.odaList) && d.odaList.length) add('ODA', d.odaList.map((o) => o.app || o.name || o.aid || '?').join(', '));
    const has = [d.hasRtPlus && 'RT+', d.hasEon && 'EON', d.hasTmc && 'TMC', d.hasOda && 'ODA'].filter(Boolean);
    if (has.length) add('Carries', has.join(', '));
    if (d.ber !== undefined && d.ber !== null) add('Block error rate', d.ber);
    if (Array.isArray(d.groupStats) && d.groupStats.length) {
        add('Groups', d.groupStats.map((g) => `${g.group} ${g.percent}%`).join(', '));
    }
    return lines;
}

// ---------- automatic announcements ----------

function onData(d) {
    if (!d) return;
    const f = Number(d.freq);
    if (Number.isFinite(f) && f !== spoken.freq) {
        const first = spoken.freq === null;
        spoken.freq = f;
        spoken.ps = spoken.rt0 = spoken.rt1 = spoken.tx = spoken.song = null;
        if (ann.freq && !first) sayAuto(`Tuned ${freqText(f)}.`);
    }

    const ps = clean(d.ps);
    // Announce PS once per frequency: many stations scroll words through PS,
    // which would otherwise produce a stream of announcements.
    if (ps && spoken.ps === null) {
        afterStable('ps', ps, 1500, () => {
            if (clean(conn?.data?.ps) !== ps || spoken.ps !== null) return;
            spoken.ps = ps;
            if (ann.ps) sayAuto(`PS: ${ps}.`);
        });
    }

    for (const key of ['rt0', 'rt1']) {
        const rt = clean(d[key]);
        if (rt && rt !== spoken[key] && rt !== spoken[key === 'rt0' ? 'rt1' : 'rt0']) {
            afterStable(key, rt, 3000, () => {
                if (clean(conn?.data?.[key]) !== rt || spoken[key] === rt) return;
                spoken[key] = rt;
                if (ann.rt) sayAuto(`Text: ${rt}`);
            });
        }
    }

    const tx = stationText(d);
    if (tx && tx !== spoken.tx) {
        afterStable('tx', tx, 1500, () => {
            if (spoken.tx === tx) return;
            spoken.tx = tx;
            if (ann.station) sayAuto(`Station: ${tx}.`);
        });
    }

    const st = d.st ? 'stereo' : 'mono';
    if (st !== spoken.st) {
        const first = spoken.st === null;
        afterStable('st', st, 2000, () => {
            spoken.st = st;
            if (ann.stereo && !first) sayAuto(st === 'stereo' ? 'Stereo.' : 'Mono.');
        });
    }
}

function onRdsAdvanced(r) {
    rdsAdv = r;
    // Only announce RT+ when the decoded title really occurs in the current
    // RadioText; half-decoded tags otherwise produce garbage.
    const song = songText();
    const title = clean((rdsAdv?.rtPlusData || []).find((t) => t.contentType === 1)?.text);
    const rtNow = clean(conn?.data?.rt0) + ' ' + clean(conn?.data?.rt1);
    if (song && song !== spoken.song && title && rtNow.includes(title) && rdsAdv?.stableFlags?.rtStable !== false) {
        afterStable('song', song, 3000, () => {
            if (spoken.song === song) return;
            spoken.song = song;
            if (ann.rt) sayAuto(`Now playing: ${song}.`);
        });
    }
}

// ---------- connection ----------

function connectTo(newUrl) {
    if (conn) { conn.removeAllListeners(); conn.disconnect(); }
    stopWatch();
    url = newUrl;
    saveConfig({ lastUrl: url });
    tunerInfo = { tunerName: '', tunerDesc: '', tunerType: '', antNames: ['Default'], activeAnt: 0 };
    rdsAdv = null; ping = null; audioPlaying = false;
    resetSpoken();
    say(`Connecting to ${url}`);
    const c = new Connection({ url, userAgent: USER_AGENT, debug: !!argv.debug });
    conn = c;
    let announcedOpen = false;
    c.on('open', () => {
        if (!announcedOpen) {
            announcedOpen = true;
            if (ann.conn) sayAuto(`Connected${tunerInfo.tunerName ? ' to ' + tunerInfo.tunerName : ''}. Type "s" for status, "p" to play, Tab for the menu.`);
            if (argv['auto-play'] && !audioPlaying) c.startAudio();
        } else if (ann.conn) sayAuto('Reconnected.');
    });
    c.on('data', onData);
    c.on('tunerinfo', (t) => { tunerInfo = t; });
    c.on('rds-advanced', onRdsAdvanced);
    c.on('ping', (p) => { ping = p; });
    c.on('audio', (a) => { audioPlaying = a; });
    c.on('level', ({ L, R }) => {
        const now = Date.now();
        if (now - peak.t > 1500) peak = { L: 0, R: 0, t: now };
        peak.L = Math.max(peak.L, L); peak.R = Math.max(peak.R, R);
    });
    c.on('reconnecting', ({ attempt, delayMs }) => {
        if (ann.conn) sayAuto(`Connection lost. Reconnect attempt ${attempt} in ${Math.round(delayMs / 1000)} seconds.`);
    });
    c.on('error', (err) => { if (argv.debug) sayAuto(`Error: ${err.message}`); });
    if (argv.debug) c.on('log', (m) => sayAuto(`debug: ${m}`));
}

function needConn() {
    if (!conn) { say('Not connected. Type "servers" to choose a server.'); return false; }
    if (!conn.data) { say('Still waiting for tuner data.'); return false; }
    return true;
}

// ---------- server list ----------

let allServers = null;
let serverView = [];
let serverPos = 0;

function listMore() {
    if (!serverView.length) { say('No servers in the list. Type "servers" first.'); return; }
    if (serverPos >= serverView.length) { say('End of list.'); return; }
    const end = Math.min(serverPos + 15, serverView.length);
    for (let i = serverPos; i < end; i++) {
        const e = serverView[i];
        const where = [e.city, e.countryName || e.country].filter(Boolean).join(', ');
        const extra = [where, e.status !== 1 ? 'offline' : null].filter(Boolean).join(', ');
        say(`${i + 1}. ${e.name || 'unnamed'}${extra ? ', ' + extra : ''}`);
    }
    serverPos = end;
    say(end < serverView.length
        ? `Showing ${end} of ${serverView.length}. Type "more" for the next 15, or "connect" and a number.`
        : `End of list, ${serverView.length} servers. Type "connect" and a number.`);
}

async function loadServers() {
    if (allServers) return true;
    say('Fetching the public server list...');
    try { allServers = await fetchServers({ userAgent: USER_AGENT }); return true; }
    catch (err) { say(`Could not fetch the server list: ${err.message}`); return false; }
}

let pickerOpen = false;
async function openPicker(args) {
    if (pickerOpen) { say('The server window is already open. Press Alt+Tab to find it.'); return; }
    let includeOffline = false;
    if (args[0] === 'all') { includeOffline = true; args = args.slice(1); }
    if (!(await loadServers())) return;
    pickerOpen = true;
    let picked = null;
    try { picked = await pickServer(sortEntries(allServers), { query: args.join(' '), includeOffline, current: url }); }
    catch (err) { say(`Could not open the server window: ${err.message}. Type "list" for a text list instead.`); return; }
    finally { pickerOpen = false; }
    if (picked) connectTo(normalizeUrl(picked));
    else say(url ? 'Cancelled.' : 'Cancelled. Type "servers" to open the server window again.');
}

async function listServers(args) {
    let onlineOnly = true;
    if (args[0] === 'all') { onlineOnly = false; args = args.slice(1); }
    const query = args.join(' ');
    if (!(await loadServers())) return;
    serverView = filterServers(allServers, { query, onlineOnly });
    serverPos = 0;
    say(`${serverView.length} ${onlineOnly ? 'online ' : ''}servers${query ? ` matching "${query}"` : ''}.`);
    if (serverView.length) listMore();
}

// ---------- signal watch ----------

function stopWatch() {
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null; return true; }
    return false;
}

// ---------- action helpers ----------

function tuneStep(sign, arg) {
    if (!needConn()) return;
    let mhz = arg !== undefined ? parseFloat(String(arg).replace(',', '.')) : 0.1;
    if (!Number.isFinite(mhz) || mhz <= 0) { say('Step must be a number in MHz, for example 0.1'); return; }
    const khz = Math.round(Number(conn.data.freq) * 1000) + sign * Math.round(mhz * 1000);
    conn.tune(khz / 1000);
}

function tuneTo(arg) {
    if (arg === undefined || arg === '') { say('Type the frequency after t, for example: t 98.5'); return; }
    if (!needConn()) return;
    const f = convertToFrequency(arg);
    if (f) conn.tune(f); else say('That is not a valid frequency.');
}

function curFreq() { return conn?.data ? freqText(conn.data.freq) : 'not connected'; }
function curAgc() { return conn?.data ? ((AGC_OPTIONS.find((o) => o.value === Number(conn.data.agc)) || {}).label || String(conn.data.agc)) : 'unknown'; }
function curAnt() { const i = parseInt(conn?.data?.ant, 10) || 0; return tunerInfo.antNames[i] || 'Default'; }

function pickFromList(items, arg, label) {
    const a = (arg || '').toLowerCase();
    if (a === 'auto') return items.find((o) => /auto/i.test(o.label));
    const n = parseInt(a, 10);
    if (!Number.isNaN(n) && n >= 1 && n <= items.length) return items[n - 1];
    say(`No ${label} number ${arg}. Choose 1 to ${items.length}.`);
    return null;
}

function listItems(items, currentValue, title) {
    say(`${title}: ${items.map((o, i) => `${i + 1} ${o.label}${o.value === currentValue ? ' (current)' : ''}`).join(', ')}.`);
}

const ANN_NAMES = {
    freq: 'Frequency after tuning', ps: 'Station name', rt: 'RadioText and songs',
    station: 'Transmitter details', stereo: 'Stereo and mono changes', conn: 'Connection messages',
};

// ---------- the action table ----------
//
// One entry per action. Typed commands, the menu and the help text are all
// generated from this table, so renaming a command means editing one entry.
//
//   group   menu group and help heading
//   keys    typed command names (empty: menu only)
//   help    [usage, description] pairs for the typed-command help
//   run     what the typed command does, given its arguments
//   menu    how it appears in the menu (omit: typed only)
//     label()        text read in the menu, including the current value
//     ask            Enter asks for a value with this prompt, then run([value])
//     choices()      Enter opens a sub-list: [{ label, args, current }]
//     left/right()   Left and Right change the value in place
//     enter()        custom Enter; return 'close' to close the menu
//     hint           read when Enter has nothing else to do

const GROUPS = ['Tuning', 'Listening', 'Information', 'Tuner settings', 'Servers', 'Announcements', 'General'];

const actions = [
    // ----- Tuning -----
    {
        group: 'Tuning', keys: ['t', 'tune'],
        help: [['98.5', 'type a bare number to tune to that frequency (985 also works)'], ['t 98.5', 'same, tune to a frequency']],
        run: (a) => tuneTo(a[0]),
        menu: { label: () => `Frequency: ${curFreq()}`, ask: 'Frequency in MHz:', default: () => (conn?.data ? String(Number(conn.data.freq)) : '') },
    },
    {
        group: 'Tuning', keys: ['u', 'up'],
        help: [['up / u', 'tune up 0.1 MHz. Add a step in MHz: "up 0.01", "up 1"']],
        run: (a) => tuneStep(+1, a[0]),
        menu: { label: () => 'Tune up 0.1 MHz' },
    },
    {
        group: 'Tuning', keys: ['d', 'down', 'dn'],
        help: [['down / d', 'tune down 0.1 MHz. "down 0.01", "down 1"']],
        run: (a) => tuneStep(-1, a[0]),
        menu: { label: () => 'Tune down 0.1 MHz' },
    },
    { group: 'Tuning', keys: [], run: () => tuneStep(+1, 0.01), menu: { label: () => 'Tune up 0.01 MHz' } },
    { group: 'Tuning', keys: [], run: () => tuneStep(-1, 0.01), menu: { label: () => 'Tune down 0.01 MHz' } },
    {
        group: 'Tuning', keys: ['x'],
        help: [['x / z', 'tune up / down 1 MHz']],
        run: () => tuneStep(+1, 1),
        menu: { label: () => 'Tune up 1 MHz' },
    },
    { group: 'Tuning', keys: ['z'], run: () => tuneStep(-1, 1), menu: { label: () => 'Tune down 1 MHz' } },
    {
        group: 'Tuning', keys: ['r', 'refresh'],
        help: [['r', 're-tune the current frequency (refresh)']],
        run: () => { if (!needConn()) return; resetSpoken(); conn.tuneToCurrent(); say(`Re-tuning ${freqText(conn.data.freq)}.`); },
        menu: { label: () => 'Re-tune the current frequency' },
    },

    // ----- Listening -----
    {
        group: 'Listening', keys: ['p', 'play', 'stop'],
        help: [['p', 'play or stop audio']],
        run: () => { if (!conn) { needConn(); return; } conn.toggleAudio(); say(conn.audioPlaying ? 'Audio playing.' : 'Audio stopped.'); },
        menu: { label: () => `Audio: ${audioPlaying ? 'playing, Enter stops' : 'stopped, Enter plays'}` },
    },
    {
        group: 'Listening', keys: ['vol', 'v', 'volume'],
        help: [['vol', 'say the volume. "vol 50" sets it (0 to 100), "vol +" / "vol -" change it by 5']],
        run: (a) => {
            if (!conn) { needConn(); return; }
            const v = a[0];
            if (v === undefined) { say(`Volume ${conn.volume}.`); return; }
            if (v === '+' || v === 'up') conn.changeVolume(+5);
            else if (v === '-' || v === 'down') conn.changeVolume(-5);
            else if (!Number.isNaN(parseInt(v, 10))) conn.setVolume(parseInt(v, 10));
            else { say('Use a number from 0 to 100, or + or -.'); return; }
            say(`Volume ${conn.volume}.`);
        },
        menu: { label: () => `Volume: ${conn ? conn.volume : 'not connected'}`, ask: 'Volume, 0 to 100:', default: () => String(conn ? conn.volume : 100) },
    },
    { group: 'Listening', keys: ['+', '='], run: () => runAction('vol', ['+']), menu: { label: () => 'Volume up 5' } },
    { group: 'Listening', keys: ['-'], run: () => runAction('vol', ['-']), menu: { label: () => 'Volume down 5' } },
    {
        group: 'Listening', keys: ['mute', '0'],
        help: [['mute', 'set volume to 0']],
        run: () => { if (!conn) { needConn(); return; } conn.setVolume(0); say('Muted, volume 0.'); },
        menu: { label: () => 'Mute' },
    },
    {
        group: 'Listening', keys: ['level'],
        help: [['level', 'say the current audio peak level']],
        run: () => {
            if (!audioPlaying) { say('Audio is not playing.'); return; }
            const db = (v) => v <= 0.001 ? 'silent' : `${Math.round(v * 40 - 40)} dB`;
            say(`Audio peak: left ${db(peak.L)}, right ${db(peak.R)}.`);
        },
        menu: { label: () => 'Audio level' },
    },

    // ----- Information -----
    {
        group: 'Information', keys: ['s', 'status'],
        help: [['s', 'status: frequency, station, signal, stereo, users, ping']],
        run: () => say(statusText()),
        menu: { label: () => 'Status' },
    },
    {
        group: 'Information', keys: ['ps'],
        help: [['ps', 'programme service name and PI code (the name is announced once\n                after tuning; use "ps" to hear it again when a station scrolls it)']],
        run: () => {
            if (!needConn()) return;
            const d = conn.data;
            const lps = clean(rdsAdv?.longPs);
            say(`PS: ${clean(d.ps) || 'none'}. PI: ${d.pi || 'none'}.${lps && lps !== clean(d.ps) ? ` Long PS: ${lps}.` : ''} Programme type: ${ptyText(d.pty)}.`);
        },
        menu: { label: () => 'Station name, PI and programme type' },
    },
    {
        group: 'Information', keys: ['rt', 'text'],
        help: [['rt', 'RadioText and RT+ (song title / artist)']],
        run: () => {
            if (!needConn()) return;
            const a = clean(conn.data.rt0), b = clean(conn.data.rt1);
            if (!a && !b) say('No RadioText.');
            if (a) say(`Text 1: ${a}`);
            if (b && b !== a) say(`Text 2: ${b}`);
            const song = songText();
            if (song) say(`RT+: ${song}.`);
        },
        menu: { label: () => 'RadioText and song' },
    },
    {
        group: 'Information', keys: ['station', 'tx'],
        help: [['station', 'transmitter info: name, location, distance, power']],
        run: () => { if (!needConn()) return; say(stationText(conn.data) ? `Station: ${stationText(conn.data)}.` : 'No transmitter information for this frequency.'); },
        menu: { label: () => 'Transmitter details' },
    },
    {
        group: 'Information', keys: ['sig', 'signal'],
        help: [['sig', 'signal strength']],
        run: () => { if (!needConn()) return; say(`${sigText(conn.data)}, ${stereoText(conn.data)}.`); },
        menu: { label: () => 'Signal strength' },
    },
    {
        group: 'Information', keys: ['rds', 'a'],
        help: [['rds', 'full advanced RDS details']],
        run: () => { if (!needConn()) return; for (const l of rdsDetails()) say(l); },
        menu: { label: () => 'All RDS details' },
    },
    {
        group: 'Information', keys: ['info', 'server'],
        help: [['info', 'server info: URL, tuner, type, description, antennas']],
        run: async () => {
            if (!conn) { needConn(); return; }
            await conn.refreshTunerInfo();
            say(`Server: ${url}`);
            say(`Tuner: ${tunerInfo.tunerName || 'unknown'}. Type: ${tunerInfo.tunerType || 'unknown'}.`);
            if (tunerInfo.tunerDesc) say(`About: ${clean(tunerInfo.tunerDesc)}`);
            say(`Antennas: ${tunerInfo.antNames.join(', ')}.`);
            if (conn.data) say(`Bandwidth ${bwText(conn.data.bw)}. iMS ${onOff(conn.data.ims)}. EQ ${onOff(conn.data.eq)}. AGC ${curAgc()}.`);
        },
        menu: { label: () => 'Server and tuner information' },
    },
    {
        group: 'Information', keys: ['watch'],
        help: [['watch', 'say the signal every 2 seconds, for aiming an antenna. "watch" again to stop']],
        run: () => {
            if (stopWatch()) { say('Signal watch off.'); return; }
            if (!needConn()) return;
            say('Signal watch on. Type "watch" again to stop.');
            watchTimer = setInterval(() => { if (conn?.data) say(`${convertSig(Number(conn.data.sig) || 0, signalUnit).toFixed(1)}`); }, 2000);
        },
        menu: { label: () => `Signal watch: ${watchTimer ? 'on' : 'off'}` },
    },

    // ----- Tuner settings -----
    {
        group: 'Tuner settings', keys: ['ims', '['],
        help: [['ims / eq', 'toggle iMS / EQ']],
        run: () => { if (!needConn()) return; conn.toggleIms(); say(`iMS ${onOff(conn.data.ims)}.`); },
        menu: { label: () => `iMS: ${conn?.data ? onOff(conn.data.ims) : 'unknown'}` },
    },
    {
        group: 'Tuner settings', keys: ['eq', ']'],
        run: () => { if (!needConn()) return; conn.toggleEq(); say(`EQ ${onOff(conn.data.eq)}.`); },
        menu: { label: () => `EQ: ${conn?.data ? onOff(conn.data.eq) : 'unknown'}` },
    },
    {
        group: 'Tuner settings', keys: ['f', 'stereo', 'forced'],
        help: [['f', 'toggle forced stereo']],
        run: () => { if (!needConn()) return; conn.toggleForcedStereo(); say(`Forced stereo ${conn.data.stForced == '1' ? 'on' : 'off'}.`); },
        menu: { label: () => `Forced stereo: ${conn?.data ? (conn.data.stForced == '1' || conn.data.stForced === true ? 'on' : 'off') : 'unknown'}` },
    },
    {
        group: 'Tuner settings', keys: ['ant', 'antennas'],
        help: [['ant', 'list antennas']],
        run: () => say(`Antennas: ${tunerInfo.antNames.map((n, i) => `${i + 1} ${n}${i === (parseInt(conn?.data?.ant, 10) || 0) ? ' (current)' : ''}`).join(', ')}.`),
    },
    {
        group: 'Tuner settings', keys: ['y', 'antenna'],
        help: [['y', 'next antenna. "y 2" picks antenna 2']],
        run: (a) => {
            if (!needConn()) return;
            if (a[0]) {
                const n = parseInt(a[0], 10);
                if (Number.isNaN(n) || n < 1 || n > tunerInfo.antNames.length) { say(`Choose antenna 1 to ${tunerInfo.antNames.length}.`); return; }
                conn.setAntenna(n - 1); conn.data.ant = String(n - 1);
            } else conn.cycleAntenna();
            const i = parseInt(conn.data.ant, 10) || 0;
            say(`Antenna ${i + 1}, ${tunerInfo.antNames[i] || 'Default'}.`);
        },
        menu: {
            label: () => `Antenna: ${curAnt()}`,
            choices: () => tunerInfo.antNames.map((n, i) => ({ label: n, args: [String(i + 1)], current: i === (parseInt(conn?.data?.ant, 10) || 0) })),
        },
    },
    {
        group: 'Tuner settings', keys: ['bw', 'b', 'bandwidth'],
        help: [['bw', 'list bandwidths. "bw 3" picks number 3, "bw auto" picks Auto']],
        run: (a) => {
            if (!needConn()) return;
            const items = bandwidthProfile(tunerInfo.tunerType);
            if (!a[0]) { listItems(items, Number(conn.data.bw || 0), `Bandwidth, now ${bwText(conn.data.bw)}`); say('Type "bw" and a number to choose.'); return; }
            const it = pickFromList(items, a[0], 'bandwidth');
            if (it) { conn.setBandwidth(it); say(`Bandwidth ${it.label}.`); }
        },
        menu: {
            label: () => `Bandwidth: ${conn?.data ? bwText(conn.data.bw) : 'unknown'}`,
            choices: () => bandwidthProfile(tunerInfo.tunerType).map((o, i) => ({ label: o.label, args: [String(i + 1)], current: o.value === Number(conn?.data?.bw || 0) })),
        },
    },
    {
        group: 'Tuner settings', keys: ['agc', 'g'],
        help: [['agc', 'list AGC modes. "agc 2" picks number 2']],
        run: (a) => {
            if (!needConn()) return;
            if (!a[0]) { listItems(AGC_OPTIONS, Number(conn.data.agc || 0), 'AGC'); say('Type "agc" and a number to choose.'); return; }
            const it = pickFromList(AGC_OPTIONS, a[0], 'AGC');
            if (it) { conn.setAgc(it.value); say(`AGC ${it.label}.`); }
        },
        menu: {
            label: () => `AGC: ${curAgc()}`,
            choices: () => AGC_OPTIONS.map((o, i) => ({ label: o.label, args: [String(i + 1)], current: o.value === Number(conn?.data?.agc || 0) })),
        },
    },
    {
        group: 'Tuner settings', keys: ['unit'],
        help: [['unit', 'next signal unit (dBf, dBuV, dBm). "unit dbm" picks one']],
        run: (a) => {
            const u = (a[0] || '').toLowerCase();
            if (u === 'dbf') signalUnit = 'dBf';
            else if (u === 'dbuv' || u === 'dbµv') signalUnit = 'dBuV';
            else if (u === 'dbm') signalUnit = 'dBm';
            else if (!u) signalUnit = signalUnit === 'dBf' ? 'dBuV' : signalUnit === 'dBuV' ? 'dBm' : 'dBf';
            else { say('Units are dBf, dBuV or dBm.'); return; }
            saveConfig({ signalUnit });
            say(`Signal unit ${unitLabel(signalUnit)}.`);
        },
        menu: {
            label: () => `Signal unit: ${unitLabel(signalUnit)}`,
            choices: () => ['dBf', 'dBuV', 'dBm'].map((u) => ({ label: u, args: [u], current: u === signalUnit })),
        },
    },
    {
        group: 'Tuner settings', keys: ['cmd', 'c'],
        help: [['cmd T98500', 'send a raw command to the tuner']],
        run: (a) => {
            if (!conn) { needConn(); return; }
            if (!a.length) { say('Type the command after cmd, for example: cmd T98500'); return; }
            conn.sendRaw(a.join(' ')); say(`Sent ${a.join(' ')}.`);
        },
        menu: { label: () => 'Send a raw tuner command', ask: 'Raw command:' },
    },

    // ----- Servers -----
    {
        group: 'Servers', keys: ['servers', 'm', 'serverwin', 'win'],
        help: [['servers', 'open the server window. Arrow to a server and press Enter to connect, Escape\n                to cancel. Tab reaches a search box and an "include offline" checkbox.\n                "servers canada" opens it already searched, "servers all" includes offline servers']],
        run: (a) => openPicker(a),
        menu: { label: () => 'Choose a server' },
    },
    {
        group: 'Servers', keys: ['list'],
        help: [['list', 'text list in the console instead, 15 at a time. "list canada", "list all london"']],
        run: (a) => listServers(a),
    },
    {
        group: 'Servers', keys: ['more', 'n'],
        help: [['more', 'show the next 15 from the text list']],
        run: () => listMore(),
    },
    {
        group: 'Servers', keys: ['connect', 'go'],
        help: [['connect 3', 'connect to number 3 in the text list, or "connect http://host:port/"']],
        run: (a) => {
            const v = a[0];
            if (!v) { say('Type a list number or a URL after connect.'); return; }
            if (/^\d+$/.test(v)) {
                const e = serverView[parseInt(v, 10) - 1];
                if (!e) { say(`No server number ${v} in the last list.`); return; }
                connectTo(normalizeUrl(e.url));
                return;
            }
            let u = v.includes('://') ? v : `http://${v}`;
            u = normalizeUrl(u);
            if (!isValidURL(u)) { say('That is not a valid address.'); return; }
            connectTo(u);
        },
        menu: { label: () => 'Connect to an address', ask: 'Server address, for example host:8080:' },
    },

    // ----- Announcements -----
    {
        group: 'Announcements', keys: ['announce', 'ann'],
        help: [['announce', 'say which announcements are on'], ['announce off', 'turn all off. "announce on" turns all on'], ['announce rt', 'toggle one: freq, ps, rt, station, stereo, conn']],
        run: (a) => {
            const v = (a[0] || '').toLowerCase();
            if (v === 'on' || v === 'off') { for (const k of Object.keys(ann)) ann[k] = v === 'on'; }
            else if (v in ann) ann[v] = !ann[v];
            else if (v) { say(`Unknown announcement. Choose from: ${Object.keys(ann).join(', ')}.`); return; }
            say(`Announcements: ${Object.entries(ann).map(([k, x]) => `${k} ${x ? 'on' : 'off'}`).join(', ')}.`);
        },
    },
    ...Object.keys(ANN_NAMES).map((k) => ({
        group: 'Announcements', keys: [],
        menu: {
            label: () => `${ANN_NAMES[k]}: ${ann[k] ? 'on' : 'off'}`,
            enter: () => { ann[k] = !ann[k]; say(`${ANN_NAMES[k]} ${ann[k] ? 'on' : 'off'}.`); },
        },
    })),
    {
        group: 'Announcements', keys: [],
        menu: { label: () => 'Turn all announcements on', enter: () => { for (const k of Object.keys(ann)) ann[k] = true; say('All announcements on.'); } },
    },
    {
        group: 'Announcements', keys: [],
        menu: { label: () => 'Turn all announcements off', enter: () => { for (const k of Object.keys(ann)) ann[k] = false; say('All announcements off.'); } },
    },

    // ----- General -----
    {
        group: 'General', keys: ['menu'],
        help: [['menu', 'open the action menu window. Tab on an empty line or F2 also opens it']],
        run: () => openMenu(),
    },
    {
        group: 'General', keys: ['h', 'help', '?'],
        help: [['h / help', 'this help']],
        run: () => { for (const l of helpText().trim().split('\n')) say(l); },
        menu: { label: () => 'List all typed commands' },
    },
    {
        group: 'General', keys: ['q', 'quit', 'exit'],
        help: [['q / quit', 'exit']],
        run: () => { say('Goodbye.'); if (conn) conn.disconnect(); setTimeout(() => process.exit(0), 300); },
        menu: { label: () => 'Quit' },
    },
];

const byKey = new Map();
for (const act of actions) for (const k of act.keys) byKey.set(k, act);

function runAction(key, args) {
    const act = byKey.get(key);
    return act.run(args);
}

function helpText() {
    const out = [
        'Type a command and press Enter. Pressing Enter on an empty line repeats the last command.',
        'A number can follow a command with or without a space: "v70" and "v 70" both work.',
        'Press Tab on an empty line, or F2, or type "menu", to open the action menu window.',
    ];
    for (const g of GROUPS) {
        const lines = actions.filter((a) => a.group === g && a.help).flatMap((a) => a.help);
        if (!lines.length) continue;
        out.push('', g);
        for (const [usage, desc] of lines) out.push(`  ${usage.padEnd(14)}${desc}`);
    }
    out.push('', 'This program comes with ABSOLUTELY NO WARRANTY. See sections 15 and 16 of the LICENSE for details.');
    return out.join('\n') + '\n';
}

// ---------- typed commands ----------

async function run(line) {
    const parts = line.trim().split(/\s+/);
    // Allow the value to follow the command with no space when it starts
    // with a digit, + or -: "v70", "t98.5", "bw3", "vol+", "u0.01".
    const joined = /^([a-z]+)([+\-]$|[+\-]?\d.*$)/i.exec(parts[0] || '');
    if (joined) parts.splice(0, 1, joined[1], joined[2]);
    const cmd = (parts[0] || '').toLowerCase();
    const args = parts.slice(1);

    // A bare number tunes (except 0, which mutes).
    if (cmd !== '0' && /^\d+([.,]\d+)?$/.test(cmd)) return tuneTo(cmd);

    const act = byKey.get(cmd);
    if (!act) { say(`Unknown command "${cmd}". Type h for help, or press Tab for the menu.`); return; }
    await act.run(args);
}

// ---------- the action menu window ----------

let menuOpen = false;
let lastMenuId = null;

function menuTree() {
    return GROUPS.map((g) => ({
        label: g,
        items: actions.map((act, id) => ({ act, id })).filter(({ act }) => act.menu && act.group === g).map(({ act, id }) => {
            const m = act.menu;
            const item = { id, label: m.label(), kind: m.choices ? 'choices' : m.ask ? 'ask' : 'run' };
            if (m.ask) { item.prompt = m.ask; item.default = m.default ? m.default() : ''; }
            if (m.choices) item.choices = m.choices().map((c) => ({ label: c.label + (c.current ? ', current' : ''), current: !!c.current }));
            return item;
        }),
    }));
}

async function openMenu() {
    if (menuOpen) { say('The menu window is already open. Press Alt+Tab to find it.'); return; }
    if (pickerOpen) { say('The server window is open. Press Alt+Tab to find it.'); return; }
    menuOpen = true;
    let choice = null;
    try { choice = await showMenu(menuTree(), { selectedId: lastMenuId }); }
    catch (err) { say(`Could not open the menu window: ${err.message}`); return; }
    finally { menuOpen = false; }
    if (!choice) return;
    const id = Number(choice.id);
    const act = actions[id];
    if (!act || !act.menu) return;
    lastMenuId = id;
    try {
        if (choice.value !== undefined) await act.run([String(choice.value)]);
        else if (choice.choice !== undefined) {
            const c = act.menu.choices()[Number(choice.choice)];
            if (c) await act.run(c.args);
        } else if (act.menu.enter) await act.menu.enter();
        else await act.run([]);
    } catch (err) { say(`Error: ${err.message}`); }
}

// ---------- start ----------

if (argv.help) {
    console.log(`Usage: fmdx-a [--url <fm-dx server>] [--auto-play] [--no-resume] [--quiet] [--debug]

  --url <addr>   Connect directly to an fm-dx-webserver URL.
                 Without it the last server is used, or the server list is shown.
  --auto-play    Start audio as soon as it connects.
  --no-resume    Do not reconnect to the last server.
  --quiet        Start with automatic announcements off.
  --debug        Print connection diagnostics.

Settings are saved in ${configPath}
`);
    console.log(helpText());
    process.exit(0);
}

// Tab on an empty line, or F2, opens the menu. Everything else goes to the
// normal command line.
{
    const original = process.stdin.listeners('keypress');
    if (original.length) {
        process.stdin.removeAllListeners('keypress');
        process.stdin.on('keypress', (s, k) => {
            if (k && (k.name === 'f2' || (k.name === 'tab' && rl.line === ''))) {
                openMenu().then(() => rl.prompt());
                return;
            }
            for (const l of original) l.call(process.stdin, s, k);
        });
    }
}

rl.on('line', async (line) => {
    let l = line.trim();
    if (!l) l = lastCommand;
    else lastCommand = l;
    if (l) {
        try { await run(l); } catch (err) { say(`Error: ${err.message}`); }
    }
    rl.prompt();
});
rl.on('close', () => { if (conn) conn.disconnect(); process.exit(0); });
process.on('SIGINT', () => { if (conn) conn.disconnect(); process.exit(0); });

say('FMDX4NVDA. Type h for help, press Tab for the menu, q to quit.');
let startUrl = null;
if (argv.url) {
    startUrl = normalizeUrl(argv.url.includes('://') ? argv.url : `http://${argv.url}`);
    if (!isValidURL(startUrl)) { say('The address given with --url is not valid.'); startUrl = null; }
} else if (argv.resume !== false && !argv['no-resume'] && config.lastUrl && isValidURL(config.lastUrl)) {
    startUrl = config.lastUrl;
}
if (startUrl) connectTo(startUrl);
else openPicker([]).then(() => rl.prompt());
rl.prompt();
