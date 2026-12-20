// live_voice.js — Everything AI Live (Gemini Live API, native audio, bicara dua arah)
// Arsitektur: PWA <--ws(/ws-live)--> server ini <--ws--> Gemini BidiGenerateContent
// Hemat kuota (FREE TIER): 1 sesi = 1 koneksi Gemini, auto-close saat idle / disconnect.

const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const deskdiveBridge = require('./deskdive_bridge');
const youtubeHelper = require('./youtube_helper');
const { describeImageWithGeminiVision } = require('./aiEngine');

const LIVE_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const DEFAULT_MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-2.5-flash-native-audio-latest';
const IDLE_TIMEOUT_MS = Number(process.env.GEMINI_LIVE_IDLE_MS || 120000);
const MAX_SESSION_MS = Number(process.env.GEMINI_LIVE_MAX_MS || 10 * 60 * 1000);

function getApiKey() {
    return process.env.GEMINI_API_KEY || '';
}

function buildSystemInstruction(contextFn) {
    return contextFn ? contextFn() : 'Kamu Everything AI, co-pilot AI User.';
}

// Kirim padding silence real-time (50ms per frame @16k mono PCM16).
// VAD Gemini menghitung durasi diam berdasarkan wall-clock, jadi frame TIDAK boleh di-blast sekaligus.
function padSilence(gemini, frames = 24) {
    if (!gemini || gemini.readyState !== WebSocket.OPEN) return;
    const silent = Buffer.alloc(800 * 2).toString('base64');
    let n = 0;
    const iv = setInterval(() => {
        if (n >= frames || !gemini || gemini.readyState !== WebSocket.OPEN) {
            clearInterval(iv);
            return;
        }
        try {
            gemini.send(JSON.stringify({
                realtimeInput: { audio: { data: silent, mimeType: 'audio/pcm;rate=16000' } }
            }));
        } catch (e) { clearInterval(iv); }
        n++;
    }, 50);
}

/**
 * Bridge satu sesi Live: clientWs (PWA) <-> Gemini.
 * Pesan dari PWA:
 *   { type: 'audio', data: <base64 pcm16 16k mono> }  -> diteruskan ke Gemini
 *   { type: 'text', text: '...' }                       -> turn teks
 *   { type: 'audio_stream_end' }                        -> tandai giliran user selesai
 *   { type: 'ping' }
 * Pesan ke PWA:
 *   { type: 'ready' } | { type: 'audio', data, mimeType } | { type: 'transcript', role, text }
 *   { type: 'turn_complete' } | { type: 'error', message } | { type: 'closed', reason }
 */
function attach(clientWs, options = {}) {
    const apiKey = getApiKey();
    if (!apiKey) {
        clientWs.send(JSON.stringify({ type: 'error', message: 'GEMINI_API_KEY belum diset di .env' }));
        clientWs.close();
        return;
    }

    const model = options.model || DEFAULT_MODEL;
    const startedAt = Date.now();
    let lastActivity = Date.now();
    let gemini = null;
    let closed = false;
    let isExecutingTool = false;

    const send = (obj) => {
        if (clientWs.readyState === 1) {
            try { clientWs.send(JSON.stringify(obj)); } catch (e) {}
        }
    };

    const cleanup = (reason) => {
        if (closed) return;
        closed = true;
        clearInterval(idleTimer);
        try { if (gemini && gemini.readyState === WebSocket.OPEN) gemini.close(); } catch (e) {}
        try { if (clientWs.readyState === 1) clientWs.close(); } catch (e) {}
        if (typeof options.onClose === 'function') {
            try { options.onClose(reason, Date.now() - startedAt); } catch (e) {}
        }
    };

    const idleTimer = setInterval(() => {
        const idleFor = Date.now() - lastActivity;
        if (idleFor > IDLE_TIMEOUT_MS) {
            send({ type: 'closed', reason: 'idle' });
            cleanup('idle');
        } else if (Date.now() - startedAt > MAX_SESSION_MS) {
            send({ type: 'closed', reason: 'max_duration' });
            cleanup('max_duration');
        }
    }, 5000);

    const url = `${LIVE_ENDPOINT}?key=${encodeURIComponent(apiKey)}`;
    gemini = new WebSocket(url);

    gemini.on('open', () => {
        gemini.send(JSON.stringify({
            setup: {
                model: `models/${model}`,
                generationConfig: {
                    responseModalities: ['AUDIO'],
                    speechConfig: {
                        voiceConfig: {
                            prebuiltVoiceConfig: { voiceName: options.voice || process.env.GEMINI_LIVE_VOICE || 'Puck' }
                        }
                    }
                },
                systemInstruction: { parts: [{ text: buildSystemInstruction(options.systemInstruction) + '\n\nATURAN DESKDIVE & YOUTUBE LIVE WAJIB:\n- Kamu punya tool: deskdive_observe, deskdive_act, deskdive_stop, prepare_youtube_upload.\n- Folder default upload video adalah ~/Downloads/siap-upload. Jika User minta upload video ke YouTube (tanpa path sekalipun, misal "upload video ke youtube" atau "upload video nomer 1"), langsung panggil prepare_youtube_upload (video_path="latest" atau "nomer 1") untuk analisis isi video + buka youtube.com/upload di Chrome configured Chrome profile, lalu lanjutkan klik Pilih File -> pilih file (Alt+N -> type resolvedPath -> Enter) -> isi Judul (clear_first=true) & Deskripsi -> Visibility.\n- WAJIB BICARA NATURAL: Setiap kali selesai toolResponse, selalu konfirmasi singkat dengan suaramu.' }] },
                tools: [{
                    functionDeclarations: [
                        {
                            name: 'deskdive_observe',
                            description: 'Lihat layar desktop Windows User via DeskDive dan dapatkan koordinat (x,y) 0.00-1.00 elemen target.',
                            parameters: {
                                type: 'OBJECT',
                                properties: { goal: { type: 'STRING', description: 'Elemen atau target yang dicari di layar' } }
                            }
                        },
                        {
                            name: 'deskdive_act',
                            description: 'Kontrol kursor mouse, klik, ketik teks, scroll, atau shortcut keyboard di Windows User via DeskDive.',
                            parameters: {
                                type: 'OBJECT',
                                properties: {
                                    action: { type: 'STRING', description: 'move|click|double_click|right_click|drag|scroll|type|fill|key|open_url|launch_app|focus_window|wait' },
                                    x: { type: 'NUMBER' },
                                    y: { type: 'NUMBER' },
                                    to_x: { type: 'NUMBER' },
                                    to_y: { type: 'NUMBER' },
                                    text: { type: 'STRING' },
                                    clear_first: { type: 'BOOLEAN' },
                                    press_enter: { type: 'BOOLEAN' },
                                    keys: { type: 'ARRAY', items: { type: 'STRING' } },
                                    delta: { type: 'INTEGER' }
                                },
                                required: ['action']
                            }
                        },
                        {
                            name: 'deskdive_stop',
                            description: 'Hentikan sesi kontrol DeskDive dan lepas input.',
                            parameters: { type: 'OBJECT', properties: {} }
                        },
                        {
                            name: 'prepare_youtube_upload',
                            description: 'Analisis isi video dari folder ~/Downloads/siap-upload (kosong/latest = paling baru, atau "nomer 1") lalu buka YouTube Upload di Chrome configured Chrome profile.',
                            parameters: {
                                type: 'OBJECT',
                                properties: {
                                    video_path: { type: 'STRING', description: 'Opsional: kosong/"latest" atau "nomer 1" atau nama/path file' },
                                    hint: { type: 'STRING', description: 'Catatan opsional tentang video' }
                                }
                            }
                        }
                    ]
                }],
                inputAudioTranscription: {},
                outputAudioTranscription: {},
                // VAD: tutup giliran user setelah ~350ms diam, biar responsif & minim jeda.
                realtimeInputConfig: {
                    automaticActivityDetection: {
                        silenceDurationMs: Number(process.env.GEMINI_LIVE_SILENCE_MS || 350),
                        prefixPaddingMs: 150
                    }
                }
            }
        }));
    });

    gemini.on('message', (raw) => {
        lastActivity = Date.now();
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

        if (msg.setupComplete) {
            send({ type: 'ready', model });
            return;
        }

        if (Buffer.isBuffer(raw) && raw.length && raw[0] !== 0x7b) {
            // frame biner (jarang) — kirim apa adanya sebagai audio
            send({ type: 'audio', data: raw.toString('base64'), mimeType: 'audio/pcm;rate=24000' });
            return;
        }

        const sc = msg.serverContent;
        if (sc) {
            const parts = sc.modelTurn?.parts || [];
            for (const p of parts) {
                if (p.inlineData?.data) {
                    send({ type: 'audio', data: p.inlineData.data, mimeType: p.inlineData.mimeType || 'audio/pcm;rate=24000' });
                } else if (p.text) {
                    send({ type: 'model_text', text: p.text });
                }
            }
            if (sc.inputTranscription?.text) {
                send({ type: 'transcript', role: 'user', text: sc.inputTranscription.text });
            }
            if (sc.outputTranscription?.text) {
                send({ type: 'transcript', role: 'jambrong', text: sc.outputTranscription.text });
            }
            if (sc.interrupted) {
                send({ type: 'interrupted' });
            }
            if (sc.turnComplete) {
                send({ type: 'turn_complete' });
            }
            return;
        }

        if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
            console.log(`🛠️ [Live Voice ToolCall]:`, msg.toolCall.functionCalls.map(f => `${f.name}(${JSON.stringify(f.args || {}).slice(0, 80)})`).join(', '));
            isExecutingTool = true;
            lastActivity = Date.now();
            (async () => {
                const functionResponses = [];
                try {
                    for (const fc of msg.toolCall.functionCalls) {
                        const name = fc.name;
                        const args = fc.args || {};
                        let resultObj = { ok: false, error: 'Unknown tool' };
                        try {
                            if (name === 'deskdive_observe') {
                                send({ type: 'transcript', role: 'jambrong', text: '👁️ Lagi lihat layar...' });
                                const obs = await deskdiveBridge.observe({ goal: args.goal || '', describeImageFn: describeImageWithGeminiVision });
                                resultObj = { ok: obs.ok, screen: `${obs.width}x${obs.height}`, activeWindow: obs.activeWindow, pointer: obs.pointer, vision: obs.visionSummary };
                            } else if (name === 'deskdive_act') {
                                send({ type: 'transcript', role: 'jambrong', text: `🖱️ ${args.action || 'aksi'}...` });
                                resultObj = await deskdiveBridge.act(args);
                                resultObj.instructionForVoice = 'Aksi selesai. Sekarang WAJIB ucapkan konfirmasi singkat & natural ke User dengan suaramu (misal: "Oke User, udah gue klik" atau "Siap, udah gue ketik").';
                            } else if (name === 'deskdive_stop') {
                                resultObj = await deskdiveBridge.stop();
                            } else if (name === 'prepare_youtube_upload') {
                                send({ type: 'transcript', role: 'jambrong', text: '🎬 Analisis isi video & buka YouTube configured Chrome profile...' });
                                resultObj = await youtubeHelper.prepareYoutubeUpload({ videoPath: args.video_path || '', hint: args.hint || '', openChrome: true });
                            }
                        } catch (err) {
                            resultObj = { ok: false, error: err.message };
                        }
                        functionResponses.push({
                            id: fc.id,
                            name,
                            response: { result: resultObj }
                        });
                    }
                    if (gemini && gemini.readyState === WebSocket.OPEN) {
                        lastActivity = Date.now();
                        gemini.send(JSON.stringify({ toolResponse: { functionResponses } }));
                    }
                } finally {
                    isExecutingTool = false;
                }
            })();
            return;
        }

        if (msg.error) {
            send({ type: 'error', message: String(msg.error.message || 'Gemini Live error').slice(0, 300) });
            cleanup('gemini_error');
        }
    });

    gemini.on('error', (err) => {
        send({ type: 'error', message: `Gemini Live: ${err.message}` });
        cleanup('gemini_ws_error');
    });

    gemini.on('close', (code, reasonBuf) => {
        const reason = reasonBuf?.toString?.() || '';
        console.log(`🎙️ [Live Voice] Gemini closed: code=${code} reason=${reason}`);
        if (!closed) {
            send({ type: 'closed', reason: `gemini_close:${code}${reason ? ' ' + reason.slice(0, 120) : ''}` });
            cleanup('gemini_close');
        }
    });

    // RMS dari frame PCM16 base64 (kecil & murah) — buat deteksi user beneran ngomong.
    function frameHasVoice(b64) {
        try {
            const buf = Buffer.from(b64, 'base64');
            const n = Math.floor(buf.length / 2);
            if (!n) return false;
            let sum = 0;
            for (let i = 0; i < n; i++) {
                const v = buf.readInt16LE(i * 2) / 32768;
                sum += v * v;
            }
            return Math.sqrt(sum / n) > 0.005;
        } catch (e) {
            return false;
        }
    }

    clientWs.on('message', (raw) => {
        let data;
        try { data = JSON.parse(raw.toString()); } catch (e) { return; }
        if (closed) return;
        if (gemini.readyState !== WebSocket.OPEN && data.type !== 'close') return;

        if (data.type === 'audio' && data.data) {
            // Jangan kirim noise mic saat tool DeskDive sedang dieksekusi agar turn toolResponse tidak terinterupsi.
            if (isExecutingTool) return;
            if (frameHasVoice(data.data)) lastActivity = Date.now();
            gemini.send(JSON.stringify({
                realtimeInput: {
                    audio: { data: data.data, mimeType: data.mimeType || 'audio/pcm;rate=16000' }
                }
            }));
            return;
        }

        if (data.type === 'audio_stream_end') {
            // Gemini Live pakai VAD. `audioStreamEnd` saja tidak memicu balasan —
            // kita kirim padding silence ~800ms biar VAD menutup giliran user.
            lastActivity = Date.now();
            padSilence(gemini, 16);
            return;
        }

        if (data.type === 'text' && data.text) {
            gemini.send(JSON.stringify({
                clientContent: {
                    turns: [{ role: 'user', parts: [{ text: String(data.text) }] }],
                    turnComplete: true
                }
            }));
            return;
        }

        if (data.type === 'close') {
            send({ type: 'closed', reason: 'client_close' });
            cleanup('client_close');
        }
    });

    clientWs.on('close', () => cleanup('client_gone'));
    clientWs.on('error', () => cleanup('client_error'));
}

module.exports = { attach, DEFAULT_MODEL, IDLE_TIMEOUT_MS, MAX_SESSION_MS };