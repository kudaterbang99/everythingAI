/**
 * remote_desktop.js — Remote desktop Jarvis/Jambrong.
 *
 * Menjembatani PWA (WebSocket /ws-remote) dengan remote_agent.py:
 *   - PWA  -> agent : JSON perintah (move/click/key/text/config)
 *   - agent -> PWA  : frame JPEG (binary) + meta JSON
 *
 * Desain:
 *   - Satu proses Python dipakai bersama (bukan spawn per frame).
 *   - Capture hanya jalan kalau ada viewer (PWA) yang terhubung -> hemat CPU.
 *   - Auto-respawn kalau proses agent mati.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const AGENT_SCRIPT = path.join(__dirname, 'remote_agent.py');

const KIND_FRAME = 1;
const KIND_META = 2;
const KIND_LOG = 3;

const DEFAULT_CONFIG = { fps: 8, quality: 55, scale: 0.6, monitor: 1 };

// Config aktif – dipakai supaya config dari viewer tidak ketimpa default saat agent baru start.
let currentCfg = { ...DEFAULT_CONFIG };

let proc = null;
let respawnTimer = null;
let quitting = false;
const viewers = new Set();
let buf = Buffer.alloc(0);
let lastMeta = null;
let droppedFrames = 0;

function pythonBin() {
    return process.platform === 'win32' ? 'python' : 'python3';
}

function sendRaw(obj) {
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false;
    try {
        proc.stdin.write(JSON.stringify(obj) + '\n');
        return true;
    } catch (e) {
        return false;
    }
}

function broadcastJson(obj) {
    const payload = JSON.stringify(obj);
    for (const ws of viewers) {
        try {
            if (ws.readyState === 1) ws.send(payload);
        } catch (e) {}
    }
}

function broadcastFrame(jpeg) {
    // Kalau ada viewer yang buffer-nya numpuk (HP lemot), skip frame ini
    // daripada bikin antrean makin panjang.
    for (const ws of viewers) {
        try {
            if (ws.readyState !== 1) continue;
            if (ws.bufferedAmount > 1_500_000) {
                droppedFrames++;
                continue;
            }
            ws.send(jpeg, { binary: true });
        } catch (e) {}
    }
}

function handlePacket(kind, payload) {
    if (kind === KIND_FRAME) {
        broadcastFrame(payload);
        return;
    }
    let data = null;
    try {
        data = JSON.parse(payload.toString('utf8'));
    } catch (e) {
        return;
    }
    if (kind === KIND_META) {
        lastMeta = data;
        broadcastJson({ type: 'remote_meta', ...data });
    } else if (kind === KIND_LOG) {
        if (data.pong !== undefined) {
            broadcastJson({ type: 'remote_pong', t: data.pong });
        } else if (data.error) {
            broadcastJson({ type: 'remote_log', level: 'error', message: data.error });
        } else {
            broadcastJson({ type: 'remote_log', level: 'info', message: data.log });
        }
    }
}

function onData(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 5) {
        const total = buf.readUInt32BE(0);
        if (total < 1 || total > 32 * 1024 * 1024) {
            // stream rusak -> reset supaya tidak nyangkut selamanya
            buf = Buffer.alloc(0);
            return;
        }
        if (buf.length < 4 + total) return;
        const kind = buf.readUInt8(4);
        const payload = buf.subarray(5, 4 + total);
        buf = buf.subarray(4 + total);
        handlePacket(kind, payload);
    }
}

function startAgent() {
    if (proc || quitting) return;
    if (!fs.existsSync(AGENT_SCRIPT)) {
        console.error('[remote] remote_agent.py tidak ditemukan');
        return;
    }

    proc = spawn(pythonBin(), ['-u', AGENT_SCRIPT], {
        cwd: __dirname,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
    });

    proc.stdout.on('data', onData);

    let stderrBuf = '';
    proc.stderr.on('data', (d) => {
        stderrBuf = (stderrBuf + d.toString()).slice(-800);
        console.warn('[remote:py]', d.toString().trim().slice(0, 300));
    });

    proc.on('exit', (code) => {
        proc = null;
        buf = Buffer.alloc(0);
        lastMeta = null;
        if (!quitting) {
            broadcastJson({
                type: 'remote_log',
                level: 'error',
                message: `Agent remote berhenti (code ${code}). Restart otomatis...`
            });
            clearTimeout(respawnTimer);
            respawnTimer = setTimeout(() => {
                if (viewers.size) startAgent();
            }, 1500);
        }
    });

    proc.on('error', (e) => {
        console.error('[remote] gagal start agent:', e.message);
        proc = null;
    });

    // Config awal + status viewer
    setTimeout(() => {
        sendRaw({ cmd: 'config', ...currentCfg });
        sendRaw({ cmd: 'viewers', n: viewers.size });
    }, 400);
}

/**
 * Attach satu client PWA ke stream remote.
 */
function attach(ws, { fps, quality, scale, monitor } = {}) {
    const cfg = { ...currentCfg };
    const num = (v) => {
        if (v === null || v === undefined || v === '') return NaN;
        return Number(v);
    };
    if (Number.isFinite(num(fps))) cfg.fps = Math.max(1, Math.min(20, num(fps)));
    if (Number.isFinite(num(quality))) cfg.quality = Math.max(20, Math.min(90, num(quality)));
    if (Number.isFinite(num(scale))) cfg.scale = Math.max(0.25, Math.min(1, num(scale)));
    if (Number.isFinite(num(monitor))) cfg.monitor = Math.max(1, Math.min(9, num(monitor)));
    currentCfg = cfg;

    viewers.add(ws);
    startAgent();

    const pushCfg = () => {
        sendRaw({ cmd: 'config', ...currentCfg });
        sendRaw({ cmd: 'viewers', n: viewers.size });
    };
    pushCfg();
    // Agent butuh ~300ms buat init mss; kirim ulang biar config pasti kepasang.
    setTimeout(pushCfg, 700);

    try {
        ws.send(JSON.stringify({ type: 'remote_ready', ...cfg, screen: lastMeta }));
    } catch (e) {}

    ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        let msg = null;
        try {
            msg = JSON.parse(raw.toString());
        } catch (e) {
            return;
        }
        if (!msg || !msg.cmd) return;

        // Whitelist perintah supaya WS tidak jadi jalan pintas eksekusi apa pun
        switch (msg.cmd) {
            case 'move':
            case 'down':
            case 'up':
            case 'scroll':
            case 'text':
            case 'hotkey':
            case 'key':
            case 'lock':
            case 'ping':
                sendRaw(msg);
                break;
            case 'click':
                sendRaw(msg);
                break;
            case 'config': {
                const patch = { cmd: 'config' };
                for (const k of ['fps', 'quality', 'scale', 'monitor']) {
                    if (msg[k] !== undefined) {
                        patch[k] = msg[k];
                        if (Number.isFinite(Number(msg[k]))) currentCfg[k] = Number(msg[k]);
                    }
                }
                sendRaw(patch);
                break;
            }
            case 'reconnect':
                restartAgent();
                break;
            default:
                break;
        }
    });

    const cleanup = () => {
        viewers.delete(ws);
        sendRaw({ cmd: 'viewers', n: viewers.size });
        if (viewers.size === 0) {
            // Biar laptop tidak terus-terusan encode frame tanpa penonton
            sendRaw({ cmd: 'config', fps: 1 });
        }
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);

    return cfg;
}

function restartAgent() {
    if (!proc) {
        startAgent();
        return;
    }
    const p = proc;
    proc = null;
    try { p.kill(); } catch (e) {}
    setTimeout(() => startAgent(), 600);
}

function stats() {
    return {
        agentAlive: !!proc,
        viewers: viewers.size,
        droppedFrames,
        screen: lastMeta
    };
}

function shutdown() {
    quitting = true;
    clearTimeout(respawnTimer);
    if (proc) {
        try { sendRaw({ cmd: 'quit' }); } catch (e) {}
        try { proc.stdin.end(); } catch (e) {}
        setTimeout(() => {
            try { proc && proc.kill(); } catch (e) {}
        }, 500);
    }
}

module.exports = { attach, startAgent, restartAgent, stats, shutdown, DEFAULT_CONFIG };