const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const os = require('os');
const DESKDIVE_EXE = process.env.DESKDIVE_EXE || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DeskDive', 'bin', 'deskdive.exe');
const LATEST_SCREEN_PATH = path.join(__dirname, 'uploads', 'deskdive_latest.jpg');

let mcpProc = null;
let mcpReady = false;
let initPromise = null;
let stdoutBuf = '';
let nextRpcId = 10;
const pendingRpc = new Map();

let lastEnvelope = null;
let screenWidth = 1920;
let screenHeight = 1080;
let seqCounter = 1;

function isInstalled() {
    return fs.existsSync(DESKDIVE_EXE);
}

function runDeskDiveCli(args, timeoutMs = 5000) {
    return new Promise((resolve) => {
        if (!isInstalled()) return resolve({ ok: false, error: 'deskdive.exe tidak ditemukan' });
        execFile(DESKDIVE_EXE, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
            resolve({
                ok: !err,
                stdout: String(stdout || '').trim(),
                stderr: String(stderr || '').trim(),
                error: err ? err.message : null
            });
        });
    });
}

async function ensureSessionReady() {
    const st = await runDeskDiveCli(['session', 'status', '--json'], 4000);
    let state = '';
    try {
        const parsed = JSON.parse(st.stdout || '{}');
        state = parsed?.status?.session?.state || '';
    } catch (e) {}

    if (state === 'terminated' || state === 'reviewing') {
        await runDeskDiveCli(['session', 'reset', '--json'], 4000);
        await runDeskDiveCli(['session', 'resume', '--json'], 4000);
    } else if (state === 'paused' || state === 'stopped' || state === 'idle') {
        await runDeskDiveCli(['session', 'resume', '--json'], 4000);
    }
}

function resetMcpState() {
    mcpReady = false;
    initPromise = null;
    stdoutBuf = '';
    for (const [, p] of pendingRpc) {
        clearTimeout(p.timer);
        p.reject(new Error('DeskDive MCP process exited'));
    }
    pendingRpc.clear();
    mcpProc = null;
}

function sendRpcRaw(obj) {
    if (!mcpProc || !mcpProc.stdin || mcpProc.killed) {
        throw new Error('DeskDive MCP stdin tidak aktif');
    }
    mcpProc.stdin.write(JSON.stringify(obj) + '\n');
}

function callRpc(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const id = nextRpcId++;
        const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error(`DeskDive MCP timeout (${method})`));
        }, timeoutMs);
        pendingRpc.set(id, { resolve, reject, timer });
        try {
            sendRpcRaw({ jsonrpc: '2.0', id, method, params });
        } catch (e) {
            clearTimeout(timer);
            pendingRpc.delete(id);
            reject(e);
        }
    });
}

async function ensureMcp() {
    if (!isInstalled()) {
        throw new Error(`deskdive.exe tidak ditemukan di ${DESKDIVE_EXE}`);
    }
    if (mcpProc && !mcpProc.killed && mcpReady) return;
    if (initPromise) return initPromise;

    initPromise = (async () => {
        await ensureSessionReady();

        const args = process.env.DESKDIVE_HEADLESS === '1' ? ['mcp', '--headless'] : ['mcp'];
        mcpProc = spawn(DESKDIVE_EXE, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
        });

        mcpProc.stdout.on('data', (chunk) => {
            stdoutBuf += chunk.toString('utf8');
            const lines = stdoutBuf.split('\n');
            stdoutBuf = lines.pop() || '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                let msg;
                try {
                    msg = JSON.parse(trimmed);
                } catch (e) {
                    continue;
                }
                if (msg.id !== undefined && pendingRpc.has(msg.id)) {
                    const entry = pendingRpc.get(msg.id);
                    pendingRpc.delete(msg.id);
                    clearTimeout(entry.timer);
                    if (msg.error) {
                        const err = new Error(msg.error.message || 'DeskDive MCP error');
                        err.rpcError = msg.error;
                        entry.reject(err);
                    } else {
                        entry.resolve(msg.result);
                    }
                }
            }
        });

        mcpProc.stderr.on('data', (d) => {
            const txt = d.toString('utf8').trim();
            if (txt) console.warn('⚠️ [DeskDive MCP stderr]:', txt.slice(0, 200));
        });

        mcpProc.on('exit', () => {
            resetMcpState();
        });

        await callRpc('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'jambrong-jarvis', version: '1.0' }
        }, 10000);
        sendRpcRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
        mcpReady = true;
    })().finally(() => {
        initPromise = null;
    });

    return initPromise;
}

async function callToolWithAutoRecover(name, args = {}) {
    await ensureMcp();
    try {
        const res = await callRpc('tools/call', { name, arguments: args }, 20000);
        const errTxt = res?.isError ? (res.content || []).map(c => c.text || '').join(' ') : '';
        if (res?.isError && /terminated|paused|reviewing|review|stale|revision|observation|session|rejected/i.test(errTxt)) {
            await ensureSessionReady();
            return await callRpc('tools/call', { name, arguments: args }, 20000);
        }
        return res;
    } catch (err) {
        const msg = String(err.message || '');
        if (/terminated|paused|reviewing|review|stale|revision|observation|session|rejected/i.test(msg)) {
            await ensureSessionReady();
            return await callRpc('tools/call', { name, arguments: args }, 20000);
        }
        throw err;
    }
}

function normPoint(x, y) {
    let nx = Number(x);
    let ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        throw new Error('Koordinat x/y harus angka');
    }
    if (nx > 1) nx = nx / Math.max(1, screenWidth);
    if (ny > 1) ny = ny / Math.max(1, screenHeight);
    return {
        x: Math.max(0, Math.min(1, nx)),
        y: Math.max(0, Math.min(1, ny))
    };
}

async function observe({ goal = '', describeImageFn = null } = {}) {
    const res = await callToolWithAutoRecover('desktop_observe', { max_size: [1024, 576] });
    const content = Array.isArray(res?.content) ? res.content : [];
    const textPart = content.find(c => c.type === 'text')?.text || '{}';
    const imagePart = content.find(c => c.type === 'image' && c.data);

    let meta = {};
    try { meta = JSON.parse(textPart); } catch (e) {}

    if (meta.width) screenWidth = Number(meta.width) || 1920;
    if (meta.height) screenHeight = Number(meta.height) || 1080;
    if (meta.envelope) {
        lastEnvelope = { ...meta.envelope };
        seqCounter = Math.max(seqCounter, Number(meta.envelope.seq || 1));
    }

    if (imagePart?.data) {
        fs.mkdirSync(path.dirname(LATEST_SCREEN_PATH), { recursive: true });
        fs.writeFileSync(LATEST_SCREEN_PATH, Buffer.from(imagePart.data, 'base64'));
    }

    let visionSummary = '';
    if (imagePart?.data && typeof describeImageFn === 'function') {
        const visionPrompt = [
            `Layar Windows ${screenWidth}x${screenHeight}.`,
            goal ? `Target yang dicari: "${goal}".` : '',
            'Sebutkan jendela aktif dan koordinat TEPAT di tengah tombol/elemen target (x, y antara 0.00 sampai 1.00 dari kiri-atas, 2 desimal) untuk setiap target yang diminta. Pastikan bukan ikon video player di sebelahnya.'
        ].filter(Boolean).join(' ');
        visionSummary = await describeImageFn(LATEST_SCREEN_PATH, visionPrompt);
    }

    return {
        ok: true,
        width: screenWidth,
        height: screenHeight,
        activeWindow: meta.active_window || null,
        pointer: meta.pointer?.point || null,
        observationId: meta.observation_id || lastEnvelope?.observation_id || null,
        screenshotPath: imagePart?.data ? LATEST_SCREEN_PATH : null,
        visionSummary
    };
}

function nextEnvelope() {
    if (!lastEnvelope) return null;
    seqCounter += 1;
    return {
        session_id: lastEnvelope.session_id,
        generation_id: lastEnvelope.generation_id,
        observation_id: lastEnvelope.observation_id,
        scene_revision: lastEnvelope.scene_revision,
        seq: seqCounter,
        command_id: `jam-${Date.now()}-${seqCounter}`
    };
}

async function act(params = {}) {
    const actionName = String(params.action || '').toLowerCase().trim();
    if (!actionName) throw new Error('Parameter action wajib diisi');

    if (!lastEnvelope) {
        await observe({});
    }

    let payload = {};
    if (actionName === 'move') {
        payload = { action: { move: { target: { point: normPoint(params.x, params.y) } } } };
    } else if (actionName === 'click') {
        payload = {
            action: {
                click: {
                    target: { point: normPoint(params.x, params.y) },
                    button: params.button || 'left',
                    count: Number(params.count || 1)
                }
            }
        };
    } else if (actionName === 'double_click') {
        payload = {
            action: {
                click: {
                    target: { point: normPoint(params.x, params.y) },
                    button: 'left',
                    count: 2
                }
            }
        };
    } else if (actionName === 'right_click') {
        payload = {
            action: {
                click: {
                    target: { point: normPoint(params.x, params.y) },
                    button: 'right',
                    count: 1
                }
            }
        };
    } else if (actionName === 'drag') {
        payload = {
            action: {
                drag: {
                    from: { point: normPoint(params.x, params.y) },
                    to: { point: normPoint(params.to_x, params.to_y) }
                }
            }
        };
    } else if (actionName === 'scroll') {
        const pt = (params.x !== undefined && params.y !== undefined) ? normPoint(params.x, params.y) : { x: 0.5, y: 0.5 };
        payload = {
            action: {
                scroll: {
                    target: { point: pt },
                    delta: Number(params.delta || -3)
                }
            }
        };
    } else if (actionName === 'type') {
        payload = { action: { text: String(params.text || '') } };
    } else if (actionName === 'fill') {
        // Klik (atau triple-click jika clear_first) koordinat field agar teks lama langsung terseleksi tanpa Ctrl+A yang memicu DeskDive review
        if (params.x !== undefined && params.y !== undefined) {
            await act({ action: 'click', x: params.x, y: params.y, button: 'left', count: params.clear_first ? 3 : 1 });
            await new Promise(r => setTimeout(r, 120));
        }
        const typeRes = await act({ action: 'type', text: String(params.text || '') });
        if (params.press_enter) {
            await new Promise(r => setTimeout(r, 280));
            await act({ action: 'key', keys: ['Enter'] });
        }
        return { ok: typeRes.ok, action: 'fill', typed: String(params.text || ''), detail: typeRes.detail };
    } else if (actionName === 'key') {
        const chord = Array.isArray(params.keys) ? params.keys : [String(params.text || 'Enter')];
        payload = { action: { key: { chord } } };
    } else if (['open_url', 'launch_app', 'focus_window', 'clipboard_paste'].includes(actionName)) {
        payload = {
            semantic_action: {
                intent: actionName,
                target: String(params.text || params.target || ''),
                expected_effect: String(params.expected_effect || `Execute ${actionName}`)
            }
        };
    } else if (actionName === 'wait') {
        payload = { action: { wait: { secs: Number(params.secs || 1), nanos: 0 } } };
    } else {
        throw new Error(`Action tidak dikenal: ${actionName}`);
    }

    const executeWithEnv = async () => {
        const env = nextEnvelope();
        if (env) payload.envelope = env;
        return await callToolWithAutoRecover('desktop_act', payload);
    };

    let res;
    try {
        res = await executeWithEnv();
        const errTxt = res?.isError ? (res.content || []).map(c => c.text || '').join(' ') : '';
        if (res?.isError && /observation|revision|envelope|stale|terminated|paused|reviewing|review|rejected/i.test(errTxt)) {
            await ensureSessionReady();
            await observe({});
            res = await executeWithEnv();
        }
    } catch (err) {
        if (/observation|revision|envelope|stale|terminated|paused|reviewing|review|rejected/i.test(String(err.message || ''))) {
            await ensureSessionReady();
            await observe({});
            res = await executeWithEnv();
        } else {
            throw err;
        }
    }

    const textOut = (res?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    try {
        const parsed = JSON.parse(textOut || '{}');
        if (parsed.scene_revision !== undefined && lastEnvelope) {
            lastEnvelope.scene_revision = parsed.scene_revision;
        }
    } catch (e) {}

    return { ok: !res?.isError, action: actionName, detail: textOut || 'OK' };
}

async function stop() {
    if (!isInstalled()) return { ok: false, error: 'deskdive.exe tidak ditemukan' };
    try {
        const res = await callToolWithAutoRecover('session_stop', {});
        const txt = (res?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
        return { ok: true, detail: txt || 'Session stopped' };
    } catch (e) {
        const cli = await runDeskDiveCli(['session', 'stop', '--json'], 4000);
        return { ok: cli.ok, detail: cli.stdout || cli.error };
    }
}

module.exports = {
    isInstalled,
    ensureMcp,
    observe,
    act,
    stop,
    LATEST_SCREEN_PATH
};
