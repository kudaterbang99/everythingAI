process.on('uncaughtException', (err) => {

    console.error('💥 [Server UncaughtException Guard]:', err?.message || err);

});

process.on('unhandledRejection', (reason) => {

    console.error('💥 [Server UnhandledRejection Guard]:', reason?.message || reason);

});



const fs = require('fs');

const express = require('express');

const http = require('http');

const https = require('https');

const { WebSocketServer } = require('ws');

const path = require('path');

const os = require('os');

const crypto = require('crypto');

const { exec, execFile, spawn } = require('child_process');

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestWaWebVersion } = require('@whiskeysockets/baileys');

const pino = require('pino');

const tvController = require('./tv_controller');
const partyGame = require('./party_game');

const liveVoice = require('./live_voice');
const remoteDesktop = require('./remote_desktop');

const timeMachine = require('./time_machine');

// Persona untuk sesi Jambrong Live (dipanggil sekali per sesi, bukan per turn — hemat token)
function buildLivePersona() {
    const now = new Date();
    const jam = now.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'full', timeStyle: 'short' });
    return [
        'Kamu JAMBRONG, co-pilot AI pribadi User (panggil dia "User").',
        'Gaya bicara: santai, akrab, pakai "gue/lu", tajam, to the point. Bahasa Indonesia sehari-hari.',
        'Ini percakapan SUARA dua arah (live), jadi:',
        '- Jawab 1-2 kalimat pendek, jangan monolog. Kalimat harus enak diucapkan, tanpa markdown, tanpa bullet, tanpa simbol aneh.',
        '- Jangan sebut kamu AI atau model bahasa. Kamu Jambrong.',
        '- Kalau User minta hal berat (bikin fitur, debug repo, analisis panjang), bilang singkat bahwa itu dikerjakan di background task dan hasilnya masuk ke PWA.',
        '- Kalau tidak tahu, bilang tidak tahu. Jangan mengarang.',
        `Waktu sekarang: ${jam} WIB.`,
        'Domain kerja User: Software Engineering (PBB, NJOP, SKPD, STPD, RKPT, Keberatan, Banding), Laravel/Livewire, Nuxt/Vue, Next/React, Oracle/MySQL/Supabase.',
        'Kamu punya memori lintas sesi di SQLite dan bisa mengontrol laptop User lewat mode chat PWA — sebutkan itu kalau relevan.'
    ].join('\n');
}

const memoryDb = require('./memory_db');

const laptopActions = require('./laptop_actions');

const aiEngine = require('./aiEngine');
const modelCatalog = require('./model_catalog');

const emailService = require('./emailService');

const taskRunner = require('./task_runner');

let activeAiEngine = ['opencode', 'deepseek', 'antigravity'].includes((process.env.AI_ENGINE || '').toLowerCase())
    ? process.env.AI_ENGINE.toLowerCase()
    : 'opencode';

let openCodeProcess = null;
async function ensureOpenCodeServer() {
    // v2 (Rune) sudah tersambung lewat service.json — jangan spawn instance 4096 kalau v2 hidup.
    const v2Info = aiEngine.getOpenCodeBridgeInfo();
    if (v2Info.mode === 'v2') {
        try {
            const svc = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json'), 'utf8'));
            const check = await fetch(`${v2Info.url}/api/session/${encodeURIComponent(v2Info.sessionId || 'x')}`, {
                headers: { 'Authorization': 'Basic ' + Buffer.from(`opencode:${svc.password}`).toString('base64') }
            });
            if (check.status !== 401 && check.status !== 0) return true;
        } catch (e) {}
    }
    try {
        const res = await fetch('http://127.0.0.1:4096/global/health');
        if (res.ok) return true;
    } catch (e) {}
    if (openCodeProcess) return false;
    try {
        console.log('🚀 [OpenCode GUI]: Launching opencode web on http://127.0.0.1:4096...');
        openCodeProcess = spawn('opencode', ['web', '--port', '4096', '--hostname', '127.0.0.1'], {
            cwd: __dirname,
            stdio: ['ignore', 'ignore', 'ignore'],
            windowsHide: true,
            shell: true
        });
        openCodeProcess.on('exit', () => { openCodeProcess = null; });
        return true;
    } catch (e) {
        console.warn('⚠️ [OpenCode GUI Spawn Error]:', e.message);
        return false;
    }
}

const WORK_SESSION_DIR = String(process.env.OPENCODE_WORK_DIR || 'D:\\AI\\jarvis');

// Handler task berat: jalan di sesi kerja OpenCode v2 terpisah (bukan sesi chat User),
// biar aman walau HP putus & konteks chat tetap ringan.
async function jambrongOpenCodeTaskHandler(task, ctx) {
    const prompt = String(task.goal || task.title || '').trim();
    if (!prompt) throw new Error('Task tidak punya goal/prompt');

    let reply = '';
    try {
        ctx.progress('Menghubungkan worker ke OpenCode v2...');
        const workSid = await aiEngine.getOrCreateOpenCodeV2WorkSession({
            title: 'Jambrong Task Worker',
            directory: WORK_SESSION_DIR
        });
        if (workSid) {
            ctx.progress(`Dikerjakan di sesi kerja ${workSid}...`);
            const result = await aiEngine.queryOpenCodeV2(
                `${prompt}\n\n[Background Task #${task.id} dari Jambrong: kerjakan tuntas sampai selesai, jangan pakai tool question/konfirmasi interaktif. Tulis ringkasan hasil akhir yang jelas untuk User di akhir.]`,
                { sessionId: workSid, timeoutMs: 60 * 60 * 1000 }
            );
            reply = result && result.reply ? String(result.reply).trim() : '';
        }
    } catch (ocErr) {
        console.warn(`⚠️ [Task #${task.id} OpenCode v2 error, fallback ke DeepSeek]:`, ocErr.message);
    }

    if (!reply && process.env.DEEPSEEK_API_KEY) {
        ctx.progress('OpenCode v2 tidak aktif/kosong, lanjut dikerjakan via DeepSeek Engine + tools...');
        const dsPrompt = `[Heavy Task #${task.id} dari User]: "${prompt}"\n\nKerjakan tuntas sampai selesai menggunakan tool (read_file, write_file, edit_file, run_command). Laporkan hanya hasil yang benar-benar sudah dilakukan dan diverifikasi.`;
        const dsOut = await aiEngine.queryDeepSeekWithTools(dsPrompt, {
            timeoutMs: 1800000,
            maxToolLoops: 150,
            memoryDb,
            useTools: true,
            onProgress: (stepText) => ctx.progress(stepText)
        });
        if (dsOut && !dsOut.startsWith('⚠️ DeepSeek lagi gangguan')) {
            reply = String(dsOut).trim();
        }
    }

    if (!reply) throw new Error('Worker OpenCode v2 & DeepSeek gagal mengembalikan jawaban');

    // Push hasil ke PWA (bubble proaktif) + simpan ke memori chat
    try {
        memoryDb.addChatMessage({ channel: 'pwa', sender: 'Jambrong', role: 'jambrong', message: `[Task #${task.id} selesai] ${reply}` });
    } catch (e) {}
    broadcast({
        type: 'jarvis_response',
        proactiveMode: true,
        reply: `✅ [Task #${task.id} — ${task.title}] selesai, User:\n\n${reply}`
    });

    // Kabari WA User kalau diminta / task terkait WA
    try {
        if (/\b(wa|whatsapp|kabari|notif)\b/i.test(prompt) && waSock && waStatus === 'Connected') {
            await waSock.sendMessage(`${MY_PHONE_NUMBER}@s.whatsapp.net`, {
                text: `✅ Task #${task.id} (${task.title}) selesai:\n\n${String(reply).slice(0, 3500)}`
            });
        }
    } catch (e) {}

    return reply;
}

taskRunner.registerHandler('jambrong_opencode', jambrongOpenCodeTaskHandler);

function isHeavyTaskPrompt(text = '') {
    const clean = String(text || '').trim();
    if (!clean) return false;
    // Hanya masuk background queue jika User eksplisit pakai /task atau /berat; selain itu langsung kerjain di PWA.
    return /^\/(?:task|berat)\b/i.test(clean);
}

let activeTunnelProvider = ['cloudflare', 'pinggy', 'localhost.run'].includes((process.env.TUNNEL_PROVIDER || '').toLowerCase())
    ? process.env.TUNNEL_PROVIDER.toLowerCase()
    : 'cloudflare';

const sentSelfChatIds = new Set();

function trackSentSelfChatId(id) {
    if (!id) return;
    sentSelfChatIds.add(id);
    if (sentSelfChatIds.size > 200) {
        const first = sentSelfChatIds.values().next().value;
        sentSelfChatIds.delete(first);
    }
}



const app = express();

const server = http.createServer(app);

const wss = new WebSocketServer({ server });



const PORT = 3333;

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');

const GOOGLE_API_KEY = ''; // REMOVED (Using Antigravity Brain directly)



// ==========================================

// GATEKEEPER PIN SECURITY

// ==========================================

const JAMBRONG_PIN = '280397';

const AUTH_TOKEN = crypto.createHash('sha256').update(`jambrong_${JAMBRONG_PIN}_secure_secret`).digest('hex');



const QUEUE_FILE = path.join(__dirname, 'action_queue.json');

const RESPONSES_FILE = path.join(__dirname, 'action_responses.json');



function pushActionRequest(type, senderName, jid, text) {

    const req = {

        id: `req_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,

        type, // 'summarize' or 'reply'

        sender: senderName,

        jid,

        text,

        status: 'PENDING',

        created_at: new Date().toISOString()

    };

    let queue = [];

    if (fs.existsSync(QUEUE_FILE)) {

        try { queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8') || '[]'); } catch(e){}

    }

    queue.push(req);

    fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 2));

    console.log(`📥 [Action Enqueued to Antigravity]: ${type} for ${senderName}`);

    return req.id;

}





// User's own phone / LID identifier for tag detection

const MY_PHONE_NUMBER = process.env.MY_PHONE_NUMBER || '';

const WIFE_PHONE_NUMBER = process.env.SPOUSE_PHONE_NUMBER || '';

const MY_LID = '274847976443954';



// ==========================================

// CLOUDFLARE TUNNEL AUTO-HEALER & NOTIFIER

// ==========================================

let cloudflareProcess = null;
let manualTunnelStop = false;
let tunnelHealTimer = null;

function stopCurrentTunnel() {
    manualTunnelStop = true;
    if (tunnelHealTimer) {
        clearTimeout(tunnelHealTimer);
        tunnelHealTimer = null;
    }
    if (cloudflareProcess) {
        try { cloudflareProcess.kill('SIGKILL'); } catch (e) {}
        cloudflareProcess = null;
    }
    isHealingTunnel = false;
}

let currentTunnelUrl = '';

let isHealingTunnel = false;

const LAST_TUNNEL_FILE = path.join(__dirname, 'last_tunnel_url.txt');

let lastNotifiedTunnelUrl = '';

let tunnelNotifyInFlightUrl = '';

try {

    if (fs.existsSync(LAST_TUNNEL_FILE)) {

        lastNotifiedTunnelUrl = fs.readFileSync(LAST_TUNNEL_FILE, 'utf8').trim();

    }

} catch (e) {}



function startTunnel(provider = activeTunnelProvider) {

    const targetProvider = ['cloudflare', 'pinggy', 'localhost.run'].includes(String(provider || '').toLowerCase())
        ? String(provider).toLowerCase()
        : 'cloudflare';

    if (isHealingTunnel && targetProvider === activeTunnelProvider && cloudflareProcess) return;

    stopCurrentTunnel();
    activeTunnelProvider = targetProvider;
    manualTunnelStop = false;
    isHealingTunnel = true;

    broadcast({ type: 'tunnel_status', provider: activeTunnelProvider, url: currentTunnelUrl, status: 'starting' });

    let binPath = '';
    let args = [];
    let urlRegex = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/;

    if (activeTunnelProvider === 'cloudflare') {
        binPath = process.platform === 'win32'
            ? (fs.existsSync(path.join(__dirname, 'cloudflared.exe')) ? path.join(__dirname, 'cloudflared.exe') : 'cloudflared')
            : (fs.existsSync('/opt/homebrew/bin/cloudflared') ? '/opt/homebrew/bin/cloudflared' : 'cloudflared');
        args = ['tunnel', '--url', `http://localhost:${PORT}`];
        urlRegex = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/;
        console.log('🌐 [Tunnel Manager]: Launching Cloudflare tunnel...');
    } else if (activeTunnelProvider === 'pinggy') {
        binPath = 'ssh';
        args = ['-p', '443', '-o', 'StrictHostKeyChecking=no', '-o', 'ServerAliveInterval=30', `-R0:127.0.0.1:${PORT}`, 'a.pinggy.io'];
        urlRegex = /https:\/\/[a-zA-Z0-9.-]+\.(?:a\.free\.)?pinggy\.(?:link|io|online)/i;
        console.log('🌐 [Tunnel Manager]: Launching Pinggy SSH tunnel...');
    } else {
        binPath = 'ssh';
        args = ['-o', 'StrictHostKeyChecking=no', '-o', 'ServerAliveInterval=30', '-R', `80:127.0.0.1:${PORT}`, 'nokey@localhost.run'];
        urlRegex = /https:\/\/[a-zA-Z0-9-]+\.lhr\.life/i;
        console.log('🌐 [Tunnel Manager]: Launching localhost.run SSH tunnel...');
    }

    const proc = spawn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    cloudflareProcess = proc;

    let capturedUrl = false;

    const parseOutput = (data) => {
        const str = data.toString();
        const match = str.match(urlRegex);

        if (match && !capturedUrl) {
            capturedUrl = true;
            const newUrl = match[0];
            const isChanged = (newUrl !== currentTunnelUrl);
            currentTunnelUrl = newUrl;
            isHealingTunnel = false;

            console.log(`✅ [Tunnel Manager (${activeTunnelProvider})]: Live at ${currentTunnelUrl}`);
            broadcast({ type: 'tunnel_status', provider: activeTunnelProvider, url: currentTunnelUrl, status: 'live' });

            if (isChanged && waSock && waStatus === 'Connected') {
                sendDailyOrNewTunnelToUser('update', currentTunnelUrl);
            }
        }

        if (activeTunnelProvider === 'cloudflare' && (str.includes('Tunnel not found') || str.includes('Unauthorized: Tunnel not found'))) {
            console.warn('⚠️ [Tunnel Manager]: Detected stale Cloudflare tunnel! Auto-healing in 4s...');
            tunnelHealTimer = setTimeout(() => startTunnel(activeTunnelProvider), 4000);
        }
    };

    proc.stderr.on('data', parseOutput);
    proc.stdout.on('data', parseOutput);

    proc.on('error', (err) => {
        console.error(`❌ [Tunnel Manager (${activeTunnelProvider}) Spawn Error]:`, err.message);
        isHealingTunnel = false;
    });

    proc.on('exit', (code) => {
        if (cloudflareProcess === proc) cloudflareProcess = null;
        isHealingTunnel = false;
        if (manualTunnelStop) return;
        console.warn(`⚠️ [Tunnel Manager (${activeTunnelProvider}) Exited]: Code ${code}. Auto-healing in 5s...`);
        tunnelHealTimer = setTimeout(() => startTunnel(activeTunnelProvider), 5000);
    });
}

function startCloudflareTunnel() {
    return startTunnel(activeTunnelProvider || 'cloudflare');
}



// ==========================================

// PROACTIVE EXECUTIVE BRIEFING & WEATHER ENGINE

// ==========================================

async function getJakartaWeather() {

    try {

        const url = 'https://api.open-meteo.com/v1/forecast?latitude=-6.2088&longitude=106.8456&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FJakarta&forecast_days=1';

        const res = await fetch(url, { headers: { 'User-Agent': 'Jambrong/1.0' } });

        if (!res.ok) return null;

        const data = await res.json();

        const codeMap = {

            0: 'Cerah ☀️',

            1: 'Cerah Berawan 🌤️',

            2: 'Sebagian Berawan ⛅',

            3: 'Berawan Tebal ☁️',

            45: 'Berkabut 🌫️',

            48: 'Berkabut Tebal 🌫️',

            51: 'Gerimis Ringan 🌦️',

            53: 'Gerimis Sedang 🌧️',

            55: 'Gerimis Lebat 🌧️',

            61: 'Hujan Ringan 🌧️',

            63: 'Hujan Sedang 🌧️',

            65: 'Hujan Lebat ⛈️',

            80: 'Hujan Lokal Singkat 🌦️',

            81: 'Hujan Lebat ⛈️',

            82: 'Hujan Badai ⛈️',

            95: 'Badai Petir ⚡',

            96: 'Badai Petir & Es ⚡🧊',

            99: 'Badai Petir Hebat ⚡'

        };

        const currentTemp = data.current?.temperature_2m;

        const currentCode = data.current?.weather_code;

        const condition = codeMap[currentCode] || 'Berawan ⛅';

        const maxTemp = data.daily?.temperature_2m_max?.[0];

        const minTemp = data.daily?.temperature_2m_min?.[0];

        const rainProb = data.daily?.precipitation_probability_max?.[0];

        const humidity = data.current?.relative_humidity_2m;

        return {

            temp: currentTemp,

            condition,

            maxTemp,

            minTemp,

            rainProb,

            humidity

        };

    } catch (e) {

        console.warn('[Open-Meteo Weather Error]:', e.message);

        return null;

    }

}



async function sendVoiceNoteToWhatsApp(target, textOrAudioPath) {

    if (!waSock || waStatus !== 'Connected') {

        console.warn('[WA Voice Note]: Baileys WhatsApp not connected');

        return false;

    }

    const resolved = (typeof target === 'string' && target.includes('@')) 

        ? { jid: target, displayName: target } 

        : resolveWaTarget(target);

    if (!resolved || !resolved.jid) {

        console.warn(`[WA Voice Note]: Target "${target}" could not be resolved`);

        return false;

    }

    const jid = resolved.jid;



    try {

        let oggPath = null;

        const tempDir = os.tmpdir();



        if (typeof textOrAudioPath === 'string' && (textOrAudioPath.endsWith('.ogg') || textOrAudioPath.endsWith('.mp3') || textOrAudioPath.endsWith('.wav')) && fs.existsSync(textOrAudioPath)) {

            oggPath = path.join(tempDir, `wa_ptt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`);

            await new Promise((resolve, reject) => {

                execFile('ffmpeg', ['-y', '-i', textOrAudioPath, '-c:a', 'libopus', '-b:a', '32k', '-vn', '-page_duration', '20000', oggPath], (err) => {

                    if (err) reject(err); else resolve();

                });

            });

        } else {

            let clean = String(textOrAudioPath || '')
                .replace(/\[.*?\]/g, '')
                .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ')
                .replace(/[*_#`"$\\]/g, ' ')
                .replace(/\r?\n+/g, ' ')
                .trim();

            if (!clean) return false;

            if (clean.length > 350) clean = clean.slice(0, 340) + '...';



            const rawMp3 = path.join(tempDir, `tts_raw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`);

            oggPath = path.join(tempDir, `wa_ptt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`);



            const scriptPath = path.join(__dirname, 'tts_male.py');

            const pythonBin = process.platform === 'win32' ? 'python' : 'python3';

            const runTtsOnce = () => new Promise((resolve, reject) => {
                execFile(pythonBin, [scriptPath, clean, rawMp3], { timeout: 35000 }, (err, _stdout, stderr) => {
                    if (err || !fs.existsSync(rawMp3)) {
                        const detail = (stderr || '').trim();
                        reject(new Error(detail ? `${err?.message || 'TTS failed'}: ${detail}` : (err?.message || 'TTS MP3 generation failed')));
                    } else {
                        resolve();
                    }
                });
            });

            try {
                await runTtsOnce();
            } catch (firstErr) {
                console.warn('[TTS Retry 1x]:', firstErr.message);
                await runTtsOnce();
            }



            await new Promise((resolve, reject) => {

                execFile('ffmpeg', ['-y', '-i', rawMp3, '-c:a', 'libopus', '-b:a', '32k', '-vn', '-page_duration', '20000', oggPath], (err) => {

                    try { fs.unlinkSync(rawMp3); } catch (e) {}

                    if (err || !fs.existsSync(oggPath)) reject(err || new Error('FFmpeg Opus conversion failed'));

                    else resolve();

                });

            });

        }



        if (oggPath && fs.existsSync(oggPath)) {

            const audioBuffer = fs.readFileSync(oggPath);

            await waSock.sendMessage(jid, {

                audio: audioBuffer,

                mimetype: 'audio/ogg; codecs=opus',

                ptt: true

            });

            console.log(`🎙️ [WhatsApp PTT Voice Note Sent to ${jid}]: ${audioBuffer.length} bytes`);

            try { fs.unlinkSync(oggPath); } catch (e) {}



            try {

                const targetName = resolved.displayName || resolveContactName(jid, jid, '');

                memoryDb.logWaMessage({

                    jid,

                    senderName: targetName,

                    isGroup: jid.endsWith('@g.us'),

                    fromMe: true,

                    text: `[Voice Note Terkirim]: "${textOrAudioPath}"`

                });

            } catch (e) {}

            return true;

        }

        return false;

    } catch (err) {

        console.error('[sendVoiceNoteToWhatsApp Error]:', err.message);

        return false;

    }

}



async function generateMorningBriefing() {

    const weather = await getJakartaWeather();

    const batt = await getBatteryStatus();

    const freeRam = (os.freemem() / (1024 ** 3)).toFixed(1);

    const totalRam = (os.totalmem() / (1024 ** 3)).toFixed(0);

    const uptimeHours = Math.floor(os.uptime() / 3600);



    const now = new Date();

    const dayNames = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

    const monthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

    const dayStr = dayNames[now.getDay()];

    const dateStr = `${now.getDate()} ${monthNames[now.getMonth()]} ${now.getFullYear()}`;

    const timeStr = now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });



    let recentWaHighlights = [];

    try {

        const recentRows = memoryDb.getRecentWaMessages(8);

        if (Array.isArray(recentRows)) {

            recentWaHighlights = recentRows.filter(r => !r.fromMe).slice(0, 4).map(r => {

                const preview = r.imageSummary ? `(${r.imageSummary})` : (r.text && r.text.length > 55 ? r.text.slice(0, 52) + '...' : (r.text || '-'));

                return `• *${r.senderName}*: ${preview}`;

            });

        }

    } catch (e) {}



    let weatherText = '• Cuaca Jakarta: Data satelit belum tersedia';

    let voiceWeather = 'Cuaca Jakarta saat ini cerah berawan.';

    if (weather) {

        weatherText = `• Suhu Saat Ini: *${weather.temp}°C* (${weather.condition})\n• Rentang Suhu: ${weather.minTemp}°C - ${weather.maxTemp}°C | Lembap: ${weather.humidity}%\n• Potensi Hujan: *${weather.rainProb}%* ${weather.rainProb > 60 ? '⚠️ (Siapkan payung/mantel User ☔)' : '☀️ (Aman beraktivitas luar)'}`;

        voiceWeather = `Cuaca Jakarta saat ini ${weather.temp} derajat celcius, kondisi ${weather.condition}. Potensi hujan ${weather.rainProb} persen.`;

    }



    const battText = batt ? `${batt.percent}% (${batt.isCharging ? '🔌 Mengisi Daya' : '🔋 Memakai Baterai'})` : 'AC Power Terhubung';

    const voiceBatt = batt ? `Baterai laptop ${batt.percent} persen.` : 'Laptop terhubung daya.';



    const waSection = recentWaHighlights.length > 0

        ? `\n📲 *HIGHLIGHT WHATSAPP TERAKHIR:*\n${recentWaHighlights.join('\n')}\n`

        : '\n📲 *WHATSAPP:* Tidak ada pesan mendesak semalam. Kotak masuk bersih.\n';



    const fullBriefing = `🌅 *[BRIEFING PAGI EKSEKUTIF - JAMBRONG]*\nHari ${dayStr}, ${dateStr} | Pukul ${timeStr} WIB\n\n🌤️ *CUACA JAKARTA:*\n${weatherText}\n\n💻 *STATUS LAPTOP & WORKSTATION:*\n• Baterai: *${battText}*\n• RAM: *${freeRam} GB Free* dari total ${totalRam} GB\n• Server Uptime: *${uptimeHours} Jam* | Cloudflare Tunnel: *Aktif 🟢*${waSection}\n💡 *CATATAN CO-PILOT:*\n"Semua sistem PWA, remote TV, dan integrasi siap tempur hari ini User. Semangat menjalani hari!"`;



    const voiceScript = `Selamat pagi User! Jambrong lapor: ${voiceWeather} ${voiceBatt} Laptop User siap tempur dan semua sistem standby. Semangat kerjanya Boss!`;



    return {

        text: fullBriefing,

        voiceScript,

        weather,

        batt: { percent: batt?.percent, isCharging: batt?.isCharging }

    };

}



async function analyzeWaAudioInBackground(waRowId, senderName, mediaPath) {

    try {

        if (!mediaPath || !fs.existsSync(mediaPath)) return;

        const wavPath = mediaPath.replace(/\.[^.]+$/, '.wav');

        if (!fs.existsSync(wavPath)) {

            await new Promise((resolve) => {

                execFile('ffmpeg', ['-y', '-i', mediaPath, '-ar', '16000', '-ac', '1', wavPath], () => resolve());

            });

        }

        const targetAudioPath = fs.existsSync(wavPath) ? wavPath : mediaPath;



        const prompt = `Dengarkan rekaman audio / Voice Note WhatsApp ini pakai read_file di path "${targetAudioPath}".\nPengirim: ${senderName}\n\nTolong transkrip dan rangkum isi pesan suara ini dalam 1-2 kalimat Bahasa Indonesia yang jelas dan padat. Jika ada intisari pesan/permintaan, sebutkan langsung. Output HANYA hasil transkrip/rangkuman tanpa basa-basi.`;



        const summary = await queryAntigravityEngine(prompt, { model: 'flash_lite', timeoutMs: 40000 });

        if (summary && summary.trim()) {

            memoryDb.updateWaImageSummary(waRowId, `[Voice Note]: ${summary.trim()}`);

            console.log(`🎙️ [WA Audio Transcribed for ${senderName}]: ${summary.trim()}`);



            broadcast({

                type: 'wa_audio_transcript',

                waRowId,

                sender: senderName,

                transcript: summary.trim(),

                mediaUrl: `/wa_media/${path.basename(mediaPath)}`

            });

        }

    } catch (e) {

        console.warn('[WA Audio Background Error]:', e.message);

    }

}



async function sendDailyOrNewTunnelToUser(reason = 'update', overrideUrl = null) {

    const url = overrideUrl || currentTunnelUrl;

    if (!waSock || waStatus !== 'Connected' || !url) return;



    // Prevent duplicate WA notifications on Baileys socket reconnects ('boot') or repeat triggers when tunnel URL did not change

    if (reason === 'boot' || reason === 'update') {

        if (url === lastNotifiedTunnelUrl || url === tunnelNotifyInFlightUrl) {

            console.log(`ℹ️ [WhatsApp Link Notify Skipped (${reason})]: Same active tunnel URL already notified (${url}).`);

            return;

        }

    }



    tunnelNotifyInFlightUrl = url;

    const targetJid = `${MY_PHONE_NUMBER}@s.whatsapp.net`;

    const now = new Date();

    const timeStr = now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

    

    let header = '⚡ *[JAMBRONG LINK UPDATE]*';

    let subtitle = 'Tunnel PWA baru saja pulih otomatis & aktif.';

    let briefingSection = '';

    let briefingVoiceScript = null;



    if (reason === 'daily') {

        try {

            const briefing = await generateMorningBriefing();

            briefingSection = `\n\n${briefing.text}\n\n━━━━━━━━━━━━━━━━━━━━\n`;

            briefingVoiceScript = briefing.voiceScript;

        } catch (e) {

            console.warn('[Briefing Gen Error in Daily]:', e.message);

        }

        header = '🌅 *[SELAMAT PAGI CAPT - LINK PWA & BRIEFING HARIAN]*';

        subtitle = 'Link PWA harian & laporan eksekutif siap dipakai hari ini:';

    } else if (reason === 'boot') {

        header = '🚀 *[JAMBRONG ONLINE - LINK PWA]*';

        subtitle = 'Server Jambrong & Cloudflare Tunnel aktif:';

    } else if (reason === 'on_demand') {

        header = '🦾 *[LINK PWA JARVIS JAMBRONG]*';

        subtitle = 'Ini link PWA aktif yang diminta, User:';

    }



    const message = `${header}\n${subtitle}\nJam: ${timeStr} WIB${briefingSection}\n👨‍✈️ *1. LINK PWA CAPT (Jarvis AI Co-Pilot):*\n${url}\n🔒 *PIN:* 280397\n_(Chat AI, pantau WA, baterai/RAM laptop, media player, kamera)_\n\n👸 *2. LINK KHUSUS ISTRI (Smart TV Remote):*\n${url}/tv\n✨ *Bebas PIN* (Tinggal forward ke WA istri)\n_(Remote TV lengkap, auto-play YouTube, drakor, lagu santuy, timer)_\n\n💡 _Tips: Ketik *!link* kapanpun di chat ini untuk dapetin link terbaru, atau katakan *briefing pagi* di PWA._`;



    try {

        try {

            await waSock.sendMessage(targetJid, { text: message });

            lastNotifiedTunnelUrl = url;

            try { fs.writeFileSync(LAST_TUNNEL_FILE, url, 'utf8'); } catch (e) {}

            console.log(`📲 [WhatsApp Sent Link to User (${reason})]: ${url}`);



            if (reason === 'daily' && briefingVoiceScript) {

                setTimeout(async () => {

                    try {

                        const vnOk = await sendVoiceNoteToWhatsApp(targetJid, briefingVoiceScript);

                        if (vnOk) console.log('🎙️ [WhatsApp Sent Daily Briefing Voice Note to User]');
                        else console.warn('[WA Daily Voice Note]: Gagal terkirim (lihat error di atas)');

                    } catch (vnErr) {

                        console.warn('[WA Daily Voice Note Error]:', vnErr.message);

                    }

                }, 1500);

            }

        } catch(err) {

            console.warn('[WA Self-Notify Error]:', err.message);

        }



        // Automatically send dedicated TV remote link to My Wife ❤️

        const wifeJid = `${WIFE_PHONE_NUMBER}@s.whatsapp.net`;

        const wifeMessage = `Halo sayang! Ini link Remote Smart TV khusus buat kamu yaa 🌸✨\n\n📺 *Smart TV Remote & Asisten AI:*\n${url}/tv\n\n_(Tinggal buka di Safari iPhone atau Chrome terus pilih "Add to Home Screen" ya biar jadi remote di layar HP kamu. Di dalamnya ada remote TV lengkap, YouTube tanpa iklan, drakor, lagu santuy, dan asisten suara AI-nya ❤️)_`;



        try {

            await waSock.sendMessage(wifeJid, { text: wifeMessage });

            console.log(`📲 [WhatsApp Sent Link to My Wife ❤️ (${reason})]: ${url}/tv`);

        } catch(err) {

            console.warn('[WA Wife-Notify Error]:', err.message);

        }



        // Immediately restore unavailable status so WhatsApp sends push notifications to User's iPhone

        try {

            await waSock.sendPresenceUpdate('unavailable');

        } catch(e) {}

    } finally {

        if (tunnelNotifyInFlightUrl === url) {

            tunnelNotifyInFlightUrl = '';

        }

    }

}



// ==========================================
// DUAL-CRON PROACTIVE ENGINE (07:00 & 19:00 WIB + Auto Catch-Up)
// ==========================================
function getWibParts() {
    const nowWib = new Date(Date.now() + 7 * 3600 * 1000);
    return {
        dateStr: nowWib.toISOString().slice(0, 10),
        hour: nowWib.getUTCHours(),
        minute: nowWib.getUTCMinutes(),
        dayOfWeek: nowWib.getUTCDay() // 0=Sun..6=Sat
    };
}

async function checkActivePriceWatches() {
    const watches = memoryDb.getActivePriceWatches().filter(w => w.status === 'active');
    const hits = [];
    for (const w of watches.slice(0, 5)) {
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 8000);
            const resp = await fetch(w.url, {
                signal: ctrl.signal,
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
            });
            clearTimeout(timer);
            const html = await resp.text();
            // Extract Rp / IDR price patterns without AI tokens
            const matches = [...html.matchAll(/(?:Rp\.?\s*|IDR\s*)([0-9]{1,3}(?:[.,][0-9]{3})+)/gi)];
            const prices = matches
                .map(m => parseInt(m[1].replace(/[.,]/g, ''), 10))
                .filter(n => n >= 10000 && n <= 500000000);
            if (prices.length > 0) {
                const minPrice = Math.min(...prices);
                const isHit = w.targetPrice > 0 && minPrice <= w.targetPrice;
                memoryDb.updatePriceWatchCheck(w.id, minPrice, isHit ? 'hit' : 'active');
                if (isHit) {
                    hits.push({ ...w, currentPrice: minPrice });
                }
            } else {
                memoryDb.updatePriceWatchCheck(w.id, w.lastPrice, 'active');
            }
        } catch (e) {
            // Silent skip if unreachable
        }
    }
    return hits;
}

let isProactiveRunning = false;
async function runProactiveReport(mode = 'morning', { sendWa = true, reason = 'cron' } = {}) {
    if (isProactiveRunning) return { ok: false, reason: 'already_running' };
    isProactiveRunning = true;
    try {
        const wib = getWibParts();
        const dreamStats = memoryDb.runMiniDreamCycle();
        const digest = memoryDb.buildZeroTokenDigest(mode);
        const weather = await getJakartaWeather();
        const priceHits = mode === 'morning' ? await checkActivePriceWatches() : [];

        // Create Proactive Action Cards (1-tap Approve in PWA)
        let cardsCreated = 0;
        for (const dm of digest.unansweredDms.slice(0, 2)) {
            const id = memoryDb.addProactiveCard({
                cardType: 'family_reply',
                title: `Balas chat dari ${dm.sender}?`,
                summary: `"${dm.text}" (${dm.time})`,
                actionLabel: 'Draft Balasan',
                actionPrompt: `Bikin draf balasan WA yang pas buat ${dm.sender} terkait pesannya: "${dm.text}"`
            });
            if (id) cardsCreated++;
        }

        if (digest.workHighlights.length > 0) {
            const topWork = digest.workHighlights[0];
            const id = memoryDb.addProactiveCard({
                cardType: 'work_radar',
                title: `Radar Kerja: ${topWork.sender}`,
                summary: `${digest.workHighlights.length} update penting. Terbaru: "${topWork.text}"`,
                actionLabel: 'Bedah Masalah',
                actionPrompt: `Rangkum semua bahasan penting di grup kerja hari ini (${digest.workHighlights.map(w => w.sender + ': ' + w.text).join(' | ')}) dan kasih saran tindak lanjut buat gw.`
            });
            if (id) cardsCreated++;
        }

        for (const h of digest.upcomingHolidays.filter(x => x.diffDays <= 14).slice(0, 1)) {
            const id = memoryDb.addProactiveCard({
                cardType: 'holiday_radar',
                title: `Libur H-${h.diffDays}: ${h.name}`,
                summary: `Tanggal ${h.date}. Mau gue carikan ide staycation/liburan keluarga + estimasi budget?`,
                actionLabel: 'Cari Ide Liburan',
                actionPrompt: `Tanggal ${h.date} ada ${h.name} (H-${h.diffDays}). Kasih 3 rekomendasi ide liburan atau staycation keluarga yang cocok sama cuaca & budget hemat.`
            });
            if (id) cardsCreated++;
        }

        for (const hit of priceHits) {
            const id = memoryDb.addProactiveCard({
                cardType: 'price_hit',
                title: `Harga Turun: ${hit.label}`,
                summary: `Sekarang Rp ${hit.currentPrice.toLocaleString('id-ID')} (Target <= Rp ${hit.targetPrice.toLocaleString('id-ID')})`,
                actionLabel: 'Buka Info',
                actionPrompt: `Cek detail promo/link ${hit.label} di ${hit.url} yang barusan turun ke Rp ${hit.currentPrice.toLocaleString('id-ID')}.`
            });
            if (id) cardsCreated++;
        }

        // Format zero-token executive report
        const lines = [];
        if (mode === 'morning') {
            lines.push(`🌅 *MORNING BRIEFING (${wib.dateStr} | 07:00 WIB)*`);
            if (weather) {
                const rainWarn = weather.rainProb >= 60 ? ' ⚠️ Bawa payung/jas hujan!' : ' ☀️ Aman buat berangkat';
                lines.push(`• *Cuaca Jakarta*: ${weather.temp}°C (${weather.condition}), Hujan ${weather.rainProb}%${rainWarn}`);
            }
            if (digest.upcomingHolidays.length > 0) {
                const h = digest.upcomingHolidays[0];
                lines.push(`• *Radar Liburan*: H-${h.diffDays} menuju *${h.name}* (${h.date})`);
            }
            if (digest.unansweredDms.length > 0) {
                lines.push(`• *Pesan Belum Kebales*: ${digest.unansweredDms.map(d => `${d.sender}`).join(', ')}`);
            }
            if (digest.workHighlights.length > 0) {
                lines.push(`• *Radar Kantor Semalam*: ${digest.workHighlights.length} update penting di grup kerja.`);
            } else {
                lines.push(`• *Radar Kantor*: Aman, tidak ada isu mendesak semalam.`);
            }
            if (priceHits.length > 0) {
                lines.push(`• *Price Sniper 🎯*: ${priceHits.map(p => `${p.label} turun ke Rp ${p.currentPrice.toLocaleString('id-ID')}`).join(', ')}`);
            }
        } else {
            lines.push(`🌙 *EVENING REPORT & OPEN LOOP (${wib.dateStr} | 19:00 WIB)*`);
            lines.push(`• *Radar Grup Kerja*: ${digest.workHighlights.length} topik urgent/teknis terdeteksi dari ${digest.totalWaScanned} pesan hari ini.`);
            if (digest.workHighlights.length > 0) {
                lines.push(`  ↳ Terbaru: _${digest.workHighlights[0].sender}_: "${digest.workHighlights[0].text.slice(0, 95)}..."`);
            }
            if (digest.unansweredDms.length > 0 || digest.familyOpenLoops.length > 0) {
                const names = [...new Set([...digest.unansweredDms.map(d => d.sender), ...digest.familyOpenLoops.map(f => f.sender)])];
                lines.push(`• *Open Loop / Keluarga*: Ada pesan perlu perhatian dari *${names.join(', ')}*.`);
            } else {
                lines.push(`• *Open Loop*: Semua chat penting hari ini aman terkendali.`);
            }
            if ((wib.dayOfWeek === 4 || wib.dayOfWeek === 5) && digest.sportHighlights.length > 0) {
                lines.push(`• *Mabar Weekend*: ${digest.sportHighlights.length} obrolan olahraga (${digest.sportHighlights[0].sender}).`);
            }
            lines.push(`• *Dream Cycle SQLite*: ${dreamStats.extracted} dokumen/tiket masuk Vault, ${dreamStats.removedDupes} duplikat memori dibersihkan.`);
        }

        if (cardsCreated > 0) {
            lines.push(`\n⚡ *${cardsCreated} Action Card* siap 1-tap di beranda PWA.`);
        }

        const reportText = lines.join('\n');
        memoryDb.addChatMessage({ channel: 'pwa', sender: 'Jambrong', role: 'assistant', message: reportText });
        broadcast({ type: 'jarvis_response', reply: reportText, proactiveMode: mode });
        broadcast({ type: 'proactive_cards_updated' });

        if (sendWa && waSock && waStatus === 'Connected' && typeof MY_PHONE_NUMBER !== 'undefined' && MY_PHONE_NUMBER) {
            await waSock.sendMessage(`${MY_PHONE_NUMBER}@s.whatsapp.net`, { text: reportText });
        }

        const settingKey = mode === 'morning' ? 'last_morning_report_date' : 'last_evening_report_date';
        memoryDb.setSetting(settingKey, wib.dateStr);
        console.log(`[ProactiveCron] ${mode} report completed (${reason}) - 0 AI tokens used.`);
        return { ok: true, mode, cardsCreated, dreamStats, reportText };
    } catch (e) {
        console.error(`[ProactiveCron] Error (${mode}):`, e.message);
        return { ok: false, error: e.message };
    } finally {
        isProactiveRunning = false;
    }
}

setInterval(() => {
    const wib = getWibParts();
    const lastMorning = memoryDb.getSetting('last_morning_report_date', '');
    const lastEvening = memoryDb.getSetting('last_evening_report_date', '');

    // 07:00 WIB Morning Briefing + Daily Tunnel Link (with auto catch-up 07:00..11:00 if laptop booted late)
    const isMorningWindow = (wib.hour === 7 && wib.minute >= 0) || (wib.hour >= 8 && wib.hour <= 11);
    if (isMorningWindow && lastMorning !== wib.dateStr) {
        memoryDb.setSetting('last_morning_report_date', wib.dateStr);
        sendDailyOrNewTunnelToUser('daily');
        runProactiveReport('morning', { sendWa: true, reason: wib.hour === 7 ? 'cron_07' : 'catchup_morning' });
    }

    // 19:00 WIB Evening Report & Open Loop Sweeper (with auto catch-up 19:00..20:45 before 21:00 shutdown)
    const isEveningWindow = (wib.hour === 19 && wib.minute >= 0) || (wib.hour === 20 && wib.minute <= 45);
    if (isEveningWindow && lastEvening !== wib.dateStr) {
        memoryDb.setSetting('last_evening_report_date', wib.dateStr);
        runProactiveReport('evening', { sendWa: true, reason: wib.hour === 19 ? 'cron_19' : 'catchup_evening' });
    }
}, 30000);



// ==========================================

// ANTI-BRUTE FORCE & DEFENSE ENGINE

// ==========================================

const MAX_FAILED_ATTEMPTS = 5;

const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 Menit lockout

const ipAttemptMap = new Map(); // IP -> { failedCount, lockedUntil }



function getClientIp(req) {

    return req.headers['cf-connecting-ip'] || 

           req.headers['x-forwarded-for']?.split(',')[0].trim() || 

           req.socket.remoteAddress || 'unknown';

}



function checkRateLimit(req, res, next) {

    const ip = getClientIp(req);

    const now = Date.now();

    const record = ipAttemptMap.get(ip);



    if (record && record.lockedUntil > now) {

        const remainingMin = Math.ceil((record.lockedUntil - now) / 60000);

        console.warn(`🛑 [Defense Block]: IP ${ip} mencoba akses tapi sedang di-jail (${remainingMin} menit tersisa).`);

        return res.status(429).json({ 

            ok: false, 

            error: `IP Anda diblokir sementara karena 5x salah PIN. Coba lagi dalam ${remainingMin} menit.` 

        });

    }

    next();

}



function recordFailedAttempt(ip) {

    const now = Date.now();

    let record = ipAttemptMap.get(ip) || { failedCount: 0, lockedUntil: 0 };

    record.failedCount += 1;



    if (record.failedCount >= MAX_FAILED_ATTEMPTS) {

        record.lockedUntil = now + LOCKOUT_DURATION_MS;

        console.error(`🚨 [SECURITY JAIL]: IP ${ip} telah gagal 5x! DIBLOKIR SELAMA 15 MENIT!`);

    } else {

        console.warn(`⚠️ [Security Warning]: IP ${ip} salah PIN ke-${record.failedCount}/${MAX_FAILED_ATTEMPTS}.`);

    }

    ipAttemptMap.set(ip, record);

}



function clearFailedAttempts(ip) {

    ipAttemptMap.delete(ip);

}



// Global Security Headers (Anti-Clickjacking & Anti-Sniffing)

app.use((req, res, next) => {

    res.setHeader('X-Content-Type-Options', 'nosniff');

    res.setHeader('X-Frame-Options', 'DENY');

    res.setHeader('X-XSS-Protection', '1; mode=block');

    res.setHeader('Referrer-Policy', 'no-referrer');

    next();

});



app.use(express.static(path.join(__dirname, 'public'), {

    setHeaders: (res, filePath) => {

        if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.json')) {

            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');

            res.setHeader('Pragma', 'no-cache');

            res.setHeader('Expires', '0');

        }

    }

}));

const PWA_MEDIA_DIR = path.join(__dirname, 'pwa_media');

if (!fs.existsSync(PWA_MEDIA_DIR)) fs.mkdirSync(PWA_MEDIA_DIR, { recursive: true });

app.use('/media', express.static(path.join(os.tmpdir(), 'jarvis_media')));

app.use('/pwa_media', express.static(PWA_MEDIA_DIR));

app.use('/wa_media', express.static(path.join(__dirname, 'wa_media')));

app.use(express.json({ limit: '15mb' }));



// Auth Verification Endpoint with Anti-Brute Force Jail

app.post("/api/auth/verify", checkRateLimit, async (req, res) => {

    const ip = getClientIp(req);

    const { pin } = req.body || {};



    const inputPin = String(pin || '').trim();

    // Timing-Safe comparison to prevent side-channel timing attacks

    const pinBuffer = Buffer.from(inputPin.padEnd(32, ' '));

    const targetBuffer = Buffer.from(JAMBRONG_PIN.padEnd(32, ' '));

    const isMatch = (inputPin.length === JAMBRONG_PIN.length) && crypto.timingSafeEqual(pinBuffer, targetBuffer);



    if (isMatch) {

        clearFailedAttempts(ip);

        console.log(`🔓 [Gatekeeper Auth]: PIN verified successfully for User from IP: ${ip}`);

        return res.json({ ok: true, token: AUTH_TOKEN });

    }



    // Artificial 500ms delay to thwart automated fast fuzzing

    await new Promise(r => setTimeout(r, 500));



    recordFailedAttempt(ip);

    const record = ipAttemptMap.get(ip);

    const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - record.failedCount);



    if (record.lockedUntil > Date.now()) {

        return res.status(429).json({ 

            ok: false, 

            error: "Terlalu banyak percobaan salah! IP Anda dikunci selama 15 menit." 

        });

    }



    return res.status(401).json({ 

        ok: false, 

        error: `PIN salah! Sisa percobaan: ${attemptsLeft} kali sebelum IP diblokir.` 

    });

});



// Gatekeeper Security Middleware for all API endpoints

app.use((req, res, next) => {

    // Whitelist public TV Remote UI and its API for User's Wife

    if (!req.path.startsWith('/api') || req.path === '/api/auth/verify' || req.path.startsWith('/api/tv/') || req.path.startsWith('/api/memory/') || req.path.startsWith('/api/game/')) {

        return next();

    }

    const token = req.headers['x-jambrong-token'] || req.query.token;

    if (token && token === AUTH_TOKEN) {

        return next();

    }

    return res.status(401).json({ error: "Unauthorized. PIN Gatekeeper active." });

});



// Task Queue API (protected by Gatekeeper token)
app.get('/api/tasks', (req, res) => {
    try {
        const status = req.query.status ? String(req.query.status) : null;
        res.json({ ok: true, tasks: taskRunner.listTasks(status) });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/tasks/:id', (req, res) => {
    try {
        const t = taskRunner.getTask(Number(req.params.id));
        if (!t) return res.status(404).json({ ok: false, error: 'Task tidak ditemukan' });
        res.json({ ok: true, task: t });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/tasks/:id/requeue', (req, res) => {
    try {
        const r = taskRunner.requeueTask(Number(req.params.id));
        if (!r.ok) return res.status(r.message.startsWith('task tidak ditemukan') ? 404 : 409).json({ ok: false, error: r.message });
        res.json({ ok: true, id: r.id, previous_status: r.prev, status: 'pending' });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/tasks', (req, res) => {
    try {
        const title = String(req.body?.title || '').trim();
        const goal = String(req.body?.goal || title).trim();
        const priority = Number(req.body?.priority || 5);
        if (!title) return res.status(400).json({ ok: false, error: 'title wajib diisi' });
        const id = taskRunner.addTask(title.slice(0, 160), goal, Number.isFinite(priority) ? priority : 5);
        res.json({ ok: true, id });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});


// Remote Desktop: status agent + restart paksa
app.get('/api/remote/status', (req, res) => {
    res.json({ ok: true, ...remoteDesktop.stats() });
});

app.post('/api/remote/restart', (req, res) => {
    remoteDesktop.restartAgent();
    res.json({ ok: true, message: 'Agent remote di-restart' });
});

app.get('/remote', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'remote.html'));
});



// Dedicated TV Remote API for Wife's PWA (/tv)

app.get("/tv", (req, res) => {

    res.sendFile(path.join(__dirname, 'public', 'tv.html'));

});

app.get("/game", (req, res) => {

    res.sendFile(path.join(__dirname, 'public', 'game.html'));

});

app.get("/play", (req, res) => {

    res.sendFile(path.join(__dirname, 'public', 'play.html'));

});

app.get("/api/game/info", (req, res) => {

    res.json({ ok: true, publicUrl: currentTunnelUrl || '' });

});

app.get("/api/system/config", (req, res) => {
    res.json({
        ok: true,
        engine: activeAiEngine,
        deepseekModel: process.env.DEEPSEEK_MODEL || 'zr/deepseek-v4.1-flash',
        activeModel: modelCatalog.getActiveModelInfo(),
        visionModel: process.env.GEMINI_VISION_MODEL || 'gemini-2.5-flash',
        opencodeUrl: aiEngine.getOpenCodeBridgeInfo().url,
        hasDeepSeekKey: Boolean(process.env.DEEPSEEK_API_KEY),
        hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
        tunnelProvider: activeTunnelProvider,
        tunnelUrl: currentTunnelUrl || '',
        isHealingTunnel
    });
});

// Katalog model terverifikasi (rank: atas = paling bagus) + model yang lagi aktif.
app.get("/api/model", (req, res) => {
    res.json({
        ok: true,
        active: modelCatalog.getActiveModelInfo(),
        fallback: modelCatalog.FALLBACK_MODEL,
        models: modelCatalog.listModels()
    });
});

// Ganti model aktif global. Ngaruh ke semua jalur engine (deepseek + opencode v2).
app.post("/api/model", async (req, res) => {
    const id = String(req.body?.model || req.body?.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'Field "model" wajib diisi.' });
    const out = modelCatalog.setActiveModel(id);
    if (!out.ok) return res.status(400).json(out);
    console.log(`🧠 [Model Switched]: ${out.model}`);
    broadcast({ type: 'model_status', model: modelCatalog.getActiveModelInfo() });
    // Langsung sinkron ke sesi OpenCode v2 yang aktif (kalau bridge hidup).
    try {
        const svc = aiEngine.loadOpenCodeV2Service ? aiEngine.loadOpenCodeV2Service() : null;
        if (svc && aiEngine.syncOpenCodeV2Model) {
            await aiEngine.syncOpenCodeV2Model(svc, aiEngine.getOpenCodeSessionId(), out.model);
        }
    } catch (e) {}
    res.json({ ok: true, active: modelCatalog.getActiveModelInfo() });
});

app.post("/api/system/engine", (req, res) => {
    const requested = String(req.body?.engine || '').toLowerCase();
    if (!['opencode', 'deepseek', 'antigravity'].includes(requested)) {
        return res.status(400).json({ error: 'Engine harus opencode, deepseek, atau antigravity' });
    }
    activeAiEngine = requested;
    if (activeAiEngine === 'opencode') ensureOpenCodeServer();
    console.log(`🧠 [AI Engine Switched]: ${activeAiEngine}`);
    broadcast({ type: 'engine_status', engine: activeAiEngine });
    res.json({ ok: true, engine: activeAiEngine });
});

app.post("/api/system/tunnel", (req, res) => {
    const provider = String(req.body?.provider || activeTunnelProvider).toLowerCase();
    if (!['cloudflare', 'pinggy', 'localhost.run'].includes(provider)) {
        return res.status(400).json({ error: 'Provider harus cloudflare, pinggy, atau localhost.run' });
    }
    startTunnel(provider);
    res.json({ ok: true, provider: activeTunnelProvider, status: 'starting' });
});

app.post("/api/system/tunnel/send-wa", async (req, res) => {
    try {
        await sendDailyOrNewTunnelToUser('on_demand');
        res.json({ ok: true, url: currentTunnelUrl });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get("/api/email/inbox", async (req, res) => {
    const limit = parseInt(req.query.limit || '10', 10);
    const unreadOnly = req.query.unread === 'true';
    const query = req.query.q || '';
    const result = await emailService.readEmails({ limit, unreadOnly, query });
    res.status(result.ok ? 200 : 500).json(result);
});

app.post("/api/email/send", async (req, res) => {
    const { to, subject, text, html } = req.body || {};
    const result = await emailService.sendEmail({ to, subject, text, html });
    res.status(result.ok ? 200 : 400).json(result);
});



app.post("/api/tv/dpad", async (req, res) => {

    const { dir } = req.body || {};

    await tvController.dpad(dir || 'ok');

    res.json({ ok: true, dir });

});



app.post("/api/tv/action", async (req, res) => {

    const { action, val } = req.body || {};

    switch (action) {

        case 'power':

            await tvController.togglePower();

            break;

        case 'home':

            await tvController.home();

            break;

        case 'back':

            await tvController.back();

            break;

        case 'playpause':

            await tvController.playPause();

            break;

        case 'volumeup':

            await tvController.volumeUp(2);

            break;

        case 'volumedown':

            await tvController.volumeDown(2);

            break;

        case 'mute':

            await tvController.toggleMute();

            break;

        case 'timer':

            tvController.setSleepTimer(Number(val) || 30);

            break;

        default:

            break;

    }

    res.json({ ok: true, action });

});



app.post("/api/tv/launch", async (req, res) => {

    const { app } = req.body || {};

    await tvController.launchApp(app || 'youtube');

    res.json({ ok: true, app });

});



function cleanYouTubeSearchQuery(raw) {

    if (!raw) return 'lagu santuy';

    let q = raw;

    // Normalize speech mishearings (Google Indonesian speech converts Javanese 'negoro' to 'negara')

    q = q.replace(/\b(negara|negeri|negori)\s+angin\b/gi, 'negoro angin');

    q = q.replace(/\bnegara\b/gi, 'negoro');

    q = q.replace(/\b(ganti|nyalain|nyalakan)\s+tv\b/gi, ' ');

    // Strip command prefixes & filler words

    q = q.replace(/\b(setel|putar|play|cari|carikan|tolong|dong|coba|buka|bukain|ganti)\b/gi, ' ');

    q = q.replace(/\b(di\s+tv|di\s+youtube|youtube\s+nya|youtube)\b/gi, ' ');

    q = q.replace(/\b(judulnya|judul|dengan\s+judul)\b/gi, ' ');

    q = q.replace(/\b(lagunya|lagu|musik|video|film)\b/gi, ' ');

    q = q.replace(/\s+/g, ' ').trim();

    return q || 'lagu santuy';

}



app.post("/api/tv/play", async (req, res) => {

    const { query } = req.body || {};

    const cleanQ = cleanYouTubeSearchQuery(query);

    await tvController.wakeAndPlayYouTube(cleanQ);

    res.json({ ok: true, query: cleanQ });

});



app.post("/api/tv/text", async (req, res) => {

    const { text } = req.body || {};

    if (text) {

        await tvController.sendText(text);

    }

    res.json({ ok: true, text });

});



// Female Neural AI Voice for Wife's TV Assistant (id-ID-GadisNeural)

function speakNeuralFemale(text) {

    return new Promise((resolve) => {

        if (!text) return resolve(null);

        let clean = text.replace(/\[.*?\]/g, '').replace(/[*_#`"$\\]/g, ' ').trim();

        if (!clean) return resolve(null);

        if (clean.length > 200) {

            const sentenceMatch = clean.match(/^([^.!?]+[.!?]\s*[^.!?]+[.!?])/);

            clean = sentenceMatch ? sentenceMatch[1].trim() : (clean.slice(0, 180) + '...');

        }

        const mediaDir = path.join(os.tmpdir(), 'jarvis_media');

        if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });

        const filename = `speech_f_${Date.now()}_${Math.random().toString(36).substr(2, 4)}.mp3`;

        const audioPath = path.join(mediaDir, filename);

        const audioUrl = `/media/${filename}`;

        const scriptPath = path.join(__dirname, 'tts_female.py');

        const pythonBin = process.platform === 'win32' ? 'python' : 'python3';

        execFile(pythonBin, [scriptPath, clean, audioPath], { timeout: 10000 }, (err) => {

            if (!err && fs.existsSync(audioPath)) {

                resolve(audioUrl);

            } else {

                resolve(null);

            }

        });

    });

}



// Wife TV Smart AI Voice & Chat Endpoint (/api/tv/ai)

app.post("/api/tv/ai", async (req, res) => {

    const { prompt } = req.body || {};

    if (!prompt) return res.status(400).json({ error: "Empty prompt" });



    console.log(`📺 [Wife TV AI Command]: "${prompt}"`);



    // 1. FAST INTENTS: Direct TV Control

    if (/(setel|putar|play|nyalain|matiin|volume|mute|bisu|jeda|pause|lanjut|youtube|lagu|musik|video|film|drakor|angin|negoro|negara)/i.test(prompt)) {

        if (/matiin\s+tv/i.test(prompt)) {

            await tvController.sleep();

            const reply = "Siap, Google TV sudah dimatikan ya.";

            const audioUrl = await speakNeuralFemale(reply);

            return res.json({ reply, audioUrl, action: 'tv_control' });

        }

        if (/nyalain\s+tv/i.test(prompt)) {

            await tvController.wakeUp();

            const reply = "Google TV sudah dinyalakan!";

            const audioUrl = await speakNeuralFemale(reply);

            return res.json({ reply, audioUrl, action: 'tv_control' });

        }

        if (/volume\s+(naik|tambah|gedein|kencengin)/i.test(prompt) || /gedein\s+volume/i.test(prompt)) {

            await tvController.volumeUp(3);

            const reply = "Volume TV sudah dinaikkan.";

            const audioUrl = await speakNeuralFemale(reply);

            return res.json({ reply, audioUrl, action: 'tv_control' });

        }

        if (/volume\s+(turun|kurang|kecilin)/i.test(prompt) || /kecilin\s+volume/i.test(prompt)) {

            await tvController.volumeDown(3);

            const reply = "Volume TV sudah dikecilkan.";

            const audioUrl = await speakNeuralFemale(reply);

            return res.json({ reply, audioUrl, action: 'tv_control' });

        }

        if (/mute|bisu/i.test(prompt)) {

            await tvController.toggleMute();

            const reply = "Suara TV sudah di-mute.";

            const audioUrl = await speakNeuralFemale(reply);

            return res.json({ reply, audioUrl, action: 'tv_control' });

        }

        if (/pause|jeda|stop/i.test(prompt)) {

            await tvController.playPause();

            const reply = "Video di TV sudah dijeda.";

            const audioUrl = await speakNeuralFemale(reply);

            return res.json({ reply, audioUrl, action: 'tv_control' });

        }



        const cleanTitle = cleanYouTubeSearchQuery(prompt);

        await tvController.wakeAndPlayYouTube(cleanTitle);

        const reply = `Siap! Langsung diputar di YouTube TV: "${cleanTitle}". Selamat menikmati!`;

        const audioUrl = await speakNeuralFemale(reply);

        return res.json({ reply, audioUrl, action: 'tv_play' });

    }



    // 2. ENTERTAINMENT & GENERAL AI CONVERSATION

    const personaPrompt = `[Pesan dari Family via Remote TV]: "${prompt}"



Konteks:

- Kamu adalah Asisten AI Cerdas di Smart TV rumah User & Family.

- Karakter: Ramah, sopan, cerdas, bersahabat, menyenangkan (seperti asisten pribadi ramah).

- Jika bertanya rekomendasi drakor, film, musik, atau resep makanan: jawab singkat, menarik, dan to the point (maksimal 2-3 kalimat).

- Jawab dalam Bahasa Indonesia yang manis dan sopan tanpa tanda kutip.`;



    const needsDeep = /(drakor|film|resep|masak|rekomendasi|sinopsis|jadwal|artis|aktor)/i.test(prompt);

    const reply = await new Promise((resolve) => {

        queryAntigravityEngine(personaPrompt, { model: needsDeep ? 'flash' : 'flash_lite', timeoutMs: 25000 }).then((res) => {

            resolve(res || "Siap, ada yang bisa saya bantu lagi untuk tontonan di TV?");

        });

    });



    const audioUrl = await speakNeuralFemale(reply);

    res.json({ reply, audioUrl, action: 'chat' });

});



app.post("/api/wa/summarize", async (req, res) => {

    const { sender, text } = req.body;

    const { summary, audioUrl } = await handleSummarizeMessage(sender, text, null, false);

    res.json({ ok: true, reply: `[Rangkuman dari ${sender}]:\n${summary}`, audioUrl });

});



app.post("/api/wa/reply", async (req, res) => {

    const { sender, jid, text } = req.body;

    const { replyText, audioUrl } = await handleAutoReplyMessage(sender, jid, text, null, false);

    res.json({ ok: true, reply: `[Auto-Reply ke ${sender}]:\n"${replyText}"`, audioUrl });

});



function resolveSafeWaMediaPath(mediaUrl) {

    if (!mediaUrl || typeof mediaUrl !== 'string') return null;

    const candidate = path.join(__dirname, 'wa_media', path.basename(mediaUrl.split('?')[0]));

    return fs.existsSync(candidate) ? candidate : null;

}



app.post("/api/wa/debug", async (req, res) => {

    const sender = (req.body?.sender || 'Unknown').toString().trim();

    const jid = (req.body?.jid || '').toString().trim();

    const text = (req.body?.text || '').toString().trim();

    const mediaUrl = (req.body?.mediaUrl || '').toString().trim();



    if (!text && !mediaUrl) {

        return res.status(400).json({ error: 'Pesan atau lampiran WhatsApp kosong' });

    }



    const isGroup = /@g\.us$/i.test(jid);

    const userSummaryMsg = `Debug WA dari ${sender}: "${(text || '[Lampiran]').slice(0, 120)}"`;

    try {

        memoryDb.addChatMessage({ channel: 'pwa', sender: 'User', role: 'user', message: userSummaryMsg });

    } catch (e) {}



    const { updateProgress, finishAsyncCommand, failAsyncCommand } = initAsyncCommand(res, userSummaryMsg);



    (async () => {

        try {

            updateProgress(`Mengumpulkan konteks & lampiran WA dari ${sender}...`);

            const relatedAttachments = memoryDb.findRelatedWaAttachments({ sender, jid, limit: 4 });

            let primaryImagePath = resolveSafeWaMediaPath(mediaUrl);

            if (!primaryImagePath) {

                const newestWithMedia = [...relatedAttachments].reverse().find(a => a.mediaPath && fs.existsSync(a.mediaPath));

                if (newestWithMedia) primaryImagePath = newestWithMedia.mediaPath;

            }



            const attachmentsContext = relatedAttachments.length > 0

                ? relatedAttachments.map(a =>

                    `- [${a.localTime}] ${a.senderName}: "${(a.text || '').slice(0, 140)}" | File: ${a.mediaPath || '-'} | Ringkasan: ${a.imageSummary || '-'}`

                ).join('\n')

                : '- Tidak ada lampiran gambar WA terbaru yang cocok.';



            const triageInstruction = isGroup

                ? `KARENA INI GRUP WHATSAPP (${jid}): DILARANG membalas otomatis ke grup. Analisis masalahnya, berikan akar masalah + path file/baris kode + draft query SELECT (jika perlu) + draft balasan WA untuk disetujui User.`

                : `ATURAN DUA-TINGKAT TRIAGE (WAJIB DIPATUHI):

1) TIER 1 — BUTUH PERBAIKAN KODE / BUG / CEK DB / ALTER SKEMA / TIDAK YAKIN / DATA SENSITIF WAJIB PAJAK:

   - JANGAN mengirim WA apa pun ke pelapor (JANGAN tulis tag [SEND_WA_TEXT]).

   - Jelaskan ke User: akar masalah (root cause), path file & nomor baris di repo master, rekomendasi perbaikan atau draft SQL READ-ONLY (HANYA SELECT, DILARANG INSERT/UPDATE/DELETE/DDL), serta sertakan Draft Balasan WA sopan untuk User review.

2) TIER 2 — 100% MURNI KESALAHAN INPUT / PROSEDUR USER YANG SUDAH TERVERIFIKASI PASTI DI SOURCE CODE MASTER (nol bug, nol perubahan kode/DB, bukan data sensitif/prod):

   - Balas langsung secara sopan & solutif ke pelapor dengan tag WAJIB di baris akhir: [SEND_WA_TEXT: ${jid || sender} | <pesan Bahasa Indonesia sopan & solutif>]

   - Di laporan ke User, cantumkan persis isi balasan yang sudah terkirim ke ${sender} beserta bukti path file & nomor baris source code-nya.`;



            const debugPrompt = `[MODE DEBUG WA -> CORETAX & PAJAK ONLINE MASTER]

Pengirim: ${sender}

JID: ${jid || '(tidak diketahui)'}

Tipe Chat: ${isGroup ? 'Grup WhatsApp (@g.us)' : 'Personal / DM'}

Isi Pesan Keluhan/Laporan:

"""

${text || '[Tidak ada teks, lihat lampiran gambar]'}

"""



Lampiran / Konteks Pesan WA Terkait:

${attachmentsContext}



Lokasi Repo Codebase (READ-ONLY — DILARANG commit, merge, push, atau ubah branch):

- Coretax master terbaru: D:\\projects\\main-repo (worktree dev lokal bila relevan: D:\\projects\\dev-repo)

- Web Project master terbaru: D:\\projects\\web-repo



Aturan Wajib:

- Verifikasi langsung ke kode sumber di repo master di atas menggunakan pencarian terarah & baca baris spesifik (ingat efisiensi token/Graphify jika tersedia). JANGAN mengarang nama file, simbol, atau kolom DB.

- DILARANG menjalankan query mutasi database; hanya berikan draft SELECT read-only untuk DBeaver User.

- JANGAN pernah membocorkan NOPD/NIK/nama wajib pajak asli ke balasan WA.

- ${triageInstruction}

- WAJIB akhiri dengan tag memori pengalaman (satu baris di bagian akhir):

  [SAVE_DEBUG_SUMMARY: kategori | judul_singkat | repo_terkait | akar_masalah | solusi_atau_tindak_lanjut]



Tulis laporan akhir untuk User di PWA dengan ringkas, padat, dan actionable.`;



            updateProgress(`Menelusuri source code master untuk laporan ${sender}...`);

            const brainResult = await askJambrongDirect(debugPrompt, updateProgress, primaryImagePath, {

                sourceSender: sender,

                jid,

                forbidGroupWaSend: isGroup

            });

            await finishAsyncCommand(brainResult.reply, brainResult.imageUrl, 'wa_debug');

        } catch (err) {

            console.error('[WA Debug Error]:', err);

            failAsyncCommand(err);

        }

    })();

});



app.post("/api/wa/send-links", async (req, res) => {

    try {

        await sendDailyOrNewTunnelToUser('on_demand');

        res.json({ ok: true, url: currentTunnelUrl });

    } catch(err) {

        res.status(500).json({ error: err.message });

    }

});

app.post("/api/wa/send-direct", async (req, res) => {
    try {
        const { jid, text } = req.body || {};
        if (!text) return res.status(400).json({ error: 'text required' });
        if (!waSock || waStatus !== 'Connected') return res.status(503).json({ error: 'WA not connected' });
        const target = jid || `${MY_PHONE_NUMBER}@s.whatsapp.net`;
        await waSock.sendMessage(target, { text });
        res.json({ ok: true, target });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});



function turnOffLaptopDisplay() {

    if (process.platform === 'win32') {

        const psCmd = `(Add-Type '[DllImport(\"user32.dll\")]public static extern int SendMessage(int hWnd,int hMsg,int wParam,int lParam);' -Name a -Passthru)::SendMessage(-1,0x0112,0xF170,2)`;

        exec(`powershell -NoProfile -Command "${psCmd}"`, () => {});

    } else {

        exec('pmset displaysleepnow', () => {});

    }

}



async function sendImageToWhatsApp(jid, filePath, caption = '') {

    if (!waSock || waStatus !== 'Connected' || !fs.existsSync(filePath)) return false;

    try {

        await waSock.sendMessage(jid, {

            image: fs.readFileSync(filePath),

            caption

        });

        await waSock.sendPresenceUpdate('unavailable');

        return true;

    } catch (e) {

        console.warn('[WA Send Image Error]:', e.message);

        return false;

    }

}

async function sendVideoToWhatsApp(jid, filePath, caption = '') {
    if (!waSock || waStatus !== 'Connected' || !fs.existsSync(filePath)) return false;
    try {
        await waSock.sendMessage(jid, {
            video: fs.readFileSync(filePath),
            mimetype: 'video/mp4',
            caption
        });
        await waSock.sendPresenceUpdate('unavailable');
        return true;
    } catch (e) {
        console.warn('[WA Send Video Error]:', e.message);
        return false;
    }
}



// Active async commands cache for background processing

const activeCommands = new Map();



function initAsyncCommand(res, prompt) {

    const commandId = `cmd_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;

    activeCommands.set(commandId, {

        status: 'processing',

        progressText: 'Memproses perintah...',

        prompt,

        startedAt: Date.now()

    });

    // Auto purge command from memory after 15 minutes

    setTimeout(() => activeCommands.delete(commandId), 15 * 60 * 1000);



    // Return instant acknowledgement so HTTP finishes in < 50ms

    res.json({ ok: true, status: 'processing', commandId });



    const updateProgress = (progressText) => {

        const cmd = activeCommands.get(commandId);

        if (cmd) cmd.progressText = progressText;

        broadcast({ type: 'jambrong_progress', commandId, progressText });
        if (/DeskDive:/i.test(String(progressText || '')) && (!cmd._lastProgressSpeakAt || Date.now() - cmd._lastProgressSpeakAt > 2500)) {
            if (cmd) cmd._lastProgressSpeakAt = Date.now();
            const cleanSpeech = String(progressText)
                .replace(/^[^\w\s]*\s*DeskDive:\s*/i, '')
                .replace(/\.{3}$/, '')
                .trim();
            if (cleanSpeech) {
                speakNeuralJambrong(cleanSpeech).then((audioUrl) => {
                    if (audioUrl) broadcast({ type: 'jambrong_audio', commandId, audioUrl });
                }).catch(() => {});
            }
        }

    };



    const finishAsyncCommand = async (reply, imageUrl = null, actionType = 'chat') => {

        // JANGAN tunggu TTS sebelum kirim balasan!
        // edge-tts bisa gagal/timeout 10s dan bikin PWA terasa macet.
        // Balasan dikirim instant dulu (audioUrl null), TTS jalan di belakang lalu kirim jambrong_audio.
        try {
            memoryDb.addChatMessage({ channel: 'pwa', sender: 'Jambrong', role: 'jambrong', message: reply, imageUrl });
            memoryDb.logTask({ commandId, actionType, prompt, result: reply, status: 'done' });
        } catch (e) {}

        const cmd = activeCommands.get(commandId);
        if (cmd) {
            cmd.status = 'done';
            cmd.reply = reply;
            cmd.imageUrl = imageUrl;
            cmd.audioUrl = null;
        }

        broadcast({
            type: 'jambrong_response',
            commandId,
            reply,
            imageUrl,
            audioUrl: null
        });

        speakNeuralJambrong(reply).then((audioUrl) => {
            if (!audioUrl) return;
            const c = activeCommands.get(commandId);
            if (c) c.audioUrl = audioUrl;
            broadcast({ type: 'jambrong_audio', commandId, audioUrl });
        }).catch(() => {});

    };



    const failAsyncCommand = (err) => {

        const cmd = activeCommands.get(commandId);

        if (cmd) {

            cmd.status = 'error';

            cmd.error = err?.message || String(err);

        }

    };



    return { commandId, updateProgress, finishAsyncCommand, failAsyncCommand };

}



function sendInstantReply(res, reply, audioUrl = null, action = 'chat_instant') {

    try {

        memoryDb.addChatMessage({ channel: 'pwa', sender: 'Jambrong', role: 'jambrong', message: reply });

    } catch (e) {}

    return res.json({ reply, audioUrl, action });

}



app.get("/api/history", (req, res) => {

    try {

        const history = memoryDb.getRecentChatHistory('pwa', 50);

        const memories = memoryDb.getMemories(20);

        res.json({ ok: true, history, memories });

    } catch (err) {

        res.status(500).json({ error: err.message });

    }

});



app.get("/api/jambrong/status/:id", (req, res) => {

    const cmd = activeCommands.get(req.params.id);

    if (!cmd) return res.status(404).json({ error: "Command not found" });

    res.json(cmd);

});



// Fast Intent routing predicates (narrow by design so analytical, group, contact, or link questions always reach the full Brain)

const COMPLEX_OR_META_QUERY_RE = /\b(kenapa|mengapa|knp|kok|grup|group|kontak|contact|link|url|tanya|pertanyaan|bisa\s*(ga|gak|nggak)|gabisa|gbs|caranya|gimana\s+cara|cari|history|riwayat|semua|daftar|list|gembira|folder|file|kode|code|coretax|error|log|docker|port|fix|patch|restart)\b/i;



function isFastSummaryQuery(prompt) {

    const clean = (prompt || '').trim();

    if (!clean || clean.length > 55 || COMPLEX_OR_META_QUERY_RE.test(clean)) return false;

    return /(rangkum|ringkas|summary|summarize)/i.test(clean);

}



function isFastInboxQuery(prompt) {

    const clean = (prompt || '').trim();

    if (!clean || clean.length > 55 || COMPLEX_OR_META_QUERY_RE.test(clean)) return false;

    return /^(?:tolong\s+)?(?:(?:cek|lihat|info|baca)\s+(?:pesan\s+|inbox\s+)?(?:wa|whatsapp)(?:\s+(?:masuk|terakhir|baru))?|(?:ada\s+)?(?:pesan|chat)\s+(?:wa|whatsapp)?\s*(?:masuk|terakhir|baru)(?:\s+(?:ga|gak|nggak|siapa))?|siapa\s+(?:yang\s+)?(?:wa|chat)\s+(?:barusan|terakhir|masuk)|wa\s+terakhir)[?!.\s]*$/i.test(clean);

}



const COMPOSED_STYLE_RE = /\b(pake\s+bahasa|pakai\s+bahasa|yg\s+sopan|yang\s+sopan|bikinin|buatkan|karangkan|translate|terjemah(?:in|kan)?|rapihin|perbaiki)\b/i;



function parseFastWaVnIntent(prompt = '') {

    const clean = (prompt || '').trim();

    if (!clean || COMPOSED_STYLE_RE.test(clean)) return null;



    // Require an explicit delimiter between multi-word contact names (e.g. "my wife") and spoken text

    const kwMatch = clean.match(/(?:kirim|balas|send)\s+(?:vn|voice\s*note|pesan\s*suara)\s+(?:ke\s+)?(.+?)\s+(?:bilang|katakan|isinya|pesannya|bahwa)\s*[:\-]?\s*(.+)$/i);

    if (kwMatch) {

        return { targetQuery: kwMatch[1].trim(), messageToSpeak: kwMatch[2].trim() };

    }



    const punctMatch = clean.match(/(?:kirim|balas|send)\s+(?:vn|voice\s*note|pesan\s*suara)\s+(?:ke\s+)?([a-zA-Z0-9._\s@+-]+?)\s*[:;,]\s*(.+)$/i);

    if (punctMatch) {

        return { targetQuery: punctMatch[1].trim(), messageToSpeak: punctMatch[2].trim() };

    }



    const dashMatch = clean.match(/(?:kirim|balas|send)\s+(?:vn|voice\s*note|pesan\s*suara)\s+(?:ke\s+)?([a-zA-Z0-9._\s@+-]+?)\s+-\s+(.+)$/i);

    if (dashMatch) {

        return { targetQuery: dashMatch[1].trim(), messageToSpeak: dashMatch[2].trim() };

    }



    return null;

}



function isFastBatteryQuery(prompt) {

    const clean = (prompt || '').trim();

    if (!clean || clean.length > 45 || /\b(kenapa|riwayat|history|boros|aplikasi|grup|group)\b/i.test(clean)) return false;

    return /\b(batre|baterai|battery|daya)\b/i.test(clean);

}



function isFastStatusQuery(prompt) {

    const clean = (prompt || '').trim();

    if (!clean || clean.length > 55 || COMPLEX_OR_META_QUERY_RE.test(clean)) return false;

    return /\b(ram|cpu|hardware|spek|memori\s+laptop)\b|\b(kondisi|status)\s+(laptop|windows|pc|komputer|mac|sistem|server\s*jambrong)\b/i.test(clean);

}



// Direct iPhone Chat / Voice Command endpoint powered by Antigravity Brain

app.post("/api/jambrong/command", async (req, res) => {

    const { prompt: rawPromptInput, imageBase64, mimeType } = req.body || {};

    const trimmedPrompt = String(rawPromptInput || '').trim();

    const hasUploadedImage = Boolean(imageBase64 && typeof imageBase64 === 'string');



    if (!trimmedPrompt && !hasUploadedImage) {

        return res.status(400).json({ error: "Empty prompt" });

    }



    const prompt = trimmedPrompt || 'Tolong analisis gambar ini.';

    let userImagePath = null;

    let userImageUrl = null;



    if (hasUploadedImage) {

        try {

            let b64Data = imageBase64;

            let ext = 'jpg';

            const dataUrlMatch = imageBase64.match(/^data:(?:image|application)\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
            if (dataUrlMatch) {
                const rawExt = dataUrlMatch[1].toLowerCase().replace('jpeg', 'jpg');
                if (['jpg', 'png', 'webp', 'gif', 'pdf'].includes(rawExt)) ext = rawExt;
                b64Data = dataUrlMatch[2];
            } else if (mimeType && /^(?:image|application)\/([a-zA-Z0-9+.-]+)$/i.test(mimeType)) {
                const rawExt = mimeType.split('/')[1].toLowerCase().replace('jpeg', 'jpg');
                if (['jpg', 'png', 'webp', 'gif', 'pdf'].includes(rawExt)) ext = rawExt;
            }
            const imgBuffer = Buffer.from(b64Data, 'base64');

            if (imgBuffer.length > 0 && imgBuffer.length <= 12 * 1024 * 1024) {

                const filename = `pwa_img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;

                userImagePath = path.join(PWA_MEDIA_DIR, filename);
                fs.writeFileSync(userImagePath, imgBuffer);
                userImageUrl = `/pwa_media/${filename}`;
                console.log(`📸 [PWA Media/Doc Saved from User]: ${userImagePath} (${imgBuffer.length} bytes)`);
                if (ext === 'pdf') {
                    console.log(`📑 [Auto-Ingesting PWA Uploaded PDF]: ${filename}...`);
                    execFile('python', [path.join(__dirname, 'ingest_pdf.py'), userImagePath, 'Kepkaban PWA Upload'], (pErr, pStdout) => {
                        if (pErr) console.error('❌ [PDF Ingest Error]:', pErr.message);
                        else console.log('✅ [PDF Ingest Success]:', (pStdout || '').trim());
                    });
                }
            }
        } catch (imgErr) {

            console.warn('[PWA Image Save Error]:', imgErr.message);

        }

    }



    console.log(`📱 [iPhone Command from User]: "${prompt}"${userImagePath ? ' [Image Attached]' : ''}`);

    try {

        memoryDb.addChatMessage({ channel: 'pwa', sender: 'User', role: 'user', message: prompt, imageUrl: userImageUrl });

    } catch (e) {}



    // 0A. FAST INTENT: Morning Executive Briefing

    if (!userImagePath && /(?:briefing|morning\s*briefing|laporan\s*pagi|briefing\s*pagi)/i.test(prompt)) {

        const wantWa = /\b(wa|whatsapp)\b/i.test(prompt);

        const briefing = await generateMorningBriefing();

        const audioUrl = await speakNeuralJambrong(briefing.voiceScript);

        if (wantWa && waSock && waStatus === 'Connected') {

            const targetJid = `${MY_PHONE_NUMBER}@s.whatsapp.net`;

            await waSock.sendMessage(targetJid, { text: briefing.text });

            await sendVoiceNoteToWhatsApp(targetJid, briefing.voiceScript);

        }

        return sendInstantReply(res, briefing.text, audioUrl, 'morning_briefing');

    }



    // 0B. FAST INTENT: Laptop Media, Sound & Lock Master (Windows Native)

    const isMediaCommand = !userImagePath && /(?:play\s*\/\s*pause|pause|jeda|lanjut|next|lagu\s*berikutnya|prev|lagu\s*sebelumnya|vol\s*\+|vol\s*\-|volume\s*(?:naik|turun|tambah|kurang|gedein|kecilin|kencengin)|mute|bisukan|kunci\s*(?:laptop|pc|windows)?|lock\s*(?:pc|laptop|windows))/i.test(prompt) && !/\btv\b/i.test(prompt);

    if (isMediaCommand) {

        let action = 'play_pause';

        let reply = 'Media player laptop di-toggle play/pause ⏯️.';

        let repeat = 1;



        if (/(?:kunci|lock)/i.test(prompt)) {

            action = 'lock';

            reply = 'Siap User, laptop Windows langsung dikunci (Lock Workstation) 🔒!';

        } else if (/(?:next|berikutnya|selanjutnya)/i.test(prompt)) {

            action = 'next';

            reply = 'Lagu berikutnya di laptop sudah diputar ⏭️.';

        } else if (/(?:prev|sebelumnya)/i.test(prompt)) {

            action = 'prev';

            reply = 'Lagu sebelumnya di laptop sudah diputar ⏮️.';

        } else if (/(?:vol\s*\+|volume\s*(?:naik|tambah|gedein|kencengin)|kencengin\s*suara)/i.test(prompt)) {

            action = 'vol_up';

            repeat = 4;

            reply = 'Volume suara laptop berhasil dinaikkan 🔊.';

        } else if (/(?:vol\s*\-|volume\s*(?:turun|kurang|kecilin)|kecilin\s*suara)/i.test(prompt)) {

            action = 'vol_down';

            repeat = 4;

            reply = 'Volume suara laptop berhasil dikecilkan 🔉.';

        } else if (/(?:mute|bisukan)/i.test(prompt)) {

            action = 'mute';

            reply = 'Suara laptop berhasil di-mute/unmute 🔇.';

        }



        if (action === 'lock') {

            // Defer LockWorkStation slightly so HTTP reply reaches iPhone before Windows locks/sleeps Wi-Fi

            setTimeout(() => { laptopActions.controlLaptopMedia('lock', 1); }, 600);

        } else {

            await laptopActions.controlLaptopMedia(action, repeat);

        }

        const audioUrl = await speakNeuralJambrong(reply);

        return sendInstantReply(res, reply, audioUrl, 'laptop_media');

    }



    // 0C. FAST INTENT: Kirim Pesan Suara / Voice Note (PTT) ke WhatsApp

    const vnParsed = !userImagePath ? parseFastWaVnIntent(prompt) : null;

    if (vnParsed && vnParsed.targetQuery && vnParsed.messageToSpeak) {

        const { targetQuery, messageToSpeak } = vnParsed;



        const resolved = resolveWaTarget(targetQuery);

        if (!resolved || !resolved.jid) {

            const notFoundMsg = `Kontak "${targetQuery}" belum ketemu di buku kontak WhatsApp laptop, User. Coba sebut nama persisnya atau nomor HP.`;

            const audioUrl = await speakNeuralJambrong(notFoundMsg);

            return sendInstantReply(res, notFoundMsg, audioUrl, 'contact_not_found');

        }



        const success = await sendVoiceNoteToWhatsApp(resolved.jid, messageToSpeak);

        const confirmation = success

            ? `Siap User! Voice Note resmi (PTT waveform) sudah berhasil dikirim ke ${resolved.displayName || targetQuery} via WhatsApp 🎙️:\n"${messageToSpeak}"`

            : `Waduh User, gagal ngirim Voice Note ke ${resolved.displayName || targetQuery}. Cek koneksi WhatsApp ya.`;

        const audioUrl = await speakNeuralJambrong(confirmation);

        return sendInstantReply(res, confirmation, audioUrl, 'wa_vn_sent');

    }



    // 0. FAST INTENT: Matiin Layar Laptop (Display Sleep Only)

    if (!userImagePath && (/(matiin|matikan|turn\s*off|sleep)\s+(layar|monitor|display|screen)/i.test(prompt) || /layar.*(matiin|matikan|tidur)/i.test(prompt))) {

        setTimeout(turnOffLaptopDisplay, 1200);

        const quickReply = "Siap User! Layar laptop langsung gue matiin sekarang. Gue tetep standby dan siaga penuh di background!";

        const audioUrl = await speakNeuralJambrong(quickReply);

        return sendInstantReply(res, quickReply, audioUrl, 'chat_instant');

    }



    // 0. FAST INTENT: Rangkumkan Pesan WA (only explicit WA/short summarize commands)

    if (!userImagePath && isFastSummaryQuery(prompt)) {

        let senderName = '';

        let targetText = '';

        const matchSender = prompt.match(/(?:dari|pesan|chat)\s+([a-zA-Z0-9\s]+)/i);

        if (matchSender) {

            const queryName = matchSender[1].trim().toLowerCase();

            if (lastPrivateMessage && lastPrivateMessage.sender.toLowerCase().includes(queryName)) {

                senderName = lastPrivateMessage.sender;

                targetText = lastPrivateMessage.text;

            } else if (lastGroupMessage && lastGroupMessage.sender.toLowerCase().includes(queryName)) {

                senderName = lastGroupMessage.sender;

                targetText = lastGroupMessage.text;

            }

        }

        if (!targetText) {

            if (lastPrivateMessage) {

                senderName = lastPrivateMessage.sender;

                targetText = lastPrivateMessage.text;

            } else if (lastGroupMessage) {

                senderName = lastGroupMessage.sender;

                targetText = lastGroupMessage.text;

            }

        }

        if (!targetText) {

            const noMsg = "Belum ada pesan WhatsApp baru yang bisa dirangkumkan, User.";

            const audioUrl = await speakNeuralJambrong(noMsg);

            return sendInstantReply(res, noMsg, audioUrl, 'chat_instant');

        }



        const { summary, audioUrl } = await handleSummarizeMessage(senderName, targetText, null, false);

        const reply = `Siap User, ini rangkuman pesan dari ${senderName}:\n\n"${summary}"`;

        return sendInstantReply(res, reply, audioUrl, 'chat_instant');

    }



    // 1. FAST INTENT: Tanya WA Terakhir / Cek Inbox (strict: never intercept group, contact, link, or why/analytical questions)

    if (!userImagePath && isFastInboxQuery(prompt)) {

        let quickReply = '';

        if (lastPrivateMessage) {

            quickReply = `Lapor User, pesan WA terakhir masuk dari ${lastPrivateMessage.sender} jam ${lastPrivateMessage.time}: "${lastPrivateMessage.text}".`;

        } else if (lastGroupMessage) {

            quickReply = `Belum ada pesan pribadi baru, tapi ada pesan grup terakhir dari ${lastGroupMessage.sender} jam ${lastGroupMessage.time}: "${lastGroupMessage.text}".`;

        } else {

            quickReply = `Belum ada pesan WhatsApp baru yang masuk, User. WhatsApp aman terkendali.`;

        }

        const audioUrl = await speakNeuralJambrong(quickReply);

        return sendInstantReply(res, quickReply, audioUrl, 'chat_instant');

    }



    // 2. FAST INTENT: Cek Baterai Laptop (Windows & Mac Native)

    if (!userImagePath && isFastBatteryQuery(prompt)) {

        return new Promise((resolve) => {

            if (process.platform === 'win32') {

                const psCmd = `(Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1 EstimatedChargeRemaining, BatteryStatus) | ConvertTo-Json`;

                exec(`powershell -NoProfile -Command "${psCmd}"`, async (err, stdout) => {

                    let quickReply = 'Baterai laptop belum bisa terbaca, User.';

                    if (!err && stdout) {

                        try {

                            const data = JSON.parse(stdout.trim());

                            const pct = data.EstimatedChargeRemaining !== undefined ? data.EstimatedChargeRemaining : 100;

                            const isCharging = (data.BatteryStatus === 2 || data.BatteryStatus === 6 || data.BatteryStatus === 7 || data.BatteryStatus === 3);

                            const statusStr = isCharging ? 'lagi dicolok charger (mengisi daya/penuh)' : 'lagi dipakai pakai baterai';

                            quickReply = `Baterai laptop Windows User saat ini ${pct}%, status ${statusStr}.`;

                        } catch(e){}

                    }

                    const audioUrl = await speakNeuralJambrong(quickReply);

                    sendInstantReply(res, quickReply, audioUrl, 'chat_instant');

                    resolve();

                });

                return;

            }



            exec('pmset -g batt', async (err, stdout) => {

                let quickReply = 'Baterai MacBook belum bisa terbaca, User.';

                if (!err && stdout) {

                    const pctMatch = stdout.match(/(\d+)%/);

                    const statusMatch = stdout.match(/(discharging|charging|charged|finishing charge)/i);

                    const remainMatch = stdout.match(/(\d+:\d+)\s+remaining/i);



                    const pct = pctMatch ? pctMatch[1] : '30';

                    const status = statusMatch ? (statusMatch[1].toLowerCase() === 'discharging' ? 'lagi dipakai (tidak dicas)' : 'sedang mengisi daya') : '';

                    const remain = remainMatch ? `, tahan sekitar ${remainMatch[1]} jam lagi` : '';



                    quickReply = `Baterai laptop User saat ini ${pct}%, status ${status}${remain}.`;

                }

                const audioUrl = await speakNeuralJambrong(quickReply);

                sendInstantReply(res, quickReply, audioUrl, 'chat_instant');

                resolve();

            });

        });

    }



    // 3. FAST INTENT: Status Server / Hardware / RAM (Instant)

    if (!userImagePath && isFastStatusQuery(prompt)) {

        const freeRam = (os.freemem() / (1024 * 1024 * 1024)).toFixed(2);

        const totalRam = (os.totalmem() / (1024 * 1024 * 1024)).toFixed(0);

        const quickReply = `Kondisi laptop User: Free RAM ${freeRam} GB dari ${totalRam} GB, CPU ${os.cpus().length} cores, koneksi WhatsApp ${waStatus} dengan ${localContacts.length} kontak.`;

        const audioUrl = await speakNeuralJambrong(quickReply);

        return sendInstantReply(res, quickReply, audioUrl, 'chat_instant');

    }



    // 4. FAST INTENT: Google TV Control (Instant via ADB Wi-Fi)

    if (!userImagePath && (/(setel|putar|play|nyalain|matiin|volume|mute|jeda|pause|lanjut).*tv/i.test(prompt) ||

        /(setel|putar|play)\s+(lagu|musik|video|film|youtube)/i.test(prompt) ||

        /(matiin|nyalain)\s+tv/i.test(prompt))) {

        

        if (/matiin\s+tv/i.test(prompt)) {

            await tvController.sleep();

            const reply = "Siap User, Google TV Sharp udah dimatiin (sleep mode).";

            const audioUrl = await speakNeuralJambrong(reply);

            return sendInstantReply(res, reply, audioUrl, 'tv_control');

        }

        if (/nyalain\s+tv/i.test(prompt)) {

            await tvController.wakeUp();

            const reply = "Google TV Sharp udah dinyalain, User!";

            const audioUrl = await speakNeuralJambrong(reply);

            return sendInstantReply(res, reply, audioUrl, 'tv_control');

        }

        if (/volume\s+(naik|tambah|gedein|kencengin)/i.test(prompt) || /gedein\s+volume/i.test(prompt)) {

            await tvController.volumeUp(3);

            const reply = "Volume TV udah dinaikkan, User.";

            const audioUrl = await speakNeuralJambrong(reply);

            return sendInstantReply(res, reply, audioUrl, 'tv_control');

        }

        if (/volume\s+(turun|kurang|kecilin)/i.test(prompt) || /kecilin\s+volume/i.test(prompt)) {

            await tvController.volumeDown(3);

            const reply = "Volume TV udah dikecilin, User.";

            const audioUrl = await speakNeuralJambrong(reply);

            return sendInstantReply(res, reply, audioUrl, 'tv_control');

        }

        if (/mute|bisu/i.test(prompt)) {

            await tvController.toggleMute();

            const reply = "Suara TV udah di-mute/unmute, User.";

            const audioUrl = await speakNeuralJambrong(reply);

            return sendInstantReply(res, reply, audioUrl, 'tv_control');

        }

        if (/pause|jeda|stop/i.test(prompt)) {

            await tvController.playPause();

            const reply = "Video di TV udah dijeda/dipause, User.";

            const audioUrl = await speakNeuralJambrong(reply);

            return sendInstantReply(res, reply, audioUrl, 'tv_control');

        }



        const cleanTitle = cleanYouTubeSearchQuery(prompt);

        await tvController.wakeAndPlayYouTube(cleanTitle);

        const reply = `Siap Boss! YouTube di Google TV langsung gue setel: "${cleanTitle}". Silakan dinikmati!`;

        const audioUrl = await speakNeuralJambrong(reply);

        return sendInstantReply(res, reply, audioUrl, 'tv_play');

    }



    // 4. FAST INTENT: Job Hunter (Instant)

    if (!userImagePath && /(job\s*hunter|lowongan)/i.test(prompt)) {

        const quickReply = `Fitur Job Hunter otomatis dinonaktifkan sesuai arahan User.`;

        const audioUrl = await speakNeuralJambrong(quickReply);

        return sendInstantReply(res, quickReply, audioUrl, 'chat_instant');

    }



    // 5. FAST INTENT: Sapaan / Greeting / Kemampuan (Instant - only short greetings or explicit capability questions)

    if (!userImagePath && (/^(halo|hai|pagi|siang|malam|jambrong|oi|bro)(\s+(bro|jambrong|capt|boss))?[!?.\s]*$/i.test(prompt.trim()) || /^(lu\s+)?(bisa\s+(apa\s+aja|ngapain\s+aja)|fitur\s+lu\s+apa)/i.test(prompt.trim()))) {

        const quickReply = `Siap User! Jambrong standby penuh. Gue bisa cek WA masuk, kirim chat WA, pantau batre & status laptop, atau nemenin User coding arsitektur project!`;

        const audioUrl = await speakNeuralJambrong(quickReply);

        return sendInstantReply(res, quickReply, audioUrl, 'chat_instant');

    }



    // 6. Check if User commands sending WhatsApp (DM or Group; natural-language composition goes to Brain)

    const sendKwRegex = /^(?:tolong\s+)?(?:kirim|balas|send|tulis)\s+(?:whatsapp|chat|wa|pesan)?\s*(?:ke|buat|di)?\s+(.+?)\s+(?:\bbilang\b|\bisinya\b|\bpesannya\b|\bkatanya\b)\s*[:"“'‘\s]*(.+?)["”'’\s]*$/i;

    const sendPunctRegex = /^(?:tolong\s+)?(?:kirim|balas|send|tulis)\s+(?:whatsapp|chat|wa|pesan)?\s*(?:ke|buat|di)?\s+(.+?)\s*[:;,]\s*[:"“'‘\s]*(.+?)["”'’\s]*$/i;

    const isComposedStyle = COMPOSED_STYLE_RE.test(prompt);

    const sendMatch = (userImagePath || isComposedStyle) ? null : (prompt.match(sendKwRegex) || prompt.match(sendPunctRegex));



    if (sendMatch) {

        const targetName = sendMatch[1].trim();

        const msgToSend = sendMatch[2].trim().replace(/^["“'‘\s]+|["”'’\s]+$/g, '');

        const resolved = resolveWaTarget(targetName);



        if (resolved && resolved.jid && msgToSend) {

            await sendReply(resolved.jid, msgToSend);

            const scopeLabel = resolved.isGroup ? `grup ${resolved.displayName}` : resolved.displayName;

            const confirmation = `Siap User, pesan ke ${scopeLabel} udah berhasil terkirim via WhatsApp: "${msgToSend}"`;

            const audioUrl = await speakNeuralJambrong(confirmation);

            return res.json({ reply: confirmation, audioUrl, action: 'wa_sent', origin: 'http' });

        } else {

            const notFoundMsg = `Mohon maaf User, kontak atau grup "${targetName}" belum ketemu di daftar WhatsApp. Coba cek ejaan namanya ya Boss.`;

            const audioUrl = await speakNeuralJambrong(notFoundMsg);

            return res.json({ reply: notFoundMsg, audioUrl, action: 'contact_not_found' });

        }

    }



    // 6. Asynchronous Hands, Memory & Antigravity Brain (Never times out, Cloudflare-proof)

    const { updateProgress, finishAsyncCommand, failAsyncCommand } = initAsyncCommand(res, prompt);



    // Process in background asynchronously with full engine & laptop freedom

    (async () => {

        try {

            // 5B. Task Berat -> enqueue ke task_runner (worker background OpenCode v2), biar aman walau HP putus.
            if (!userImagePath && isHeavyTaskPrompt(prompt)) {
                const cleanGoal = prompt.replace(/^\/(?:task|berat)\s*/i, '').trim();
                const title = cleanGoal.slice(0, 90) || 'Task berat';
                const taskId = taskRunner.addTask(title, cleanGoal, 7);
                console.log(`📦 [Task Queue]: #${taskId} ${title}`);
                return await finishAsyncCommand(
                    `📦 Oke User, gue masukin ke antrean task berat **#${taskId}** — dikerjakan worker OpenCode di sesi kerja terpisah (biar chat ini tetap ringan & aman walau HP putus). Nanti hasilnya gue push ke sini + WA. Cek status: \`/api/tasks\`.`,
                    null,
                    'task_enqueued'
                );
            }

            const wantWa = /\b(wa|whatsapp)\b/i.test(prompt);

            const myWaJid = `${MY_PHONE_NUMBER}@s.whatsapp.net`;



            // 6A. Explicit Save to SQLite Memory

            const memMatch = prompt.match(/^(?:inget|ingat|catat|simpan)(?:\s+(?:ya|bahwa|ke\s+memori|di\s+memori))?[:\s]+(.+)$/i);

            if (memMatch && memMatch[1].trim().length > 3) {

                const fact = memMatch[1].trim();

                memoryDb.addMemory({ category: 'capt_note', content: fact, source: 'pwa' });

                return await finishAsyncCommand(`Siap User! Udah gue simpen permanen ke memori SQLite: "${fact}"`, null, 'memory_save');

            }



            // 6A-bis. Antigravity Quota & Usage Screenshot
            if (/\b(cek|liat|lihat|intip|ss|screenshot)\s+(kuota|quota|usage)\b/i.test(prompt) || /\bkuota\s+(model|antigravity)\b/i.test(prompt)) {
                updateProgress('📊 Membuka panel Usage Antigravity & mengambil screenshot...');
                try {
                    const psQuota = `Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AgyUi {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, UIntPtr dwExtraInfo);
}
"@
[AgyUi]::SetProcessDPIAware() | Out-Null
$p = Get-Process | Where-Object { $_.ProcessName -match 'antigravity' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($p) {
    [AgyUi]::ShowWindow($p.MainWindowHandle, 3) | Out-Null
    [AgyUi]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
    Start-Sleep -Milliseconds 450
}
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$mx = [int]($b.Width * 0.29)
$my = [int]($b.Height * 0.903)
[AgyUi]::SetCursorPos($mx, $my) | Out-Null
Start-Sleep -Milliseconds 120
[AgyUi]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
[AgyUi]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 850
$ux = [int]($b.Width * 0.304)
$uy = [int]($b.Height * 0.792)
[AgyUi]::SetCursorPos($ux, $uy) | Out-Null
Start-Sleep -Milliseconds 120
[AgyUi]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
[AgyUi]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 900`;
                    await new Promise((resolve, reject) => {
                        require('child_process').execFile('powershell', ['-NoProfile', '-Command', psQuota], { timeout: 12000 }, (err) => err ? reject(err) : resolve());
                    });
                    const shot = await laptopActions.captureDesktopScreenshot();
                    // Tutup popup setelah screenshot
                    require('child_process').execFile('powershell', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("{ESC}{ESC}")'], () => {});
                    let waNote = '';
                    if (wantWa) {
                        const sent = await sendImageToWhatsApp(myWaJid, shot.filePath, '📊 Sisa Kuota Model Antigravity (Jarvis)');
                        waNote = sent ? ' (udah dikirim ke WA User juga!)' : '';
                    }
                    updateProgress('🧠 Membaca rincian kuota model...');
                    const visionPrompt = `Ini adalah screenshot panel Usage / Kuota Model Antigravity milik User barusan. Sebutkan sisa kuota masing-masing kategori (Gemini Models weekly & 5h limit, Claude and GPT models weekly & 5h limit, beserta waktu resetnya) secara ringkas dan akurat dalam 2-3 kalimat gaya Jambrong.`;
                    const brainResult = await askJambrongDirect(visionPrompt, updateProgress, shot.filePath);
                    return await finishAsyncCommand(brainResult.reply + waNote, shot.imageUrl, 'antigravity_quota');
                } catch (qErr) {
                    return await finishAsyncCommand(`Waduh User, gagal cek kuota Antigravity otomatis: ${qErr.message}`, null, 'antigravity_quota_err');
                }
            }

            // 6B. Screen Eyes: Laptop Desktop Screenshot & Multimodal Vision Analysis
            if (/(ss|screenshot|capture|foto|liat|lihat|cek|baca|analisis|intip)\s+(layar|desktop|laptop|screen)/i.test(prompt) || /(layar|screen)\s+(laptop|desktop)/i.test(prompt)) {
                updateProgress('📸 Mengambil screenshot layar laptop...');
                try {
                    const shot = await laptopActions.captureDesktopScreenshot();
                    let waNote = '';
                    if (wantWa) {
                        updateProgress('📲 Mengirim screenshot ke WhatsApp User...');
                        const sent = await sendImageToWhatsApp(myWaJid, shot.filePath, '📸 Screenshot layar laptop (Jarvis)');
                        waNote = sent ? ' dan udah gue kirim ke WA User juga!' : ' (gagal kirim ke WA, cek koneksi WA).';
                    }

                    // Deteksi apakah User minta dianalisis/dilihat isinya
                    const wantAnalysis = /(liat|lihat|cek|baca|analisis|apa|gimana|error|kodingan|buka|tolong)/i.test(prompt);
                    if (wantAnalysis) {
                        updateProgress('🧠 Menganalisis tampilan layar laptop...');
                        const visionPrompt = `${prompt}\n\n[SISTEM VISION JAMBRONG]: Ini adalah screenshot langsung layar laptop Windows milik User barusan. Periksa tampilan layarnya secara teliti (aplikasi apa yang sedang aktif, dokumen/kodingan/query SQL di DBeaver, jendela error, atau status desktop). Berikan ringkasan serta analisis yang tajam, akurat, dan to-the-point dalam 2-4 kalimat gaya santai Jambrong.`;
                        const brainResult = await askJambrongDirect(visionPrompt, updateProgress, shot.filePath);
                        return await finishAsyncCommand(brainResult.reply + waNote, shot.imageUrl, 'desktop_vision');
                    }

                    return await finishAsyncCommand(`Ini hasil screenshot layar laptop User barusan${waNote}`, shot.imageUrl, 'desktop_ss');
                } catch (ssErr) {
                    return await finishAsyncCommand(`Waduh User, gagal ambil SS layar laptop: ${ssErr.message}`, null, 'desktop_ss_err');
                }
            }



            // 6C. Browser Open + Screenshot (+ optional send to WA)

            const urlMatch = prompt.match(/(https?:\/\/[^\s]+|(?:localhost|127\.0\.0\.1):\d+[^\s]*|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b(?:\/[^\s]*)?)/i);

            if (urlMatch && /(ss|screenshot|capture|buka|cek|intip|lihat)/i.test(prompt)) {

                const targetUrl = urlMatch[1];

                updateProgress(`🌐 Membuka ${targetUrl} di browser & mengambil screenshot...`);

                try {

                    const shot = await laptopActions.openAndScreenshotUrl(targetUrl);

                    let waNote = '';

                    if (wantWa) {

                        updateProgress('📲 Mengirim screenshot browser ke WhatsApp User...');

                        const sent = await sendImageToWhatsApp(myWaJid, shot.filePath, `🌐 Screenshot: ${shot.title || shot.url}\n${shot.url}`);

                        waNote = sent ? ' Screenshot juga udah meluncur ke WA User!' : '';

                    }

                    const replyMsg = `Udah gue buka "${shot.title || shot.url}" dan ambil screenshot-nya, User.${waNote}`;

                    return await finishAsyncCommand(replyMsg, shot.imageUrl, 'browser_ss');

                } catch (webErr) {

                    return await finishAsyncCommand(`Gagal buka/screenshot ${targetUrl}: ${webErr.message}`, null, 'browser_ss_err');

                }

            }



            // 6D. Full Laptop, Coding & General Brain via Antigravity Engine + SQLite Memory

            updateProgress(userImagePath ? '👁️ Jambrong lagi baca & analisis gambar lo...' : '🧠 Jambrong lagi mikir & cek memori/laptop...');

            let brainResult;
            if (userImagePath && /\.(?:jpe?g|png|webp|gif)$/i.test(userImagePath)) {
                try {
                    brainResult = { reply: await aiEngine.replyToPwaImage(userImagePath, prompt) };
                } catch (err) {
                    console.error('[PWA ZephRouter Vision]:', err.message);
                    brainResult = { reply: 'Gue belum bisa baca gambar ini lewat ZephRouter, User. Coba kirim lagi sebentar. Gambar nggak dialihkan ke Gemini.' };
                }
            } else {
                brainResult = await askJambrongDirect(prompt, updateProgress, userImagePath);
            }

            await finishAsyncCommand(brainResult.reply, brainResult.imageUrl, 'brain');

        } catch (err) {

            console.error('[Async Command Error]:', err);

            failAsyncCommand(err);

        }

    })();

});



// Dedicated Morning Briefing Endpoint for PWA

app.post("/api/jambrong/briefing", async (req, res) => {

    try {

        const briefing = await generateMorningBriefing();

        const audioUrl = await speakNeuralJambrong(briefing.voiceScript);

        if (req.body?.sendWa && waSock && waStatus === 'Connected') {

            await sendVoiceNoteToWhatsApp(`${MY_PHONE_NUMBER}@s.whatsapp.net`, briefing.voiceScript);

        }

        res.json({ ok: true, briefing: briefing.text, voiceScript: briefing.voiceScript, audioUrl });

    } catch (err) {

        console.error('[Briefing Endpoint Error]:', err);

        res.status(500).json({ ok: false, error: err.message });

    }

});



// Dedicated Male Neural TTS Endpoint for PWA

app.post("/api/jambrong/tts", async (req, res) => {

    const { text } = req.body || {};

    const audioUrl = await speakNeuralJambrong(text);

    res.json({ audioUrl });

});



const activeJobs = new Map();
let nextJobNum = 1;

function formatJobStatusReply(job) {
    if (!job) {
        return 'Belum ada background task yang lagi jalan, User. Kalau mau gue ngerjain task berat di background, tinggal suruh aja!';
    }
    const elapsed = Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000);
    if (job.status === 'RUNNING') {
        return `⏳ **BELUM selesai, User** (Job #${job.id}, jalan ${elapsed} detik).\nStatus sekarang: **${job.currentStep}** (${job.steps.length} langkah terekam).`;
    }
    if (job.status === 'DONE') {
        return `✅ **Job #${job.id} UDAH SELESAI** (${elapsed} detik, ${job.steps.length} langkah):\n${job.result}`;
    }
    return `❌ **Job #${job.id} GAGAL** (${elapsed} detik): ${job.error || 'Unknown error'}`;
}

function startBackgroundJob(userPrompt, userImagePath = null, meta = {}) {
    const id = nextJobNum++;
    const job = {
        id,
        prompt: userPrompt,
        status: 'RUNNING',
        currentStep: 'Memulai task...',
        steps: [],
        startedAt: Date.now(),
        finishedAt: null,
        result: null,
        error: null
    };
    activeJobs.set(id, job);
    if (activeJobs.size > 15) {
        const oldestKey = activeJobs.keys().next().value;
        activeJobs.delete(oldestKey);
    }

    (async () => {
        try {
            const unifiedMemory = memoryDb.getUnifiedContextForPrompt(userPrompt);
            const imgBlock = userImagePath ? `\n[LAMPIRAN GAMBAR]: "${userImagePath}"` : '';
            const fullPrompt = `[Background Job #${id} dari User]: "${userPrompt}"${imgBlock}\n\nMemori Terpusat:\n${unifiedMemory || '(kosong)'}\n\nKerjakan task ini sampai tuntas menggunakan tool yang tersedia. Laporkan hanya hasil yang benar-benar sudah dilakukan dan diverifikasi.`;
            const out = await aiEngine.queryDeepSeekWithTools(fullPrompt, {
                timeoutMs: 1800000,
                maxToolLoops: 150,
                memoryDb,
                useTools: true,
                onProgress: (stepText) => {
                    job.currentStep = stepText;
                    if (job.steps[job.steps.length - 1] !== stepText) {
                        job.steps.push(stepText);
                    }
                    broadcast({ type: 'jambrong_progress', progressText: `[Job #${id}] ${stepText}` });
                }
            });
            job.finishedAt = Date.now();
            if (!out || out.startsWith('⚠️ DeepSeek lagi gangguan')) {
                job.status = 'FAILED';
                job.error = out || 'Tidak ada respons dari DeepSeek.';
            } else {
                job.status = 'DONE';
                job.result = out;
            }
            const notifMsg = formatJobStatusReply(job);
            try { memoryDb.addChatMessage('pwa', 'Jambrong', 'jambrong', notifMsg); } catch (e) {}
            broadcast({ type: 'jarvis_response', reply: notifMsg });
        } catch (err) {
            job.finishedAt = Date.now();
            job.status = 'FAILED';
            job.error = err.message;
            const errMsg = formatJobStatusReply(job);
            try { memoryDb.addChatMessage('pwa', 'Jambrong', 'jambrong', errMsg); } catch (e) {}
            broadcast({ type: 'jarvis_response', reply: errMsg });
        }
    })();

    return job;
}

function askJambrongDirect(prompt, onProgress = null, userImagePath = null, meta = {}) {

    return new Promise((resolve) => {

        const trimmedQ = String(prompt || '').trim();
        if (!userImagePath && /^(?:(?:gimana|terus|nah|jadi|eh|bro|mbrong)\s+)*(?:udah\s+(?:bel[ou]m|dibenerin|bener|kelar|beres|selesai)|udh\s+(?:bel[ou]m|dibenerin|kelar|beres)|bel[ou]m|udah|udh|status(?:\s+task|\s+job)?|lg\s+ngapain|lagi\s+ngapain|(?:gimana\s+)?progress(?:nya)?(?:\s+gimana)?|yg\s+tadi\s+lg\s+dikerjain|gimana\s+task(?:\s+nya)?)\??$/i.test(trimmedQ)) {
            const jobs = Array.from(activeJobs.values());
            const latestJob = jobs.length ? jobs[jobs.length - 1] : null;
            const dbTasks = taskRunner.listTasks();
            const activeDbTask = dbTasks.find(t => t.status === 'running' || t.status === 'pending');
            if (activeDbTask && (!latestJob || latestJob.status !== 'RUNNING')) {
                const st = activeDbTask.status === 'running' ? 'LAGI DIKERJAKAN' : 'MASIH ANTRI (pending)';
                return resolve({
                    reply: `⏳ **BELUM selesai, User** — Task **#${activeDbTask.id}** (${activeDbTask.title}) statusnya **${st}**.\nProgres terakhir: ${activeDbTask.progress || 'Menunggu giliran worker...'}.`,
                    imageUrl: null
                });
            }
            if (!latestJob && dbTasks.length > 0) {
                const t = dbTasks[0];
                const icon = t.status === 'done' ? '✅' : (t.status === 'failed' ? '❌' : '⏳');
                return resolve({
                    reply: `${icon} **Task #${t.id} (${t.status.toUpperCase()})** — ${t.title}\n${t.result ? String(t.result).slice(0, 600) : (t.progress || '-')}`,
                    imageUrl: null
                });
            }
            return resolve({ reply: formatJobStatusReply(latestJob), imageUrl: null });
        }

        const isConfirmFollowUp = /^((?:iya+|ya+|oke+|ok+|sip+|gas+|gass+|gasin|lanjut|lanjutin|kerjain|eksekusi|jalanin|gaskeun|gas\s+aja|iya+\s+gas+)(?:\s+(?:bro|capt|mbrong|dong|aja|sekarang))?)[!.]*$/i.test(trimmedQ);
        let effectivePrompt = prompt;
        if (!userImagePath && isConfirmFollowUp) {
            const recentPwa = memoryDb.getRecentChatHistory('pwa', 6);
            const lastJambrong = [...recentPwa].reverse().find(c => c.role === 'jambrong' || c.sender === 'Jambrong');
            const priorUser = [...recentPwa].reverse().find(c => (c.role === 'user' || c.sender === 'User') && c.message && c.message.trim() !== trimmedQ);
            if (lastJambrong) {
                effectivePrompt = [
                    priorUser ? `Permintaan awal User: "${priorUser.message}"` : '',
                    `Tawaran/rencana Jambrong sebelumnya: "${lastJambrong.message}"`,
                    `Konfirmasi User sekarang: "${trimmedQ}" -> Langsung eksekusi tuntas sampai selesai.`
                ].filter(Boolean).join('\n\n');
            }
        }
        if (!userImagePath && /^(bro\??\s*)?(lu\s+)?(sekarang\s+)?(ini\s+)?(lagi\s+)?(pake|pakai)\s+(engine|model|otak)\s+apa\??$|^(bro\??\s*)?(ini\s+)?(pake|pakai)\s+(antigravity\s+atau\s+deepseek|deepseek\s+atau\s+antigravity)\??$/i.test(trimmedQ)) {
            const dsModel = process.env.DEEPSEEK_MODEL || 'zr/deepseek-v4.1-flash';
            const visModel = process.env.GEMINI_VISION_MODEL || 'gemini-3.5-flash-lite';
            const reply = activeAiEngine === 'opencode'
                ? `Sekarang lagi pakai **OpenCode GUI** (\`${aiEngine.getOpenCodeBridgeInfo().url}\` • \`${dsModel}\`) + Mata **Gemini Vision** (\`${visModel}\`), User. Tunnel aktif: \`${activeTunnelProvider}\`.`
                : (activeAiEngine === 'deepseek'
                    ? `Sekarang lagi pakai **DeepSeek** (\`${dsModel}\`) + Mata **Gemini Vision** (\`${visModel}\`), User. Tunnel aktif: \`${activeTunnelProvider}\`.`
                    : `Sekarang lagi pakai **Antigravity Native**, User. Tunnel aktif: \`${activeTunnelProvider}\`.`);
            return resolve({ reply, imageUrl: null });
        }

        let waContextStr = 'Belum ada pesan WhatsApp masuk.';

        if (lastPrivateMessage) {

            waContextStr = `Pesan WA pribadi terakhir dari ${lastPrivateMessage.sender} (${lastPrivateMessage.time}): "${lastPrivateMessage.text}"`;

        }

        if (lastGroupMessage) {

            waContextStr += ` | Pesan grup terakhir dari ${lastGroupMessage.sender} (${lastGroupMessage.time}): "${lastGroupMessage.text}"`;

        }



        // 🕰️ TIME-MACHINE MEMORY (FTS5 lokal, 0 token AI) — jawab instan kalau cocok
        if (!userImagePath) {
            try {
                const tmRes = timeMachine.tryAnswer(trimmedQ, { limit: 5 });
                if (tmRes && tmRes.handled && tmRes.reply) {
                    console.log('🕰️ [Time-Machine] instant answer:', JSON.stringify(tmRes.meta));
                    return resolve({ reply: tmRes.reply, imageUrl: null });
                }
            } catch (tmErr) {
                console.error('🕰️ [Time-Machine] error:', tmErr?.message || tmErr);
            }
        }

        const unifiedMemory = memoryDb.getUnifiedContextForPrompt(prompt);

        const groupsContext = getGroupsAndContactsContext(prompt);

        const imageAttachmentBlock = userImagePath

            ? `\n[LAMPIRAN GAMBAR DARI CAPT VIA PWA]: "${userImagePath}"\nINSTRUKSI WAJIB MULTIMODAL VISION: User BARU SAJA mengirim gambar tersebut. Panggil tool read_file pada path "${userImagePath}" SEKARANG untuk melihat dan menganalisis isi foto/screenshot/dokumen/error tersebut secara akurat sebelum menjawab!\n`

            : '';



        const personaPrompt = `[Pesan dari User via PWA iPhone]: "${effectivePrompt}"${imageAttachmentBlock}



Memori Terpusat SQLite (Lintas PWA & WhatsApp):

${unifiedMemory || '(Belum ada riwayat tersimpan)'}

${groupsContext ? `\n${groupsContext}` : ''}



Kemampuan & Konteks Laptop User:

- PRIORITAS KONTEKS WAJIB: Selalu jawab berdasarkan pesan terbaru User dan "Recent PWA Chat History" di paling atas. DILARANG KERAS menyeret topik lama dari Long-Term Memory / Knowledge Graph (seperti lowongan Deel/LinkedIn, remote.html, atau MR lama) kecuali User eksplisit menyebutkannya di pesan ini.
- Kamu punya kendali penuh atas laptop Windows User (bisa jalankan perintah PowerShell/CMD lewat run_command, baca/edit file lewat read_file/edit_file, cek port/service/Docker, buka aplikasi, dll).

- Jika User mengirim [LAMPIRAN GAMBAR] atau di memori WA ada [File Gambar: ...], WAJIB baca/analisis gambar tersebut langsung pakai read_file (Multimodal Vision) untuk mengetahui isi foto, dokumen, atau pesan error di screenshot.

- Repo Main Project milik User tersedia di: D:\\projects\\main-repo (branch master terbaru, READ-ONLY) dan D:\\projects\\dev-repo (worktree lokal).

- Repo Web Project milik User tersedia di: D:\\projects\\web-repo (branch master terbaru, READ-ONLY).

- Status WA (${waStatus}): ${waContextStr}

- Action Tags opsional (taruh di baris paling akhir HANYA jika perlu):

  * [SEND_WA_TEXT: nama_kontak_atau_grup_atau_jid | isi pesan] -> WAJIB dipakai jika User menyuruh mengirim/mengucapkan/membalas pesan WhatsApp ke kontak pribadi ATAU ke grup WhatsApp.

  * [SEND_WA_VN: nama_kontak_atau_jid | teks pesan yang diucapkan] -> WAJIB dipakai jika User meminta mengirim Voice Note (pesan suara PTT WhatsApp resmi dengan waveform hijau) ke kontak/grup WhatsApp.

  * [SEND_EMAIL: email_tujuan | subjek | isi email] -> dipakai jika User meminta mengirim email lewat Gmail User (jika belum memakai tool send_email).

  * [LAPTOP_MEDIA: play_pause|next|prev|vol_up|vol_down|mute|lock] -> untuk mengontrol media playback (Spotify/YouTube/media player) atau mengunci laptop Windows User (lock).

  * [SAVE_MEMORY: fakta penting] -> jika ada hal penting/preferensi baru dari User yang layak disimpan permanen ke SQLite.

  * [SAVE_KNOWLEDGE: entitas | relasi | nilai] -> simpan/update fakta relasi berbasis waktu ala Graphiti (otomatis menutup fakta lama jika nilai berubah, misal: User | tempat_favorit | Bandung).

  * [SAVE_DEBUG_SUMMARY: kategori | judul_singkat | repo | akar_masalah | solusi] -> WAJIB dipakai setelah menganalisis/debug error atau keluhan kode supaya pengalaman & solusinya tersimpan ke Debug Summary Memory SQLite.

  * [ATTACH_IMAGE: D:\\path\\ke\\gambar.png] -> jika kamu bikin/ambil gambar/screenshot dan mau ditampilkan di chat PWA.

  * [SEND_WA_IMAGE: D:\\path\\ke\\gambar.png | caption] -> jika User minta gambar dikirim ke WhatsApp-nya.

  * [SEND_WA_VIDEO: D:\\path\\ke\\video.mp4 | caption] -> jika User minta video dikirim ke WhatsApp-nya.

- Jawab langsung to-the-point dengan gaya Jambrong (lu-gue, akrab, tajam) tanpa tanda kutip pembuka/penutup.

- PENTING: Jawab ringkas dan jelas untuk dibaca di HP (maksimal 2-4 kalimat atau poin singkat).`;



        const needsDeep = Boolean(userImagePath || meta?.sourceSender) || /(gas|kerjakan|lanjut|eksekusi|belom|belum|fitur|progress|gimana|mana|udah|cari|cariin|search|github|skill|install|pasang|buat|bikin|ubah|edit|tulis|upgrade|scrape|fetch|web|wisata|berita|info|harga|rekomendasi|terbaru|jadwal|cuaca|coretax|korteks|coding|kode|alur|angsuran|pajak|laravel|php|vue|nuxt|laptop|port|service|cek|buka|jalankan|file|folder|memori|ingat|wa|pesan|email|gmail|inbox|surat|gambar|foto|ss|screenshot|kemarin|kemaren|senin|senen|selasa|rabu|kamis|jumat|sabtu|minggu|bahas|grup|group|kontak|contact|daftar|list|link|kenapa|mengapa|kirim|balas|ucapkan|ucapin|sampaikan|kok|error|gagal|bug|debug|trace|fix|perbaiki|klik|tombol|pencet|tekan|ketik|isi|form|geser|scroll|drag|layar|kursor|cursor|deskdive|divedesk|upload|download)/i.test(prompt);

        if (onProgress && needsDeep) {

            onProgress(userImagePath ? '👁️ Menghubungkan Vision Engine & menganalisis gambar...' : (activeAiEngine === 'opencode' ? '🚀 Menghubungkan ke OpenCode GUI (DeepSeek Heavy)...' : (activeAiEngine === 'deepseek' ? '⚡ Menghubungkan ke DeepSeek Engine & laptop...' : '⚡ Menghubungkan ke Antigravity Engine & laptop...')));

        }

        queryAntigravityEngine(personaPrompt, { model: needsDeep ? 'flash' : 'flash_lite', timeoutMs: needsDeep ? 1800000 : 300000, useTools: true, onProgress }).then(async (rawReply) => {

            if (!rawReply) {

                if (needsDeep) {

                    return resolve({ reply: "Prosesnya makan waktu lebih lama dari batas tunggu, User. Coba ulangi dengan perintah yang lebih spesifik ya!", imageUrl: null });

                }

                const lower = prompt.toLowerCase();

                let fallback = "Siap User, Jambrong standby! Ada yang bisa gue bantu di WA, laptop, atau arsitektur code?";

                if (/bisa|fitur|ngapain|apa/i.test(lower)) {

                    fallback = "Gue bisa monitor dan balas WA, kontrol laptop & browser, ambil screenshot, dan nyimpen memori lintas sesi di SQLite!";

                } else if (/wa|chat|pesan/i.test(lower)) {

                    fallback = lastPrivateMessage 

                        ? `Pesan WA terakhir dari ${lastPrivateMessage.sender} (${lastPrivateMessage.time}): "${lastPrivateMessage.text}".`

                        : "Belum ada pesan WA pribadi baru yang masuk, User. WhatsApp aman terkendali.";

                } else if (/batre|baterai|daya/i.test(lower)) {

                    fallback = "Status baterai laptop User aman terkendali.";

                }

                return resolve({ reply: fallback, imageUrl: null });

            }



            let cleanReply = rawReply;

            let attachedImageUrl = null;



            // Parse [SEND_EMAIL: to | subject | body]
            const emailTags = [...cleanReply.matchAll(/\[SEND_EMAIL:\s*([^\]]+)\]/gi)];
            for (const em of emailTags) {
                const parts = em[1].split('|').map(s => s.trim());
                if (parts.length >= 3 && parts[0] && parts[1]) {
                    const sentRes = await emailService.sendEmail({
                        to: parts[0],
                        subject: parts[1],
                        text: parts.slice(2).join(' | ')
                    });
                    if (!sentRes.ok) console.error('❌ [SEND_EMAIL Tag Error]:', sentRes.error);
                }
            }
            cleanReply = cleanReply.replace(/\[SEND_EMAIL:\s*[^\]]+\]/gi, '').trim();

            // Parse [SAVE_MEMORY: ...]

            const memTags = [...cleanReply.matchAll(/\[SAVE_MEMORY:\s*([^\]]+)\]/gi)];

            for (const m of memTags) {

                memoryDb.addMemory({ category: 'auto', content: m[1].trim(), source: 'jambrong' });

            }

            cleanReply = cleanReply.replace(/\[SAVE_MEMORY:\s*[^\]]+\]/gi, '').trim();

            // Parse [SAVE_KNOWLEDGE: entity | relation | value]
            const kgTags = [...cleanReply.matchAll(/\[SAVE_KNOWLEDGE:\s*([^\]]+)\]/gi)];
            for (const k of kgTags) {
                const parts = k[1].split('|').map(s => s.trim());
                if (parts.length >= 3 && parts[0] && parts[1] && parts[2]) {
                    memoryDb.upsertKnowledgeEntity({
                        entityName: parts[0],
                        entityType: 'fact',
                        relation: parts[1],
                        value: parts.slice(2).join(' | '),
                        source: 'jambrong'
                    });
                }
            }
            cleanReply = cleanReply.replace(/\[SAVE_KNOWLEDGE:\s*[^\]]+\]/gi, '').trim();



            // Parse [ATTACH_IMAGE: path]

            const attachMatch = cleanReply.match(/\[ATTACH_IMAGE:\s*([^\]]+)\]/i);

            if (attachMatch) {

                const srcPath = attachMatch[1].trim().replace(/^["']|["']$/g, '');

                if (fs.existsSync(srcPath)) {

                    const ext = path.extname(srcPath) || '.png';

                    const destName = `att_${Date.now()}${ext}`;

                    const destPath = path.join(laptopActions.MEDIA_DIR, destName);

                    try {

                        fs.copyFileSync(srcPath, destPath);

                        attachedImageUrl = `/media/${destName}`;

                    } catch (e) {}

                }

                cleanReply = cleanReply.replace(/\[ATTACH_IMAGE:\s*[^\]]+\]/gi, '').trim();

            }



            // Parse [SEND_WA_VN: target | textToSpeak]

            const waVnMatches = [...cleanReply.matchAll(/\[SEND_WA_VN:\s*([^|\]]+)\|\s*([^\]]+)\]/gi)];

            cleanReply = cleanReply.replace(/\[SEND_WA_VN:\s*[^\]]+\]/gi, '').trim();

            for (const m of waVnMatches) {

                const targetQuery = m[1].trim();

                const textToSpeak = m[2].trim();

                const resolved = resolveWaTarget(targetQuery);

                if (resolved && resolved.jid && textToSpeak) {

                    try {

                        await sendVoiceNoteToWhatsApp(resolved.jid, textToSpeak);

                    } catch (vnErr) {

                        cleanReply += `\n(Gagal kirim Voice Note ke ${targetQuery}: ${vnErr.message})`;

                    }

                } else {

                    cleanReply += `\n(Gagal kirim Voice Note: target "${targetQuery}" tidak ditemukan)`;

                }

            }



            // Parse [LAPTOP_MEDIA: action]

            const mediaMatches = [...cleanReply.matchAll(/\[LAPTOP_MEDIA:\s*([a-zA-Z_]+)\]/gi)];

            cleanReply = cleanReply.replace(/\[LAPTOP_MEDIA:\s*[^\]]+\]/gi, '').trim();

            for (const m of mediaMatches) {

                const act = m[1].trim().toLowerCase();

                try {

                    await laptopActions.controlLaptopMedia(act);

                } catch (e) {}

            }



            // Parse [SEND_WA_TEXT: target | message] (supports DM contacts & @g.us groups)

            const waTextMatches = [...cleanReply.matchAll(/\[SEND_WA_TEXT:\s*([^|\]]+)\|\s*([^\]]+)\]/gi)];

            cleanReply = cleanReply.replace(/\[SEND_WA_TEXT:\s*[^\]]+\]/gi, '').trim();

            for (const m of waTextMatches) {

                const targetQuery = m[1].trim();

                const msgBody = m[2].trim();

                const resolved = resolveWaTarget(targetQuery);

                if (resolved && resolved.jid && msgBody) {

                    if (meta?.forbidGroupWaSend && (resolved.isGroup || /@g\.us$/i.test(resolved.jid))) {

                        cleanReply += `\n(Pengiriman otomatis ke grup "${resolved.displayName || targetQuery}" diblokir safeguard Debug — menunggu persetujuan User.)`;

                        continue;

                    }

                    try {

                        await sendReply(resolved.jid, msgBody);

                    } catch (sendErr) {

                        cleanReply += `\n(Gagal kirim WA ke ${targetQuery}: ${sendErr.message})`;

                    }

                } else {

                    cleanReply += `\n(Gagal kirim WA: kontak atau grup "${targetQuery}" tidak ditemukan)`;

                }

            }



            // Parse [SEND_WA_IMAGE: path | caption]

            const waImgMatch = cleanReply.match(/\[SEND_WA_IMAGE:\s*([^|\]]+)(?:\|\s*([^\]]+))?\]/i);

            if (waImgMatch) {

                const srcPath = waImgMatch[1].trim().replace(/^["']|["']$/g, '');

                const caption = (waImgMatch[2] || '📸 Dari Jambrong').trim();

                await sendImageToWhatsApp(`${MY_PHONE_NUMBER}@s.whatsapp.net`, srcPath, caption);

                cleanReply = cleanReply.replace(/\[SEND_WA_IMAGE:\s*[^\]]+\]/gi, '').trim();

            }

            // Parse [SEND_WA_VIDEO: path | caption]
            const waVidMatch = cleanReply.match(/\[SEND_WA_VIDEO:\s*([^|\]]+)(?:\|\s*([^\]]+))?\]/i);
            if (waVidMatch) {
                const srcPath = waVidMatch[1].trim().replace(/^["']|["']$/g, '');
                const caption = (waVidMatch[2] || '🎬 Video dari Jambrong').trim();
                await sendVideoToWhatsApp(`${MY_PHONE_NUMBER}@s.whatsapp.net`, srcPath, caption);
                cleanReply = cleanReply.replace(/\[SEND_WA_VIDEO:\s*[^\]]+\]/gi, '').trim();
            }



            // Parse [SAVE_DEBUG_SUMMARY: category | title | repo | rootCause | resolution]

            const dbgMatches = [...cleanReply.matchAll(/\[SAVE_DEBUG_SUMMARY:\s*([^\]]+)\]/gi)];

            cleanReply = cleanReply.replace(/\[SAVE_DEBUG_SUMMARY:\s*[^\]]+\]/gi, '').trim();

            for (const m of dbgMatches) {

                const parts = m[1].split('|').map(s => s.trim()).filter(Boolean);

                try {

                    if (parts.length >= 4) {

                        const [category, title, repo, rootCause, ...restRes] = parts;

                        memoryDb.addDebugSummary({

                            category: category || 'debug',

                            title: title || 'Debug WA Issue',

                            sourceSender: meta?.sourceSender || '',

                            jid: meta?.jid || '',

                            repo: repo || '',

                            rootCause: rootCause || '',

                            resolution: restRes.join(' | ')

                        });

                    } else if (parts.length >= 2) {

                        memoryDb.addDebugSummary({

                            title: parts[0],

                            sourceSender: meta?.sourceSender || '',

                            jid: meta?.jid || '',

                            rootCause: parts[1],

                            resolution: parts[2] || ''

                        });

                    }

                } catch (dbgErr) {

                    console.warn('[Debug Summary Save Error]:', dbgErr.message);

                }

            }



            resolve({ reply: cleanReply, imageUrl: attachedImageUrl });

        });

    });

}





let waSock = null;

let currentQR = null;

let waStatus = 'Disconnected';

let isJarvisSpeaking = false;



// Separated message state to prevent group chats from hijacking private replies

let lastPrivateMessage = null;

let lastGroupMessage = null;

const recentPrivateSenders = new Map();



// Local Mac WhatsApp Contacts & Joined Groups Store

let localContacts = [];

const contactsByJid = new Map();

const contactsByLid = new Map();

const contactsByName = new Map();

const GROUPS_CACHE_FILE = path.join(__dirname, 'groups_cache.json');

const joinedGroupsByJid = new Map();



function indexJoinedGroups(list = []) {

    joinedGroupsByJid.clear();

    for (const g of list) {

        if (!g || !g.id) continue;

        joinedGroupsByJid.set(String(g.id).toLowerCase(), {

            id: g.id,

            subject: (g.subject || '').trim() || '(Tanpa Nama Grup)',

            size: typeof g.size === 'number' ? g.size : (Array.isArray(g.participants) ? g.participants.length : 0),

            owner: g.owner || ''

        });

    }

}



function loadCachedGroups() {

    if (!fs.existsSync(GROUPS_CACHE_FILE)) return;

    try {

        const list = JSON.parse(fs.readFileSync(GROUPS_CACHE_FILE, 'utf8') || '[]');

        if (Array.isArray(list)) {

            indexJoinedGroups(list);

            console.log(`✅ [WhatsApp Groups] Loaded ${joinedGroupsByJid.size} cached groups.`);

        }

    } catch (e) {

        console.warn('[Groups Cache Load Error]:', e.message);

    }

}



async function syncJoinedWhatsAppGroups() {

    if (!waSock || waStatus !== 'Connected' || typeof waSock.groupFetchAllParticipating !== 'function') return;

    try {

        const allGroups = await waSock.groupFetchAllParticipating();

        const list = Object.values(allGroups || {}).map((g) => ({

            id: g.id,

            subject: (g.subject || '').trim() || '(Tanpa Nama Grup)',

            size: typeof g.size === 'number' ? g.size : (Array.isArray(g.participants) ? g.participants.length : 0),

            owner: g.owner || ''

        })).sort((a, b) => a.subject.localeCompare(b.subject));

        indexJoinedGroups(list);

        fs.writeFileSync(GROUPS_CACHE_FILE, JSON.stringify(list, null, 2));

        console.log(`✅ [WhatsApp Groups] Synced ${list.length} active WhatsApp groups.`);

    } catch (err) {

        console.warn('[WhatsApp Groups Sync Error]:', err.message);

    }

}



function getGroupsAndContactsContext(query = '') {

    const groups = Array.from(joinedGroupsByJid.values()).sort((a, b) => a.subject.localeCompare(b.subject));

    const lower = (query || '').toLowerCase();

    const asksGroupOrContact = /\b(grup|group|kontak|contact|daftar|list|gembira|anggota|member)\b/i.test(lower);



    const stopWords = new Set(['yang', 'yg', 'ada', 'ga', 'gak', 'nggak', 'ya', 'bro', 'lu', 'gw', 'gue', 'cek', 'liat', 'lihat', 'grup', 'group', 'chat', 'kontak', 'contact', 'namanya', 'di', 'sini', 'wa', 'whatsapp', 'apakah', 'nama', 'nya']);

    const tokens = lower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 2 && !stopWords.has(t));



    const matchedGroups = tokens.length > 0

        ? groups.filter(g => tokens.some(tok => g.subject.toLowerCase().includes(tok)))

        : [];



    if (!asksGroupOrContact && matchedGroups.length === 0) {

        return `Ringkasan Buku Alamat WA: ${localContacts.length} kontak pribadi, ${groups.length} grup WhatsApp tersinkron.`;

    }



    const lines = [`Data Grup & Kontak WhatsApp Real-time (${groups.length} grup aktif, ${localContacts.length} kontak tersimpan):`];

    if (tokens.length > 0) {

        lines.push(

            matchedGroups.length > 0

                ? `- Grup cocok kata kunci [${tokens.join(', ')}]: ${matchedGroups.map(g => `"${g.subject}" (${g.size} member, ${g.id})`).join('; ')}`

                : `- Grup cocok kata kunci [${tokens.join(', ')}]: TIDAK DITEMUKAN di ${groups.length} grup WA aktif.`

        );

    }

    if (groups.length > 0) {

        lines.push(`- Daftar grup WhatsApp aktif (${Math.min(groups.length, 60)} dari ${groups.length}): ${groups.slice(0, 60).map(g => `"${g.subject}"`).join(', ')}`);

    } else {

        lines.push('- Daftar grup WhatsApp aktif: 0 grup (belum tersinkron / kosong).');

    }



    if (/\b(kontak|contact)\b/i.test(lower) && tokens.length > 0) {

        const matchedContacts = [];

        const seen = new Set();

        for (const c of localContacts) {

            const name = (c.ZFULLNAME || c.ZGIVENNAME || '').trim();

            if (!name || seen.has(name.toLowerCase())) continue;

            if (tokens.some(tok => name.toLowerCase().includes(tok))) {

                seen.add(name.toLowerCase());

                matchedContacts.push(name);

            }

            if (matchedContacts.length >= 25) break;

        }

        lines.push(

            matchedContacts.length > 0

                ? `- Kontak pribadi cocok kata kunci: ${matchedContacts.join(', ')}`

                : '- Kontak pribadi cocok kata kunci: tidak ditemukan.'

        );

    }

    return lines.join('\n');

}



// Known aliases mapping

const customAliases = {

    'olan': 'narantyo',

    'lan': 'narantyo'

};



// Voice Output for Laptop Speaker

function speakDaniel(text) {

    if (!text) return;

    isJarvisSpeaking = true;

    broadcast({ type: 'speech_state', isSpeaking: true });



    console.log(`🎙️ [JARVIS Voice (Daniel)]: "${text}"`);



    if (process.platform === 'win32') {

        const safeText = text.replace(/["'`\\]/g, ' ');

        const psCmd = `Add-Type -AssemblyName System.Speech; $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer; $synth.Speak('${safeText}')`;

        exec(`powershell -NoProfile -Command "${psCmd}"`, (err) => {

            setTimeout(() => {

                isJarvisSpeaking = false;

                broadcast({ type: 'speech_state', isSpeaking: false });

            }, 300);

            if (err) console.error('[Daniel Voice Error]:', err.message);

        });

        return;

    }



    // Clean text for macOS say command

    const safeText = text.replace(/["$`\\]/g, ' ');

    execFile('say', ['-v', 'Daniel', safeText], (err) => {

        setTimeout(() => {

            isJarvisSpeaking = false;

            broadcast({ type: 'speech_state', isSpeaking: false });

        }, 300);

        if (err) console.error('[Daniel Voice Error]:', err.message);

    });

}

const speakJambrongVoice = speakDaniel;



// Native Indonesian Masculine Neural AI Voice Output (Edge TTS: id-ID-ArdiNeural for iPhone Chat)

function speakNeuralJambrong(text) {

    return new Promise((resolve) => {

        if (!text) return resolve(null);

        let clean = text.replace(/\[.*?\]/g, '').replace(/[*_#`"$\\]/g, ' ').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();

        if (!clean) return resolve(null);



        // Optimization: limit spoken audio to first 2 sentences / max 200 chars for instant TTS generation

        if (clean.length > 200) {

            const sentenceMatch = clean.match(/^([^.!?]+[.!?]\s*[^.!?]+[.!?])/);

            clean = sentenceMatch ? sentenceMatch[1].trim() : (clean.slice(0, 180) + '...');

        }

        clean = clean.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();



        isJarvisSpeaking = true;

        broadcast({ type: 'speech_state', isSpeaking: true });

        console.log(`🎙️ [Jambrong Neural Voice (ID-Ardi Male)]: "${clean}"`);



        const mediaDir = path.join(os.tmpdir(), 'jarvis_media');

        if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });



        const filename = `speech_${Date.now()}_${Math.random().toString(36).substr(2, 4)}.mp3`;

        const audioPath = path.join(mediaDir, filename);

        const audioUrl = `/media/${filename}`;



        const scriptPath = path.join(__dirname, 'tts_male.py');

        const pythonBin = process.platform === 'win32'

            ? 'python'

            : (fs.existsSync('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : 'python3');

        execFile(pythonBin, [scriptPath, clean, audioPath], { timeout: 10000 }, (err, stdout, stderr) => {

            if (!err && fs.existsSync(audioPath)) {

                // Audio URL returned directly to HTTP response, do not broadcast to prevent double audio playback

                cleanOldMedia(mediaDir);

                isJarvisSpeaking = false;

                broadcast({ type: 'speech_state', isSpeaking: false });

                resolve(audioUrl);

            } else {

                console.error('[Neural TTS Error]:', err?.message, 'STDERR:', stderr);

                isJarvisSpeaking = false;

                broadcast({ type: 'speech_state', isSpeaking: false });

                resolve(null);

            }

        });

    });

}



// Load contacts directly from native macOS WhatsApp SQLite database (or contacts_backup.json on Windows)

function loadMacWhatsAppContacts() {

    const jsonBackup = path.join(__dirname, 'contacts_backup.json');

    const dbPath = path.join(

        os.homedir(),

        'Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ContactsV2.sqlite'

    );



    const parseAndIndex = (list) => {

        localContacts = list;

        contactsByJid.clear();

        contactsByLid.clear();

        contactsByName.clear();



        for (const c of list) {

            const fullName = c.ZFULLNAME ? c.ZFULLNAME.trim() : '';

            const givenName = c.ZGIVENNAME ? c.ZGIVENNAME.trim() : '';



            if (c.ZWHATSAPPID) contactsByJid.set(c.ZWHATSAPPID.toLowerCase(), c);

            if (c.ZLID) contactsByLid.set(c.ZLID.toLowerCase(), c);

            if (fullName) contactsByName.set(fullName.toLowerCase(), c);

            if (givenName) contactsByName.set(givenName.toLowerCase(), c);

        }

        console.log(`✅ [Contacts] Loaded ${list.length} contacts into Jambrong address book.`);

    };



    if (fs.existsSync(dbPath)) {

        const query = 'SELECT ZFULLNAME, ZGIVENNAME, ZPHONENUMBER, ZWHATSAPPID, ZLID FROM ZWAADDRESSBOOKCONTACT WHERE ZFULLNAME IS NOT NULL;';

        execFile('sqlite3', ['-json', dbPath, query], { maxBuffer: 15 * 1024 * 1024 }, (err, stdout) => {

            if (!err && stdout) {

                try {

                    const list = JSON.parse(stdout || '[]');

                    parseAndIndex(list);

                    fs.writeFileSync(jsonBackup, JSON.stringify(list, null, 2));

                    return;

                } catch(e){}

            }

            if (fs.existsSync(jsonBackup)) {

                try { parseAndIndex(JSON.parse(fs.readFileSync(jsonBackup, 'utf8'))); } catch(e){}

            }

        });

    } else if (fs.existsSync(jsonBackup)) {

        try {

            const list = JSON.parse(fs.readFileSync(jsonBackup, 'utf8'));

            parseAndIndex(list);

        } catch (e) {

            console.error('[Contacts Backup Parse Error]:', e);

        }

    }

}



// Find contact by name or alias (with Indonesian honorific normalization & fuzzy token matching)

function findContactByNameOrAlias(query) {

    if (!query) return null;

    let q = query.toLowerCase().trim();

    q = q.replace(/\bmbak\b/g, 'mba');

    const resolved = customAliases[q] || q;



    // 1. Direct match

    if (contactsByName.has(resolved)) {

        return contactsByName.get(resolved);

    }



    // 2. Substring match

    for (const [name, contact] of contactsByName.entries()) {

        const normName = name.replace(/\bmbak\b/g, 'mba');

        if (normName.includes(resolved)) {

            return contact;

        }

    }



    // 3. Multi-token match (e.g. "mbak ratih", "ratih project")

    const stopWords = new Set(['mba', 'mbak', 'mas', 'pak', 'bu', 'project', 'kak', 'bang']);

    const queryTokens = resolved.split(/\s+/).filter(t => t.length > 1);

    const coreTokens = queryTokens.filter(t => !stopWords.has(t));

    const tokensToCheck = coreTokens.length > 0 ? coreTokens : queryTokens;



    for (const [name, contact] of contactsByName.entries()) {

        const normName = name.replace(/\bmbak\b/g, 'mba');

        if (tokensToCheck.every(tok => normName.includes(tok))) {

            return contact;

        }

    }



    return null;

}



function normalizeWaSearchText(str = '') {

    return str

        .toLowerCase()

        .replace(/[^\p{L}\p{N}\s]/gu, ' ')

        .replace(/\s+/g, ' ')

        .trim();

}



function findGroupByName(query) {

    if (!query || joinedGroupsByJid.size === 0) return null;

    const raw = query.trim();

    if (/@g\.us$/i.test(raw)) {

        return joinedGroupsByJid.get(raw.toLowerCase()) || { id: raw, subject: raw };

    }

    const cleaned = raw.replace(/^(?:grup|group)\s+(?:wa\s+|whatsapp\s+)?/i, '').trim();

    const qNorm = normalizeWaSearchText(cleaned || raw);

    if (!qNorm) return null;



    const groups = Array.from(joinedGroupsByJid.values());

    const exact = groups.find(g => normalizeWaSearchText(g.subject) === qNorm);

    if (exact) return exact;



    const sub = groups.find(g => normalizeWaSearchText(g.subject).includes(qNorm));

    if (sub) return sub;



    const tokens = qNorm.split(' ').filter(t => t.length >= 2);

    if (tokens.length > 0) {

        const tok = groups.find(g => {

            const sNorm = normalizeWaSearchText(g.subject);

            return tokens.every(t => sNorm.includes(t));

        });

        if (tok) return tok;

    }

    return null;

}



function resolveWaTarget(query) {

    if (!query || !query.trim()) return null;

    const raw = query.trim();



    if (/@(s\.whatsapp\.net|g\.us|lid)$/i.test(raw)) {

        if (raw.toLowerCase().endsWith('@g.us')) {

            const grp = joinedGroupsByJid.get(raw.toLowerCase());

            return { jid: raw, displayName: grp?.subject || raw, isGroup: true };

        }

        return { jid: raw, displayName: resolveContactName(raw, raw, ''), isGroup: false };

    }



    const digits = raw.replace(/[^0-9+]/g, '');

    if (/^(?:\+?62|08)\d{7,13}$/.test(digits)) {

        const intl = digits.startsWith('0') ? `62${digits.slice(1)}` : digits.replace(/^\+/, '');

        const jid = `${intl}@s.whatsapp.net`;

        return { jid, displayName: resolveContactName(jid, jid, '') || raw, isGroup: false };

    }



    if (/^(?:grup|group)\b/i.test(raw)) {

        const grp = findGroupByName(raw);

        if (grp) return { jid: grp.id, displayName: grp.subject, isGroup: true };

    }



    const contact = findContactByNameOrAlias(raw);

    if (contact) {

        const jid = contact.ZWHATSAPPID || (contact.ZPHONENUMBER ? `${contact.ZPHONENUMBER.replace(/[^0-9]/g, '')}@s.whatsapp.net` : null);

        if (jid) return { jid, displayName: contact.ZFULLNAME || raw, isGroup: false };

    }



    const recent = recentPrivateSenders.get(raw.toLowerCase());

    if (recent?.jid) {

        return { jid: recent.jid, displayName: recent.sender || raw, isGroup: false };

    }



    const grp = findGroupByName(raw);

    if (grp) return { jid: grp.id, displayName: grp.subject, isGroup: true };



    return null;

}



// Resolve contact display name from incoming JID / PushName

// Prioritizes ZFULLNAME so names like "Mba Tyas" aren't truncated to just "Mba"

function resolveContactName(remoteJid, participant, pushName) {

    if (remoteJid && remoteJid.endsWith('@g.us') && (!participant || participant === remoteJid)) {

        const grp = joinedGroupsByJid.get(remoteJid.toLowerCase());

        if (grp && grp.subject) return grp.subject;

    }



    const jids = [remoteJid, participant].filter(Boolean).map(j => j.toLowerCase());

    for (const j of jids) {

        if (contactsByJid.has(j)) {

            const c = contactsByJid.get(j);

            return c.ZFULLNAME || c.ZGIVENNAME;

        }

        if (contactsByLid.has(j)) {

            const c = contactsByLid.get(j);

            return c.ZFULLNAME || c.ZGIVENNAME;

        }

    }



    if (pushName && (pushName.toLowerCase() === 'lan' || pushName.toLowerCase() === 'olan')) {

        const c = findContactByNameOrAlias('narantyo');

        if (c) return c.ZFULLNAME || c.ZGIVENNAME;

    }



    if (!pushName && remoteJid && remoteJid.endsWith('@g.us')) {

        const grp = joinedGroupsByJid.get(remoteJid.toLowerCase());

        if (grp && grp.subject) return grp.subject;

    }



    return pushName || 'Unknown Contact';

}



// macOS Native Banner Notification with Glass Sound



// ==========================================

// INTERACTIVE ACTION DIALOG & AI HANDLERS

// ==========================================

// Interactive Native macOS Banner with [Rangkumkan] & [Balas Otomatis] Buttons



// ====================================================

// NATIVE BANNER & INSTANT CONTEXTUAL AI (NO API KEY)

// ====================================================



function showBannerWithActions(senderName, subtitle, text, jid, mediaPath = null) {

    const cleanSender = (senderName || "Unknown").replace(/["\\]/g, " ");

    const cleanSub = (subtitle || "Pesan Pribadi WhatsApp").replace(/["\\]/g, " ");

    const cleanMsg = (text || "").replace(/["\\]/g, " ").replace(/\n/g, " ").slice(0, 180);



    const args = [

        "-title", cleanSender,

        "-subtitle", cleanSub,

        "-message", cleanMsg,

        "-action", "Rangkumkan,Balas Otomatis",

        "-timeout", "25",

        "-group", `wa_${Date.now()}`

    ];



    execFile("terminal-notifier", args, async (err, stdout) => {

        if (err) return;

        const clicked = (stdout || "").trim();

        if (!clicked) return;

        console.log(`🔘 [Banner Action Selected for ${cleanSender}]: "${clicked}"`);



        if (clicked === "Rangkumkan") {

            await handleSummarizeMessage(cleanSender, text, mediaPath);

        } else if (clicked === "Balas Otomatis") {

            await handleAutoReplyMessage(cleanSender, jid, text, mediaPath);

        }

    });

}



const AGY_PATH = process.platform === 'win32'

    ? (fs.existsSync(path.join(os.homedir(), '.gemini', 'bin', 'agy.cmd')) ? path.join(os.homedir(), '.gemini', 'bin', 'agy.cmd') : 'agy')

    : (fs.existsSync('agy') ? 'agy' : 'agy');



const WIN_AGENT_EXE = process.env.ANTIGRAVITY_AGENTAPI_EXE

    || path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');

const PWA_CONV_FILE = path.join(__dirname, 'pwa_conversation_id.txt');
const AUTO_WA_CONV_FILE = path.join(__dirname, 'autowa_conversation_id.txt');



/**

 * Get the highest step_index currently in transcript.jsonl so we only pick up NEW responses.

 */

function getMaxStepIndex(transcriptPath) {

    if (!fs.existsSync(transcriptPath)) return -1;

    let maxStep = -1;

    try {

        const lines = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n');

        for (const line of lines) {

            if (!line) continue;

            const entry = JSON.parse(line);

            if (typeof entry.step_index === 'number' && entry.step_index > maxStep) {

                maxStep = entry.step_index;

            }

        }

    } catch (e) {}

    return maxStep;

}



let agentApiQueue = Promise.resolve();



/**

 * Query Antigravity Brain reusing a single persistent conversation ID on Windows so context stays connected

 * and no new conversation tabs spam the sidebar. Serialized via agentApiQueue so concurrent calls never race on transcript.jsonl.

 */

async function queryAntigravityEngine(prompt, { model = 'flash', timeoutMs = 30000, convFile = PWA_CONV_FILE, allowAutoHeal = true, title = 'Jarvis PWA', forceAntigravity = false, useOpenCode = false, useTools = true, onProgress = null } = {}) {

    // SPLIT ROUTING: chat ringan (WA/PWA) -> DeepSeek direct + tools.
    // Sesi OpenCode cuma disentuh kalau dipaksa (useOpenCode) atau DeepSeek gagal,
    // biar konteks sesi chat desktop User tetap bersih & gak boros agent turn.
    if (!forceAntigravity && !useOpenCode && (activeAiEngine === 'deepseek' || activeAiEngine === 'opencode') && process.env.DEEPSEEK_API_KEY) {
        try {
            const dsReply = await aiEngine.queryDeepSeekWithTools(prompt, {
                timeoutMs: Math.max(timeoutMs, 600000), maxToolLoops: 150,
                memoryDb,
                useTools,
                onProgress
            });
            if (dsReply && dsReply.trim()) {
                return dsReply.trim();
            }
            console.warn('⚠️ [DeepSeek Engine]: Empty reply, mencoba OpenCode...');
        } catch (e) {
            console.warn('⚠️ [DeepSeek Engine Fallback]:', e.message);
        }
    }

    if (!forceAntigravity && activeAiEngine === 'opencode' && process.env.DEEPSEEK_API_KEY) {
        try {
            await ensureOpenCodeServer();
            const ocReply = await aiEngine.queryOpenCodeServer(prompt, {
                timeoutMs: Math.max(timeoutMs, 300000),
                title
            });
            if (ocReply && ocReply.trim()) {
                return ocReply.trim();
            }
            console.warn('⚠️ [OpenCode Server]: Empty reply, falling back to Antigravity...');
        } catch (e) {
            console.warn('⚠️ [OpenCode Server Fallback]:', e.message);
        }
    }

    const runSingle = () => new Promise((resolve) => {

        if (process.platform === 'win32' && fs.existsSync(WIN_AGENT_EXE)) {

            const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');

            let existingConvId = null;

            // 1. Check pinned conversation file first

            if (fs.existsSync(convFile)) {

                try {

                    const saved = fs.readFileSync(convFile, 'utf8').trim();

                    const savedTranscript = path.join(appDataDir, 'brain', saved, '.system_generated', 'logs', 'transcript.jsonl');

                    if (saved && fs.existsSync(savedTranscript)) {

                        existingConvId = saved;

                    }

                } catch (e) {}

            }

            // 2. Auto-heal: search brain directory for the most recently active transcript

            if (!existingConvId && allowAutoHeal) {

                try {

                    const brainDir = path.join(appDataDir, 'brain');

                    if (fs.existsSync(brainDir)) {

                        const dirs = fs.readdirSync(brainDir);

                        let newestId = null;

                        let newestMtime = 0;

                        for (const d of dirs) {

                            if (d.startsWith('.')) continue;

                            const tPath = path.join(brainDir, d, '.system_generated', 'logs', 'transcript.jsonl');

                            if (fs.existsSync(tPath)) {

                                const stats = fs.statSync(tPath);

                                if (stats.mtimeMs > newestMtime) {

                                    newestMtime = stats.mtimeMs;

                                    newestId = d;

                                }

                            }

                        }

                        if (newestId) {

                            existingConvId = newestId;

                            try { fs.writeFileSync(PWA_CONV_FILE, newestId, 'utf8'); } catch (e) {}

                            console.log('🔄 [Auto-Heal Active Conversation]: Linked to newest conversation', newestId);

                        }

                    }

                } catch (e) {}

            }



            const pollForResponse = (convId, prevMaxStep) => {

                const transcriptPath = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

                const startedAt = Date.now();

                let lastActivityAt = Date.now();

                let lastSeenStep = prevMaxStep;

                const maxTotalTime = 300000; // Allow up to 5 mins if agent is executing tools



                const poll = setInterval(() => {

                    const now = Date.now();

                    if (now - lastActivityAt > timeoutMs || now - startedAt > maxTotalTime) {

                        clearInterval(poll);

                        console.log('[Antigravity AgentAPI Timeout] convId:', convId);

                        return resolve(null);

                    }

                    if (!fs.existsSync(transcriptPath)) return;

                    try {

                        const lines = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n');

                        for (let i = lines.length - 1; i >= 0; i--) {

                            if (!lines[i]) continue;

                            const entry = JSON.parse(lines[i]);

                            if (typeof entry.step_index === 'number' && entry.step_index > lastSeenStep) {

                                lastSeenStep = entry.step_index;

                                lastActivityAt = now; // Agent is alive and executing steps/tools!

                            }

                            if (

                                entry.type === 'PLANNER_RESPONSE' &&

                                entry.status === 'DONE' &&

                                entry.step_index > prevMaxStep &&

                                entry.content &&

                                entry.content.trim()

                            ) {

                                clearInterval(poll);

                                return resolve(entry.content.trim().replace(/^["']|["']$/g, '').trim());

                            }

                        }

                    } catch (e) {}

                }, 300);

            };



            if (existingConvId) {

                const transcriptPath = path.join(appDataDir, 'brain', existingConvId, '.system_generated', 'logs', 'transcript.jsonl');

                const prevMaxStep = getMaxStepIndex(transcriptPath);

                execFile(

                    WIN_AGENT_EXE,

                    ['agentapi', 'send-message', existingConvId, prompt],

                    { timeout: 10000 },

                    (err) => {

                        if (err) {

                            console.log('[Antigravity send-message Error]:', err.message);

                            return resolve(null);

                        }

                        pollForResponse(existingConvId, prevMaxStep);

                    }

                );

                return;

            }



            execFile(

                WIN_AGENT_EXE,

                ['agentapi', 'new-conversation', `--model=${model}`, `--title=${title}`, prompt],

                { timeout: 10000 },

                (err, stdout) => {

                    if (err || !stdout) {

                        console.log('[Antigravity AgentAPI Error]:', err ? err.message : 'Empty stdout');

                        return resolve(null);

                    }

                    let convId = null;

                    try {

                        const parsed = JSON.parse(stdout);

                        convId = parsed?.response?.newConversation?.conversationId;

                    } catch (e) {}

                    if (!convId) return resolve(null);



                    try { fs.writeFileSync(convFile, convId, 'utf8'); } catch (e) {}

                    pollForResponse(convId, -1);

                }

            );

            return;

        }



        const args = ['--model', 'gemini-3.8-flash-low', '--disable-slash-commands', '-p', prompt];

        execFile(AGY_PATH, args, { timeout: timeoutMs }, (err, stdout) => {

            if (err || !stdout || !stdout.trim()) {

                console.log('[Antigravity CLI Fallback]:', err ? err.message : 'Empty output');

                return resolve(null);

            }

            resolve(stdout.trim().replace(/^["']|["']$/g, '').trim());

        });

    });



    const job = agentApiQueue.then(runSingle, runSingle);

    agentApiQueue = job.catch(() => null);

    return job;

}



// Query Antigravity Real Engine (No billable API Key, Zero-Cost, Pure Antigravity Intelligence + Multimodal Vision)

function askAntigravityBrain(senderName, text, mediaPath = null) {

    return new Promise((resolve) => {

        const isWife = /wife|istri|zurai|sayang/i.test(senderName);

        let personaPrompt = "";



        if (mediaPath) {

            if (isWife) {

                personaPrompt = `Kamu adalah User yang membalas WhatsApp dari istri tercinta (${senderName}) yang baru saja mengirim FOTO/GAMBAR.

Path file gambar di Mac: "${mediaPath}".

Keterangan/caption teks istri (jika ada): "${text || ''}".

Instruksi:

Periksa gambar tersebut dengan teliti. Balas dengan nada sangat hangat, penuh kasih sayang, panggil sayang/yank, natural, singkat 1 kalimat yang merespon langsung apa yang terlihat di gambar (misal makanan, masakan, barang, situasi). HANYA keluarkan teks balasan tanpa kutip atau pengantar.`;

            } else {

                personaPrompt = `Kamu adalah User yang membalas WhatsApp dari: "${senderName}" yang mengirimkan FOTO/GAMBAR.

Path file gambar di Mac: "${mediaPath}".

Keterangan/caption teks (jika ada): "${text || ''}".

Instruksi:

Periksa gambar tersebut. Balas dengan gaya Chameleon tone:

- Jika rekan kerja/temen akrab (lu-gue, santai), tanggapi isi gambar dengan santai, lucu, atau to-the-point sesuai apa yang terlihat di gambar (screenshot error, potongan kode, dokumen, meme, makanan, dll).

- Jika formal / atasan, balas secara profesional dan sopan.

Maksimal 1-2 kalimat pendek. HANYA keluarkan teks balasan langsung tanpa pengantar atau tanda kutip.`;

            }

        } else {

            if (isWife) {

                personaPrompt = `Kamu adalah User yang membalas WhatsApp dari istri tersayang (${senderName}). Pesan istri: "${text}". Balas dengan nada sangat hangat, penuh kasih sayang, panggil sayang/yank, natural, singkat 1 kalimat, langsung menjawab inti pesannya, jangan kaku. HANYA keluarkan teks balasan tanpa kutip atau pengantar.`;

            } else {

                personaPrompt = `Kamu adalah User yang membalas pesan WhatsApp dari: "${senderName}". Isi pesan masuk: "${text}".

Aturan respon:

1. Sesuaikan gaya bahasa (Chameleon tone):

   - Jika lawan bicara santai / ngegas / slang / temen akrab (lu-gue, wkwk, anjir, geblek, test, burik, kayak AI, dll), balas dengan gaya tongkrongan akrab, lu-gue, santai, lucu/candaan, langsung merespon apa yang diomongin, jangan kaku!

   - Jika dialek Jawa / Banyumasan, tanggapi dengan bahasa santai sepadan.

   - Jika formal / rekan dinas / atasan (Bapak, Ibu, Pak, dokumen, dinas, rapat), balas sangat sopan, profesional, dan formal.

2. Panjang maksimal 1-2 kalimat pendek to-the-point.

3. HANYA keluarkan teks balasan langsung tanpa pengantar atau tanda kutip.`;

            }

        }



        queryAntigravityEngine(personaPrompt, { model: 'flash_lite', timeoutMs: 25000 }).then((res) => {

            if (!res) {

                return resolve(formulateContextualReply(senderName, text));

            }

            resolve(res);

        });

    });

}



// 1. Rangkumkan Pesan (British Voice Translation via Antigravity Brain + Multimodal Vision)

async function handleSummarizeMessage(senderName, text, mediaPath = null, isNativeBanner = false) {

    console.log(`🧠 [Rangkumkan for ${senderName}]: "${text}" (Media: ${mediaPath || 'none'})`);

    if (isNativeBanner) {

        speakDaniel(`Analyzing incoming transmission from ${senderName}, sir.`);

    }



    const isWife = /wife|istri|zurai|sayang/i.test(senderName);

    const relationshipHint = isWife ? "your wife" : (/ibu|mama/i.test(senderName) ? "your mother" : senderName);



    let prompt = "";

    if (mediaPath) {

        prompt = `You are JARVIS, a sophisticated British AI butler reporting to Sir (User).

Incoming WhatsApp message with an attached PHOTOGRAPH / IMAGE from: "${senderName}" (${relationshipHint})

Userion / Text (if any): "${text || 'No caption'}"

Local image file path on Mac: "${mediaPath}"



Examine the image file and provide a concise, elegant 1-sentence British English briefing summarizing what was sent, spoken naturally by Paul Bettany (JARVIS).

Examples:

- If food/cooking from wife: "Your wife has sent a photograph of freshly prepared food, Sir."

- If error/bug from colleague: "Mas Edu sent a screenshot displaying a technical error message on his screen, Sir."

- If document/receipt: "He has shared an image of an official receipt or document for your review, Sir."



Output ONLY the exact spoken sentence in English without quotes or markdown.`;

    } else {

        prompt = `You are JARVIS, a sophisticated British AI butler reporting to Sir (User).

Incoming WhatsApp message from: "${senderName}" (${relationshipHint})

Original text (Indonesian / Javanese / Slang): "${text}"



Translate and summarize what the sender is saying into 1 concise, elegant British English sentence that sounds completely natural when spoken aloud by Paul Bettany (JARVIS).

Always maintain the polished British butler persona.

Examples:

- Javanese "Sidaa tuku mam sek" -> "Lan wishes to inform you, Sir, that he has gone ahead to pick up some food first."

- Wife "Kalo udah bilangg" -> "Your wife asks that you let her know as soon as you have finished, Sir."

- Ibu "Iya apik" -> "Your mother confirms that she finds it quite agreeable, Sir."

- Friend "ngopi yuk, mau kopken atau jago?" -> "He is inquiring if you care to join him for coffee, between Kopi Kenangan or Jago, Sir."



Output ONLY the exact spoken sentence in English without quotes or markdown.`;

    }



    const res = await queryAntigravityEngine(prompt, {
        model: 'flash_lite',
        timeoutMs: 45000,
        convFile: AUTO_WA_CONV_FILE,
        allowAutoHeal: false,
        title: 'Jarvis Auto-WA'
    });

    const summary = res || (mediaPath 

        ? `${senderName} sent a photograph, Sir.`

        : `${senderName} sent a message regarding: ${text.trim().slice(0, 50)}, sir.`);



    if (isNativeBanner) {

        speakDaniel(summary);

        showMacNotification(`Jambrong Briefing: ${senderName}`, mediaPath ? "Vision Summary (English)" : "Voice Summary (English)", summary);

    }



    const audioUrl = await speakNeuralJambrong(summary);

    broadcast({ 

        type: "jarvis_response", 

        reply: `[JARVIS British Summary]: ${summary}`,

        audioUrl,

        isBritish: true,

        voiceNoticeBritish: summary

    });



    return { summary, audioUrl };

}

// 1b. PWA Toggle Auto-Reply Cerdas (DM + Tag Grup Spesifik, Anti-@semua, Anti-Penipuan/Penawaran)
let autoReplyEnabled = memoryDb.getSetting('wa_auto_reply_enabled', 'false') === 'true';
let autoReplyExcluded = [];
try {
    const rawExcluded = memoryDb.getSetting('wa_auto_reply_excluded', '[]');
    const parsed = JSON.parse(rawExcluded);
    if (Array.isArray(parsed)) autoReplyExcluded = parsed.map(x => String(x).trim()).filter(Boolean);
} catch (e) {
    autoReplyExcluded = [];
}

function isAutoReplyExcluded(jid = '', senderName = '', groupSubject = '') {
    if (!autoReplyExcluded.length) return false;
    const jidLower = String(jid || '').toLowerCase();
    const senderLower = String(senderName || '').toLowerCase();
    const groupLower = String(groupSubject || '').toLowerCase();
    return autoReplyExcluded.some(item => {
        const needle = item.toLowerCase();
        return needle && (jidLower.includes(needle) || senderLower.includes(needle) || (groupLower && groupLower.includes(needle)));
    });
}
const autoReplyDebounceMap = new Map();
const autoReplyCooldownMap = new Map();
const AUTO_REPLY_DEBOUNCE_MS = 4000;
const AUTO_REPLY_COOLDOWN_MS = 10000;

function isScamOrCommercialOffer(text = '', senderName = '', isGroup = false) {
    const clean = (text || '').trim();
    if (!clean) return false;
    const scamOrOfferRegex = /\b(penawaran|promo|diskon|cashback|pinjaman|pinjol|kredit|kta|asuransi|investasi|trading|slot|gacor|judi|togel|jackpot|hadiah|pemenang|loker|lowongan kerja|open bo|vcs|endorse|paid promote|perkenalkan saya|kami dari pt|penghasilan tambahan|klik link|verifikasi akun|kode otp|blokir rekening|rekening anda|dana kaget|saldo gratis|menang undian|bunga rendah|cicilan ringan|brosur|katalog produk)\b/i;
    if (scamOrOfferRegex.test(clean)) return true;

    const isUnknownNumber = /^\+?\d{7,}$/.test((senderName || '').replace(/[\s-]/g, ''));
    const hasSuspiciousLink = /(https?:\/\/\S+|wa\.me\/\S+|bit\.ly\/\S+|t\.me\/\S+)/i.test(clean);
    if (!isGroup && isUnknownNumber && (hasSuspiciousLink || clean.length > 280)) {
        return true;
    }
    return false;
}

async function generateSmartAutoReply({ jid, senderName, text, isGroup, groupSubject, mediaPath }) {
    const normalizeMentions = (str = '') => {
        let out = String(str || '');
        if (MY_PHONE_NUMBER) out = out.replace(new RegExp(`@${MY_PHONE_NUMBER}\\b`, 'g'), '@User');
        if (MY_LID) out = out.replace(new RegExp(`@${MY_LID}\\b`, 'g'), '@User');
        return out;
    };

    const recentRows = memoryDb.getWaHistoryByJid(jid, 25) || [];
    const historyBlock = recentRows
        .map(r => {
            const who = r.fromMe ? 'User (Saya)' : (r.senderName || senderName).replace(/\s*\[[^\]]+\]$/, '');
            const msgBody = normalizeMentions(r.text || (r.imageSummary ? `[Foto: ${r.imageSummary}]` : '[Media]'));
            return `[${who}]: ${msgBody}`;
        })
        .join('\n');

    const cleanIncoming = normalizeMentions(text);
    const contextLabel = isGroup ? `Grup "${groupSubject || 'WhatsApp'}" (pesan men-tag langsung User)` : 'Chat Pribadi (DM)';

    const prompt = `Abaikan seluruh pesan dari kontak/grup lain di luar blok ini. Fokus 100% HANYA pada ruang chat di bawah ini.

Kamu adalah User (developer IT di Software Engineering) yang membalas WhatsApp secara natural.
Ruang chat: ${contextLabel}
Pengirim pesan terbaru: "${senderName.replace(/\s*\[[^\]]+\]$/, '')}"

Riwayat 25 pesan terakhir di ruang ini (paling bawah = terbaru):
${historyBlock || '(belum ada riwayat)'}

Pesan terbaru yang harus dibalas:
"${cleanIncoming}"

ATURAN WAJIB (SANGAT KETAT):
1. JANGAN panggil tool apapun (jangan read_file, run_command, dll) — langsung keluarkan teks balasan saja.
2. FILTER KEAMANAN & SPAM: Jika pesan ini mengandung unsur PENIPUAN (scam, phishing, minta OTP, minta transfer mendadak mencurigakan, undian palsu) ATAU PENAWARAN APAPUN (sales, marketing, promosi produk/jasa, pinjaman, asuransi, iklan, lowongan/broadcast komersial), JANGAN BALAS. Balas HANYA dengan kata persis: [SKIP_REPLY]
3. BACA KONTEKS DENGAN TELITI: Pahami topik obrolan dari 25 pesan terakhir sebelum menjawab! Jangan ngasal/halusinasi, dan ikuti gaya chat "User (Saya)" yang terlihat di riwayat:
   - Jika istri (Zurai/My Wife): hangat, sayang, natural.
   - Jika atasan, rekan dinas/project formal, atau orang tua (Pak/Bu/Mas/Mbak formal): balas sopan, hormat, profesional, rapi.
   - Jika teman akrab / grup tongkrongan (seperti Informatika 2015, Padepokan, dll): balas singkat, santai, nyambung ke topik obrolan mereka (kalau mereka lagi becanda/nge-troll seperti "pinjam 1jt" atau tanya ngawur, tanggapi singkat santai ala manusia beneran seperti "Kentir", "Ngawur lu", "Gak dulu" — JANGAN sok bijak, JANGAN ngelawak garing, dan JANGAN maksa pakai bahasa Jawa kaku kalau nggak nyambung!).
4. JANGAN PERNAH mengaku sebagai AI/bot.
5. Panjang balasan singkat & realistis (1 kalimat pendek atau beberapa kata jika obrolannya santai). Jika ada hal teknis/janji yang butuh dicek langsung nanti, bilang natural lagi di jalan / dicek dulu nanti dikabari (jangan ngarang fakta/angka).
6. Keluarkan HANYA teks balasan (tanpa tanda kutip/pembuka) ATAU persis [SKIP_REPLY].`;

    const res = await queryAntigravityEngine(prompt, {
        model: 'flash',
        timeoutMs: 45000,
        convFile: AUTO_WA_CONV_FILE,
        allowAutoHeal: false,
        title: 'Jarvis Auto-WA'
    });
    if (!res) {
        try { if (fs.existsSync(AUTO_WA_CONV_FILE)) fs.unlinkSync(AUTO_WA_CONV_FILE); } catch (e) {}
        return null;
    }
    const trimmed = (res || '').trim();
    if (!trimmed || /\[SKIP_REPLY\]/i.test(trimmed)) {
        return null;
    }
    return trimmed.replace(/^["']|["']$/g, '').trim();
}

function scheduleSmartAutoReply({ jid, senderName, text, isGroup, groupSubject, isTagged, mentionedJids = [], mediaPath = null }) {
    if (!autoReplyEnabled) return;
    if (!jid || jid === 'status@broadcast') return;

    if (isAutoReplyExcluded(jid, senderName, groupSubject)) {
        console.log(`🚫 [Auto-Reply Skip List] Melewati ${senderName}`);
        broadcast({ type: 'auto_reply_log', status: 'skipped', sender: senderName, reason: 'Masuk daftar pengecualian Auto-WA' });
        return;
    }

    const cleanText = (text || '').trim();
    if (!cleanText && !mediaPath) return;

    const isTrivialAck = /^(ok(e|eh|ey)?|siap+|sip+|noted|aman|baik|iya+|yoi|makasih|terima kasih|thnx|thanks|sama-sama|🙏+|👍+)(\s+(mas|pak|bu|bro|capt|bang|om|mbak|min|sayang|yank))?[.!🙏👍]*$/i.test(cleanText);
    if (!mediaPath && isTrivialAck) {
        return;
    }

    if (isGroup) {
        const isTagAllText = /@(semua|everyone|all|here|members?)\b/i.test(cleanText);
        const isMassMention = Array.isArray(mentionedJids) && mentionedJids.length >= 4;
        if (!isTagged || isTagAllText || isMassMention) {
            if (isTagged && (isTagAllText || isMassMention)) {
                console.log(`⏭️ [Auto-Reply Skip] Tag massal/@semua di grup "${groupSubject}"`);
                broadcast({ type: 'auto_reply_log', status: 'skipped', sender: senderName, reason: 'Tag @semua / tag massal' });
            }
            return;
        }
    }

    if (isScamOrCommercialOffer(cleanText, senderName, isGroup)) {
        console.log(`🛡️ [Auto-Reply Blocked] Terdeteksi penawaran/penipuan dari ${senderName}`);
        broadcast({ type: 'auto_reply_log', status: 'skipped', sender: senderName, reason: 'Terdeteksi penawaran / penipuan' });
        return;
    }

    const lastRepliedAt = autoReplyCooldownMap.get(jid) || 0;
    if (Date.now() - lastRepliedAt < AUTO_REPLY_COOLDOWN_MS) {
        return;
    }

    const existing = autoReplyDebounceMap.get(jid);
    if (existing) {
        clearTimeout(existing.timer);
        if (cleanText) existing.texts.push(cleanText);
        if (mediaPath) existing.mediaPath = mediaPath;
    } else {
        autoReplyDebounceMap.set(jid, {
            senderName,
            isGroup,
            groupSubject,
            texts: cleanText ? [cleanText] : [],
            mediaPath,
            timer: null
        });
    }

    const entry = autoReplyDebounceMap.get(jid);
    entry.timer = setTimeout(async () => {
        autoReplyDebounceMap.delete(jid);
        if (!autoReplyEnabled) return;
        const combinedText = entry.texts.join(' | ');
        if (isScamOrCommercialOffer(combinedText, entry.senderName, entry.isGroup)) {
            broadcast({ type: 'auto_reply_log', status: 'skipped', sender: entry.senderName, reason: 'Terdeteksi penawaran / penipuan' });
            return;
        }
        try {
            const reply = await generateSmartAutoReply({
                jid,
                senderName: entry.senderName,
                text: combinedText || '[Media]',
                isGroup: entry.isGroup,
                groupSubject: entry.groupSubject,
                mediaPath: entry.mediaPath
            });
            if (!reply) {
                console.log(`🛡️ [Auto-Reply AI Gatekeeper] Skip balasan ke ${entry.senderName}`);
                broadcast({ type: 'auto_reply_log', status: 'skipped', sender: entry.senderName, reason: 'Dilewati oleh filter AI (penawaran/penipuan)' });
                return;
            }
            await sendReply(jid, reply);
            autoReplyCooldownMap.set(jid, Date.now());
            console.log(`🤖 [Auto-Reply Sent -> ${entry.senderName}]: ${reply}`);
            broadcast({ type: 'auto_reply_log', status: 'sent', sender: entry.senderName, reply });
        } catch (err) {
            console.error(`❌ [Auto-Reply Error -> ${entry.senderName}]:`, err.message);
        }
    }, AUTO_REPLY_DEBOUNCE_MS);
}



// 2. Balas Otomatis Cerdas & Natural (Powered by Antigravity Brain + Vision)

async function handleAutoReplyMessage(senderName, jid, text, mediaPath = null, isNativeBanner = false) {

    if (jid.endsWith("@g.us") && isNativeBanner) {

        speakDaniel("Direct auto-reply to groups from banner is disabled for safety, sir.");

        return { replyText: "Auto-reply banner ke grup dinonaktifkan, gunakan PWA jika ingin membalas ke grup.", audioUrl: null };

    }

    console.log(`🤖 [Auto-Reply for ${senderName}]: "${text}" (Media: ${mediaPath || 'none'})`);

    if (isNativeBanner) speakDaniel(`Formulating intelligent reply for ${senderName}, sir.`);



    const replyText = await askAntigravityBrain(senderName, text, mediaPath);

    await sendReply(jid, replyText);



    if (isNativeBanner) {

        speakDaniel(`I have dispatched the reply to ${senderName}, sir.`);

        showMacNotification(`Terkirim ke ${senderName}`, "Auto-Reply Berhasil", replyText);

    }



    const audioUrl = await speakNeuralJambrong(`Pesan ke ${senderName} sudah berhasil terkirim via WhatsApp: "${replyText}"`);

    broadcast({ type: "jarvis_response", reply: `[Auto-Reply ke ${senderName}]: ${replyText}`, audioUrl });



    return { replyText, audioUrl };

}



function formulateContextualReply(senderName, text) {

    const lower = (text || "").toLowerCase().trim();

    const isWife = /wife|istri|zurai|sayang/i.test(senderName) || /sayang|yank|beb/i.test(lower);

    const isJawa = /sida|tuku|mam|sek|madang|ngelih|orapapa|ora|yowis|suwe|dolan|kue|ngendi|ngapa/i.test(lower);

    const isSlang = /gue|lo|lu|gw|anjir|jir|bray|cuy|wkwk|bro|asik|capek|balik yuk|makan mulu|ngopi/i.test(lower) || isJawa;

    const isFormal = /bapak|ibu|pak|bu|mohon|izin|selamat|revisi|srs|dokumen|pajak|pbb|njop|project|dinas|rapat|rekan/i.test(lower);



    // ==========================================

    // 1. KELUARGA / PASANGAN (ISTRI)

    // ==========================================

    if (isWife) {

        // Tanya makan ("udah makan belum", "makan siang yuk", "udah makan?")

        if (/makan/i.test(lower)) {

            if (/belum|udah|mau makan/i.test(lower)) {

                return "Belum nih sayang, bentar lagi mau makan kok. Kamu udah makan belum sayang? Jangan telat makan yaa ❤️";

            }

            return "Iya sayang, bentar lagi aku makan yaa. Kamu juga jangan lupa makan ❤️";

        }



        // Tanya posisi / pulang / jemput

        if (/pulang|balik|jemput|dimana|posisi|kapan nyampe|otw/i.test(lower)) {

            return "Bentar lagi aku beres-beres pulang yaa sayang, nanggung dikit lagi kelar nih. Love you ❤️";

        }



        // Tanya lagi apa / ngapain

        if (/lagi apa|ngapain|sibuk/i.test(lower)) {

            return "Lagi fokus nyelesein kerjaan kantor dikit lagi nih sayang. Kenapa sayang?";

        }



        // Curhat capek / lemes / sakit

        if (/capek|lelah|pusing|sakit|lemes|ngantuk/i.test(lower)) {

            return "Istirahat dulu yaa sayang, jangan diporsir. Nanti kabarin aku ya ❤️";

        }



        // Bersih-bersih / mandi

        if (/mandi|bersih/i.test(lower)) {

            return "Iya sayang, bersih-bersih dulu yaa biar seger.";

        }



        return "Iya sayang, sebentar yaa ❤️";

    }



    // ==========================================

    // 2. DIALEK JAWA / BANYUMASAN (LAN, TEMEN DEKAT)

    // ==========================================

    if (isJawa) {

        if (/tuku mam|madang|ngelih/i.test(lower)) {

            return "Yowis madang sek gass, nitip sisan ya wkwk.";

        }

        if (/dolan|ngopi|metu/i.test(lower)) {

            return "Kuy lah gass, nanggung sithik maning rampung kiye.";

        }

        if (/sida/i.test(lower)) {

            return "Sidaa lah gass, aja suwe-suwe ya.";

        }

        return "Yowis siap, sedela maning ya.";

    }



    // ==========================================

    // 3. TONGKRONGAN / TEMEN AKRAB (LU-GUE, SANTAI)

    // ==========================================

    if (isSlang) {

        // Ajakan ngopi / pilihan

        if (/ngopi|kopken|jago|kopi/i.test(lower)) {

            if (/kopken|jago/i.test(lower)) return "Jago aja gas, lu yang bayar ya wkwk.";

            return "Kuy ngopi, nanggung dikit lagi kelar nih.";

        }



        // Sindiran kerjaan / makan

        if (/makan mulu|makan terus|kerja dong/i.test(lower)) {

            return "Sabar elah, ini sambil ngerjain kok wkwk.";

        }



        // Curhat capek / ajakan cabut

        if (/balik|pulang|cabut|capek/i.test(lower)) {

            return "Sabar elah anjir, dikit lagi gue cabut kok.";

        }



        // Diskusi / politik / berita

        if (/gibran|politik|pemilu|berita|gimana menurut/i.test(lower)) {

            return "Wah gila sih, makin ga jelas aja drama politiknya wkwk.";

        }



        return "Sabar elah, nanggung dikit lagi nih.";

    }



    // ==========================================

    // 4. FORMAL / KANTOR / REKAN KERJA DINAS

    // ==========================================

    if (isFormal) {

        if (/srs|dokumen|file|laporan|data/i.test(lower)) {

            return "Baik, segera saya siapkan dan kirimkan dokumennya ya.";

        }

        if (/rapat|meeting|zoom|jadwal/i.test(lower)) {

            return "Baik, saya siap bergabung sesuai jadwal.";

        }

        if (/pajak|pbb|njop|sistem/i.test(lower)) {

            return "Baik, sedang kami koordinasikan dan telusuri datanya.";

        }

        return "Baik, siap dicatat dan segera kami tindaklanjuti.";

    }



    // ==========================================

    // 5. UMUM / DEFAULT

    // ==========================================

    if (/ngopi/i.test(lower)) return "Yuk gas, bentar lagi ya.";

    if (/makan/i.test(lower)) return "Bentar ya, lagi nanggung dikit.";

    return "Siap, sebentar ya.";

}



function showMacNotification(title, subtitle, message) {

    if (process.platform !== 'darwin') return;

    const cleanTitle = (title || 'Jambrong').replace(/["\\]/g, ' ');

    const cleanSub = (subtitle || '').replace(/["\\]/g, ' ');

    const cleanMsg = (message || '').replace(/["\\]/g, ' ');



    const script = `display notification "${cleanMsg}" with title "${cleanTitle}" subtitle "${cleanSub}" sound name "Glass"`;

    execFile('osascript', ['-e', script], (err) => {

        if (err) console.error('[Mac Notification Error]:', err.message);

    });

}



// Broadcast to HUD clients

function broadcast(data) {

    const payload = JSON.stringify(data);

    wss.clients.forEach(client => {

        if (client.readyState === 1) {

            client.send(payload);

        }

    });

}



// Read Battery (Windows & Mac Native)

function getBatteryStatus() {

    return new Promise((resolve) => {

        if (process.platform === 'win32') {

            const psCmd = `(Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1 EstimatedChargeRemaining, BatteryStatus) | ConvertTo-Json`;

            exec(`powershell -NoProfile -Command "${psCmd}"`, (err, stdout) => {

                if (err || !stdout) return resolve(null);

                try {

                    const data = JSON.parse(stdout.trim());

                    resolve({

                        percent: data.EstimatedChargeRemaining,

                        isCharging: (data.BatteryStatus === 2 || data.BatteryStatus === 6 || data.BatteryStatus === 7 || data.BatteryStatus === 3)

                    });

                } catch(e) { resolve(null); }

            });

            return;

        }

        exec('pmset -g batt', (err, stdout) => {

            if (err || !stdout) return resolve(null);

            const matchPercent = stdout.match(/(\d+)%/);

            const percent = matchPercent ? matchPercent[1] : null;

            const isCharging = stdout.includes('charging') && !stdout.includes('discharging');

            resolve({ percent, isCharging });

        });

    });

}



// Auto-clean temporary WhatsApp media (FIFO Rolling Cache: keep max 20 files, delete > 30 mins)

function cleanOldMedia(mediaDir) {

    try {

        if (!fs.existsSync(mediaDir)) return;

        const files = fs.readdirSync(mediaDir);

        const now = Date.now();

        const fileStats = files.map(f => {

            const fullPath = path.join(mediaDir, f);

            try {

                return { fullPath, mtime: fs.statSync(fullPath).mtimeMs };

            } catch { return null; }

        }).filter(Boolean);



        for (const item of fileStats) {

            if (now - item.mtime > 30 * 60 * 1000) { // older than 30 mins

                try { fs.unlinkSync(item.fullPath); } catch {}

            }

        }



        if (fileStats.length > 20) {

            fileStats.sort((a, b) => a.mtime - b.mtime);

            const toDelete = fileStats.slice(0, fileStats.length - 20);

            for (const item of toDelete) {

                try { fs.unlinkSync(item.fullPath); } catch {}

            }

        }

    } catch (e) {

        // Silently ignore cleanup errors

    }

}



// WhatsApp Baileys integration

async function connectToWhatsApp() {

    try {

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        let waVersion;
        try {
            const { version } = await fetchLatestWaWebVersion();
            waVersion = version;
        } catch (e) {}

        waSock = makeWASocket({
            auth: state,
            ...(waVersion ? { version: waVersion } : {}),

            logger: pino({ level: 'error' }),

            printQRInTerminal: true,

            browser: ['Jambrong Co-Pilot', 'macOS', '1.0.0'],

            markOnlineOnConnect: false,

            syncFullHistory: false

        });



        waSock.ev.on('connection.update', (update) => {

            const { connection, lastDisconnect, qr } = update;

            if (qr) {

                currentQR = qr;

                waStatus = 'Need Scan QR';

                broadcast({ type: 'qr', qr });

            }

            if (connection === 'close') {

                const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;

                waStatus = 'Disconnected';

                currentQR = null;

                broadcast({ type: 'status', status: 'Disconnected' });

                if (shouldReconnect) {

                    setTimeout(connectToWhatsApp, 3000);

                }

            } else if (connection === 'open') {

                waStatus = 'Connected';

                currentQR = null;

                console.log('✅ [WhatsApp] Connected successfully (Stealth Background Mode)!');

                waSock.sendPresenceUpdate('unavailable').catch(() => {});

                // Permanent Stealth Heartbeat: Re-assert unavailable every 45s so WhatsApp always pushes notifications to User's iPhone

                if (!global.stealthPresenceTimer) {

                    global.stealthPresenceTimer = setInterval(() => {

                        if (waSock && waStatus === 'Connected') {

                            waSock.sendPresenceUpdate('unavailable').catch(() => {});

                        }

                    }, 45000);

                }

                showMacNotification('Jambrong Co-Pilot', 'Koneksi Berhasil', 'WhatsApp Service aktif & terhubung.');

                broadcast({ type: 'status', status: 'Connected' });

                syncJoinedWhatsAppGroups().catch(() => {});

                if (currentTunnelUrl) {

                    sendDailyOrNewTunnelToUser('boot', currentTunnelUrl);

                }

            }

        });



        waSock.ev.on('creds.update', saveCreds);



        waSock.ev.on('messages.upsert', async ({ messages, type }) => {

            if (type !== 'notify') return;

            for (const msg of messages) {

                if (!msg.message) continue;

                const remoteJid = msg.key.remoteJid || '';



                // On-demand command from User (e.g. typing "!link" or "link" in his WA chat)

                const rawCmd = (msg.message.conversation || msg.message.extendedTextMessage?.text || '').trim().toLowerCase();

                if ((msg.key.fromMe || remoteJid.includes(MY_PHONE_NUMBER) || remoteJid.includes('274847976443954')) && 

                    (rawCmd === '!link' || rawCmd === 'link' || rawCmd === 'pwa' || rawCmd === '!pwa' || rawCmd === 'minta link')) {

                    console.log('📲 [WhatsApp Command]: User requested PWA link via WA');

                    sendDailyOrNewTunnelToUser('on_demand');

                    continue;

                }



                if (msg.key.fromMe) {
                    const selfDoc = msg.message?.documentMessage || msg.message?.documentWithUserionMessage?.message?.documentMessage;
                    const selfVideo = msg.message?.videoMessage;
                    if (selfVideo) {
                        (async () => {
                            try {
                                const fileLen = Number(selfVideo.fileLength || 0);
                                if (fileLen > 65 * 1024 * 1024) {
                                    console.warn(`⚠️ [Self Video Skipped >65MB]: ${fileLen} bytes`);
                                    return;
                                }
                                const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: waSock?.updateMediaMessage });
                                if (buffer && buffer.length > 0) {
                                    const waMediaDir = path.join(__dirname, 'wa_media');
                                    if (!fs.existsSync(waMediaDir)) fs.mkdirSync(waMediaDir, { recursive: true });
                                    const filePath = path.join(waMediaDir, `wa_self_vid_${Date.now()}_${Math.random().toString(36).substr(2, 5)}.mp4`);
                                    await fs.promises.writeFile(filePath, buffer);
                                    console.log(`🎬 [User Self Video Saved]: ${filePath} (${buffer.length} bytes)`);
                                    const targetName = resolveContactName(remoteJid, remoteJid, '');
                                    memoryDb.logWaMessage({ jid: remoteJid, senderName: targetName, isGroup: remoteJid.endsWith('@g.us'), fromMe: true, text: selfVideo.caption || '[Video Terlampir]', mediaPath: filePath });
                                }
                            } catch (e) {
                                console.error('Self video download error:', e.message);
                            }
                        })();
                    }
                    if (selfDoc) {
                        (async () => {
                            try {
                                const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                                if (buffer && buffer.length > 0) {
                                    const fileName = selfDoc.fileName || 'dokumen.pdf';
                                    const waMediaDir = path.join(__dirname, 'wa_media');
                                    if (!fs.existsSync(waMediaDir)) fs.mkdirSync(waMediaDir, { recursive: true });
                                    const filePath = path.join(waMediaDir, `wa_self_${Date.now()}_${fileName}`);
                                    await fs.promises.writeFile(filePath, buffer);
                                    console.log(`📦 [User Self Document Saved]: ${filePath} (${buffer.length} bytes)`);
                                    if (path.extname(fileName).toLowerCase() === '.pdf') {
                                        console.log(`📑 [Auto-Ingesting Self Sent PDF]: ${fileName}...`);
                                        execFile('python', [path.join(__dirname, 'ingest_pdf.py'), filePath, fileName], (err, stdout) => {
                                            if (err) console.error('❌ [Self PDF Ingest Error]:', err.message);
                                            else console.log('✅ [Self PDF Ingest Success]:', (stdout || '').trim());
                                        });
                                    }
                                }
                            } catch (e) {
                                console.error('Self doc download error:', e.message);
                            }
                        })();
                    }

                    const outText = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || '';

                    const isSelfNotif = outText.startsWith('⚡ *[JAMBRONG') || outText.startsWith('🌅 *[SELAMAT PAGI') || outText.startsWith('🚀 *[JAMBRONG') || outText.startsWith('🦾 *[LINK PWA') || outText.startsWith('Halo sayang! Ini link Remote Smart TV') || outText.startsWith('🤖 ');

                    const isSelfChatJid = remoteJid && (remoteJid.includes(MY_PHONE_NUMBER) || remoteJid.includes('274847976443954'));

                    if (outText && !isSelfNotif && remoteJid && !remoteJid.endsWith('@broadcast') && remoteJid !== 'status@broadcast') {

                        try {

                            const targetName = resolveContactName(remoteJid, remoteJid, '');

                            memoryDb.logWaMessage({ jid: remoteJid, senderName: targetName, isGroup: remoteJid.endsWith('@g.us'), fromMe: true, text: outText });

                        } catch (e) {}

                    }

                    // WA Self-Chat Bridge: User chats directly with Jambrong from his own WhatsApp!
                    if (isSelfChatJid && !isSelfNotif && !sentSelfChatIds.has(msg.key.id)) {
                        const trimmedCmd = outText.trim();
                        const lowerCmd = trimmedCmd.toLowerCase();

                        if (lowerCmd === '!engine opencode' || lowerCmd === '!engine deepseek' || lowerCmd === '!engine antigravity') {
                            activeAiEngine = lowerCmd.replace('!engine ', '').trim();
                            if (activeAiEngine === 'opencode') ensureOpenCodeServer();
                            broadcast({ type: 'engine_status', engine: activeAiEngine });
                            waSock.sendMessage(remoteJid, { text: `🤖 Engine AI dipindah ke *${activeAiEngine.toUpperCase()}*.` })
                                .then(sent => trackSentSelfChatId(sent?.key?.id)).catch(() => {});
                        } else if (lowerCmd.startsWith('!tunnel ')) {
                            const prov = lowerCmd.replace('!tunnel ', '').trim();
                            if (prov === 'restart') {
                                startTunnel(activeTunnelProvider);
                                waSock.sendMessage(remoteJid, { text: `🤖 Tunnel *${activeTunnelProvider}* lagi di-restart User, tunggu link baru ya...` })
                                    .then(sent => trackSentSelfChatId(sent?.key?.id)).catch(() => {});
                            } else if (['cloudflare', 'pinggy', 'localhost.run'].includes(prov)) {
                                startTunnel(prov);
                                waSock.sendMessage(remoteJid, { text: `🤖 Switching tunnel ke *${prov}*...` })
                                    .then(sent => trackSentSelfChatId(sent?.key?.id)).catch(() => {});
                            }
                        } else if (trimmedCmd || msg.message.imageMessage) {
                            (async () => {
                                try {
                                    let selfImgPath = null;
                                    if (msg.message.imageMessage) {
                                        const mediaDir = path.join(os.tmpdir(), 'jarvis_media');
                                        if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });
                                        const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: waSock.updateMediaMessage });
                                        selfImgPath = path.join(mediaDir, `wa_self_${Date.now()}.jpg`);
                                        fs.writeFileSync(selfImgPath, buffer);
                                    }
                                    const promptForSelf = trimmedCmd || 'Lihat gambar yang baru gw kirim ini dan jelaskan isinya dengan ringkas.';

                                    // Task berat dari WA -> antrean, biar gak nunggu lama di HP (worker yang kerjain)
                                    if (!selfImgPath && isHeavyTaskPrompt(promptForSelf)) {
                                        const cleanGoal = promptForSelf.replace(/^\/(?:task|berat)\s*/i, '').trim();
                                        const taskId = taskRunner.addTask(cleanGoal.slice(0, 90) || 'Task berat', cleanGoal, 7);
                                        const sentMsg = await waSock.sendMessage(remoteJid, {
                                            text: `📦 Masuk antrean task berat *#${taskId}*, User. Dikerjain worker OpenCode di sesi kerja terpisah — hasilnya gue push ke sini + PWA kalau udah kelar.`
                                        });
                                        trackSentSelfChatId(sentMsg?.key?.id);
                                        return;
                                    }

                                    const result = await askJambrongDirect(promptForSelf, null, selfImgPath, { source: 'wa_self' });
                                    if (result && result.reply) {
                                        const sentMsg = await waSock.sendMessage(remoteJid, { text: `🤖 ${result.reply}` });
                                        trackSentSelfChatId(sentMsg?.key?.id);
                                    }
                                } catch (e) {
                                    console.error('❌ [WA Self-Chat Error]:', e.message);
                                }
                            })();
                        }
                    }

                }



                if (!msg.key.fromMe) {



                    // 1. STRICT FILTER: Ignore WhatsApp Status (Stories), Newsletters/Channels, and Broadcast Lists

                    if (

                        remoteJid === 'status@broadcast' ||

                        remoteJid.endsWith('@broadcast') ||

                        remoteJid.endsWith('@newsletter')

                    ) {

                        // Skip story updates or channel posts silently

                        continue;

                    }



                    // 2. TIMELINESS FILTER: Ignore messages older than 2 minutes (offline sync / backlog)

                    const msgTimeEpoch = typeof msg.messageTimestamp === 'number' 

                        ? msg.messageTimestamp 

                        : (msg.messageTimestamp?.low || 0);

                    const nowEpoch = Math.floor(Date.now() / 1000);

                    if (msgTimeEpoch && (nowEpoch - msgTimeEpoch > 120)) {

                        // Skip old message sync silently

                        continue;

                    }



                    const isGroup = remoteJid.endsWith('@g.us');

                    const participant = msg.key.participant || msg.participant || '';



                    // Resolve contact full name from Mac SQLite database

                    const resolvedName = resolveContactName(remoteJid, participant, msg.pushName);

                    let text = msg.message.conversation || 

                               msg.message.extendedTextMessage?.text || 

                               msg.message.imageMessage?.caption || '';



                    // ==========================================

                    // MULTIMODAL MEDIA ENGINE (IMAGE & STICKER DOWNLOAD)

                    // ==========================================

                    let mediaPath = null;

                    const isImage = Boolean(msg.message?.imageMessage);

                    const isSticker = Boolean(msg.message?.stickerMessage);

                    const isAudio = Boolean(msg.message?.audioMessage);

                    const isVideo = Boolean(msg.message?.videoMessage);

                    const docMsg = msg.message?.documentMessage || msg.message?.documentWithUserionMessage?.message?.documentMessage;

                    const isDocument = Boolean(docMsg);



                    if (isImage || isSticker || isAudio || isDocument || isVideo) {

                        if (!text) {

                            text = isAudio ? '[Voice Note / Pesan Suara]' : (isSticker ? '[Stiker WhatsApp]' : (isVideo ? '[Video Terlampir]' : '[Foto/Gambar Terlampir]'));

                        }

                        try {

                            const vidLen = isVideo ? Number(msg.message?.videoMessage?.fileLength || 0) : 0;
                            if (isVideo && vidLen > 65 * 1024 * 1024) {
                                console.warn(`⚠️ [WA Video Skipped >65MB]: ${vidLen} bytes`);
                            } else {
                            const buffer = await downloadMediaMessage(

                                msg,

                                'buffer',

                                {},

                                {

                                    logger: pino({ level: 'error' }),

                                    reuploadRequest: waSock?.updateMediaMessage

                                }

                            );

                            if (buffer && buffer.length > 0) {

                                const waMediaDir = path.join(__dirname, 'wa_media');

                                if (!fs.existsSync(waMediaDir)) fs.mkdirSync(waMediaDir, { recursive: true });

                                let ext = isAudio ? 'ogg' : (isSticker ? 'webp' : (isVideo ? 'mp4' : 'jpg'));

                                if (isDocument) {

                                    const parsedExt = path.extname(docMsg?.fileName || '').replace('.', '').toLowerCase() || 'pdf';

                                    ext = parsedExt;

                                }

                                mediaPath = path.join(waMediaDir, `wa_${isAudio ? 'vn' : (isSticker ? 'stk' : (isDocument ? 'doc' : (isVideo ? 'vid' : 'img')))}_${Date.now()}_${Math.random().toString(36).substr(2, 5)}.${ext}`);

                                await fs.promises.writeFile(mediaPath, buffer);

                                if (isDocument && ext === 'pdf') {

                                    const docTitle = docMsg?.fileName || 'Dokumen WhatsApp';

                                    console.log(`📑 [Auto-Ingesting PDF into Memory]: ${docTitle}...`);

                                    execFile('python', [path.join(__dirname, 'ingest_pdf.py'), mediaPath, docTitle], (pErr, pStdout) => {

                                        if (pErr) console.error('❌ [PDF Ingest Error]:', pErr.message);

                                        else console.log('✅ [PDF Ingest Success]:', (pStdout || '').trim());

                                    });

                                }

                                console.log(`📦 [Media Saved Permanently for ${resolvedName}]: ${mediaPath} (${buffer.length} bytes)`);

                            }

                            }

                        } catch (mediaErr) {

                            console.error(`❌ [Media Download Error]:`, mediaErr.message);

                        }

                    }



                    if (text || mediaPath) {

                        const timeStr = new Date().toLocaleTimeString();

                        console.log(`📩 [WA ${isGroup ? 'GROUP' : 'DM'} from ${resolvedName} (${msg.pushName || ''})]: ${text}`);



                        // Check if message content is urgent

                        const isUrgent = /\b(urgent|penting|darurat|emergency|asap|segera)\b/i.test(text);



                        // Check if user is tagged or quoted/replied in group
                        const msgContextInfo = msg.message?.extendedTextMessage?.contextInfo
                            || msg.message?.imageMessage?.contextInfo
                            || msg.message?.videoMessage?.contextInfo
                            || msg.message?.documentMessage?.contextInfo
                            || msg.message?.audioMessage?.contextInfo
                            || null;

                        const mentionedJids = msgContextInfo?.mentionedJid || [];
                        const quotedParticipant = String(msgContextInfo?.participant || '');
                        const isQuotedMe = isGroup && !!quotedParticipant && (
                            (MY_PHONE_NUMBER && quotedParticipant.includes(MY_PHONE_NUMBER)) ||
                            (MY_LID && quotedParticipant.includes(MY_LID))
                        );

                        const isTagged = isGroup && (
                            mentionedJids.some(j => (MY_PHONE_NUMBER && j.includes(MY_PHONE_NUMBER)) || (MY_LID && j.includes(MY_LID))) ||
                            (MY_PHONE_NUMBER && text.includes(`@${MY_PHONE_NUMBER}`)) ||
                            isQuotedMe
                        );



                        if (!isGroup) {

                            // --- REAL PRIVATE CHAT (DM) ---

                            lastPrivateMessage = {

                                sender: resolvedName,

                                pushName: msg.pushName,

                                jid: remoteJid,

                                text,

                                mediaPath,

                                time: timeStr

                            };

                            recentPrivateSenders.set(resolvedName.toLowerCase(), lastPrivateMessage);

                            if (msg.pushName) {

                                recentPrivateSenders.set(msg.pushName.toLowerCase(), lastPrivateMessage);

                            }

                            try {

                                const waRowId = memoryDb.logWaMessage({ jid: remoteJid, senderName: resolvedName, isGroup: false, fromMe: false, text, mediaPath });

                                if (isImage && mediaPath && waRowId) {

                                    analyzeWaImageInBackground(waRowId, resolvedName, text, mediaPath);

                                } else if (isAudio && mediaPath && waRowId) {

                                    analyzeWaAudioInBackground(waRowId, resolvedName, mediaPath);

                                }

                            } catch (e) {}



                            // Interactive Banner Notification with [Rangkumkan] & [Balas Otomatis]

                            showBannerWithActions(

                                resolvedName,

                                isImage ? "📸 Foto WhatsApp Masuk" : (isUrgent ? "⚠️ URGENT - Pesan Pribadi WhatsApp" : "Pesan Pribadi WhatsApp"),

                                text,

                                remoteJid,

                                mediaPath

                            );



                            // Classic British Voice Notification on MacBook Laptop Speaker

                            let voiceNoticeMac = isImage

                                ? `Sir, you have received a new photograph from ${resolvedName}.`

                                : `Sir, you have a new message from ${resolvedName}.`;

                            if (isUrgent) {

                                voiceNoticeMac += ' This is urgent, sir.';

                            }

                            speakDaniel(voiceNoticeMac);



                        } else {

                            // --- GROUP CHAT ---

                            const groupSubject = joinedGroupsByJid.get(remoteJid.toLowerCase())?.subject || '';

                            const groupSenderDisplay = groupSubject ? `${resolvedName} [${groupSubject}]` : resolvedName;

                            lastGroupMessage = {

                                sender: groupSenderDisplay,

                                pushName: msg.pushName,

                                groupJid: remoteJid,

                                groupSubject,

                                text,

                                time: timeStr

                            };

                            try {

                                const waRowId = memoryDb.logWaMessage({ jid: remoteJid, senderName: groupSenderDisplay, isGroup: true, fromMe: false, text, mediaPath });

                                if (isImage && mediaPath && waRowId) {

                                    analyzeWaImageInBackground(waRowId, groupSenderDisplay, text, mediaPath);

                                } else if (isAudio && mediaPath && waRowId) {

                                    analyzeWaAudioInBackground(waRowId, groupSenderDisplay, mediaPath);

                                }

                            } catch (e) {}



                            // Banner Notification

                            showMacNotification(

                                isTagged ? `[Tagged] ${resolvedName}` : `[Grup] ${resolvedName}`,

                                isTagged ? '⚠️ Anda di-tag di Grup WhatsApp' : 'Pesan Grup WhatsApp',

                                text

                            );



                            // Notifikasi Suara Grup jika Di-tag

                            if (isTagged) {

                                const voiceNoticeMac = `Sir, you were tagged by ${resolvedName} in group. This is urgent, sir.`;

                                speakDaniel(voiceNoticeMac);

                                showBannerWithActions(

                                    `[Tagged] ${resolvedName}`,

                                    "⚠️ Anda di-tag di Grup WhatsApp",

                                    text,

                                    remoteJid

                                );

                            }

                        }



                        // Broadcast to HUD UI & iPhone PWA

                        broadcast({

                            type: 'wa_incoming',

                            isGroup,

                            isTagged,

                            isUrgent,

                            isImage: Boolean(isImage),

                            isAudio: Boolean(isAudio),

                            mediaUrl: mediaPath ? `/wa_media/${path.basename(mediaPath)}` : null,

                            sender: resolvedName,

                            pushName: msg.pushName,

                            jid: remoteJid,

                            text: text,

                            voiceNoticeBritish: isAudio

                                ? `Sir, you have received a voice note from ${resolvedName}.`

                                : (isImage 

                                    ? `Sir, you have received a new photograph from ${resolvedName}.`

                                    : `Sir, you have a new message from ${resolvedName}.`),

                            time: timeStr

                        });

                        scheduleSmartAutoReply({
                            jid: remoteJid,
                            senderName: isGroup ? `${resolvedName} [${joinedGroupsByJid.get(remoteJid.toLowerCase())?.subject || ''}]` : resolvedName,
                            text,
                            isGroup,
                            groupSubject: isGroup ? (joinedGroupsByJid.get(remoteJid.toLowerCase())?.subject || '') : '',
                            isTagged,
                            mentionedJids,
                            mediaPath
                        });

                    }

                }

            }

        });



    } catch (err) {

        console.error('[WhatsApp Init Error]:', err);

        waStatus = 'Error';

        broadcast({ type: 'status', status: 'Error' });

    }

}



// LLM Brain: Powered by Antigravity Engine (Zero API Key, 100% Antigravity Brain)

async function askGeminiJarvis(userPrompt, telemetryContext) {

    return new Promise((resolve) => {

        const personaPrompt = `You are Jambrong, the personal AI Engineering Partner and Co-Pilot for User (panggil dia User atau Boss).

Context:

- Current Time: ${telemetryContext.time}

- Battery: ${telemetryContext.battery}

- Free RAM: ${telemetryContext.ram}

- WhatsApp Status: ${waStatus}

- Latest Private Message: ${lastPrivateMessage ? `From ${lastPrivateMessage.sender}: "${lastPrivateMessage.text}"` : 'None'}



User prompt from User: "${userPrompt}"



Rules:

1. Jika User bertanya/berbicara santai dalam bahasa Indonesia, jawab dengan gaya Jambrong yang santai, akrab (lu-gue), to-the-point, dan asik.

2. Jika diminta status sistem atau berbicara bahasa Inggris, jawab dengan gaya sophisticated British butler concierge.

3. Jawaban ringkas padat maksimal 1-2 kalimat untuk didengarkan via audio.

4. HANYA teks jawaban tanpa tanda kutip.`;



        queryAntigravityEngine(personaPrompt, { model: 'flash_lite', timeoutMs: 20000 }).then((reply) => {

            resolve(reply || "Siap User, Jambrong selalu standby!");

        });

    });

}



// Parse voice reply command

function parseReplyCommand(text) {

    const clean = text.trim();



    // Match "balas ke <target> (bilang) <pesan>" or "balas <target> <pesan>"

    const matchWithTarget = clean.match(/^(?:balas|kirim wa|reply)(?:\s+ke)?\s+([a-zA-Z0-9_]+)(?:\s+(?:bilang|katakan))?\s+(.+)$/i);

    if (matchWithTarget) {

        const potentialTarget = matchWithTarget[1].toLowerCase();

        if (['saja', 'aja', 'dong', 'langsung'].includes(potentialTarget)) {

            return { targetName: null, content: matchWithTarget[2].trim() };

        }

        return { targetName: potentialTarget, content: matchWithTarget[2].trim() };

    }



    // Match simple "balas (saja/aja) : <pesan>"

    const matchSimple = clean.match(/^(?:balas|kirim wa|reply)(?:\s+(?:saja|aja|dong))?\s*[:\-]?\s*(.+)$/i);

    if (matchSimple) {

        return { targetName: null, content: matchSimple[1].trim() };

    }



    return null;

}



// Process commands with real Gemini AI Brain & Safe WhatsApp routing

async function handleVoiceCommand(rawText) {

    const text = rawText.trim();

    if (!text || text.length < 3) return;



    console.log(`🎤 [Voice Input]: "${text}"`);

    broadcast({ type: 'voice_log', user: text });



    const lower = text.toLowerCase();



    // 1. Direct WhatsApp reply action

    if (lower.startsWith('balas') || lower.startsWith('reply') || lower.startsWith('kirim wa')) {

        const parsed = parseReplyCommand(text);

        if (!parsed || !parsed.content) {

            speakDaniel("Please specify the reply message, sir.");

            return;

        }



        let targetJid = null;

        let targetDisplayName = null;



        if (parsed.targetName) {

            const resolved = resolveWaTarget(parsed.targetName);

            if (resolved) {

                targetJid = resolved.jid;

                targetDisplayName = resolved.displayName;

            }



            if (!targetJid) {

                speakDaniel(`I could not find contact or group ${parsed.targetName} in your address book, sir.`);

                console.warn(`[Target Not Found]: ${parsed.targetName}`);

                return;

            }

        } else {

            // No target specified -> Fallback strictly to last private message (NEVER to unnamed group!)

            if (!lastPrivateMessage) {

                speakDaniel("There are no pending private messages to reply to, sir.");

                return;

            }

            targetJid = lastPrivateMessage.jid;

            targetDisplayName = lastPrivateMessage.sender;

        }



        await sendReply(targetJid, parsed.content);

        const confirmation = `Reply dispatched to ${targetDisplayName}, sir.`;

        speakDaniel(confirmation);

        broadcast({ type: 'jarvis_response', reply: confirmation });

        return;

    }



    // 2. Query Gemini AI Brain with live Telemetry context

    const batt = await getBatteryStatus();

    const batteryStr = batt && batt.percent ? `${batt.percent}% (${batt.isCharging ? 'charging' : 'discharging'})` : 'unknown';

    const freeRamStr = `${(os.freemem() / (1024 ** 3)).toFixed(1)} GB`;

    const timeStr = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });



    const telemetryContext = {

        battery: batteryStr,

        ram: freeRamStr,

        time: timeStr

    };



    const jarvisReply = await askGeminiJarvis(text, telemetryContext);

    console.log(`🤖 [JARVIS Reply]: "${jarvisReply}"`);

    speakDaniel(jarvisReply);

    broadcast({ type: 'jarvis_response', reply: jarvisReply });

}



async function analyzeWaImageInBackground(waRowId, senderName, captionText, mediaPath) {

    try {

        if (!mediaPath || !fs.existsSync(mediaPath)) return;

        const prompt = `Lihat gambar WhatsApp ini pakai read_file di path "${mediaPath}".

Pengirim: ${senderName}

Userion/Pesan: "${captionText || '-'}"



Jelaskan isi gambar ini secara ringkas dan akurat dalam 1-2 kalimat Bahasa Indonesia (misal: jika foto orang/benda/makanan jelaskan objeknya; jika screenshot error/code sebutkan pesan error, nama file/baris, atau inti error-nya). Output HANYA deskripsinya tanpa basa-basi.`;



        const summary = process.env.GEMINI_API_KEY
            ? await aiEngine.describeImageWithGeminiVision(mediaPath, `Pengirim: ${senderName}. Userion: ${captionText || '-'}`)
            : await queryAntigravityEngine(prompt, { model: 'flash_lite', timeoutMs: 35000, useTools: false });

        if (summary && summary.trim()) {

            memoryDb.updateWaImageSummary(waRowId, summary.trim());

            console.log(`👁️ [WA Vision Indexed for ${senderName}]: ${summary.trim()}`);

        }

    } catch (e) {

        console.warn('[WA Vision Background Error]:', e.message);

    }

}



async function sendReply(jid, text) {

    if (waSock && waStatus === 'Connected') {

        await waSock.sendMessage(jid, { text });

        console.log(`📤 [WA Sent to ${jid}]: ${text}`);

        try {

            const targetName = resolveContactName(jid, jid, '');

            memoryDb.logWaMessage({ jid, senderName: targetName, isGroup: jid.endsWith('@g.us'), fromMe: true, text });

        } catch (e) {}

    }

}



// WebSocket Connection handling with Gatekeeper Auth

wss.on('connection', (ws, req) => {

    try {

        const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

        if (parsedUrl.pathname === '/ws-game') {
            partyGame.handleWs(ws, req, parsedUrl);
            return;
        }

        // Remote Desktop: streaming layar laptop + injeksi mouse/keyboard dari PWA
        if (parsedUrl.pathname === '/ws-remote') {
            const remoteToken = parsedUrl.searchParams.get('token');
            if (remoteToken !== AUTH_TOKEN) {
                ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized' }));
                ws.close(4001, 'Unauthorized');
                return;
            }
            const cfg = remoteDesktop.attach(ws, {
                fps: parsedUrl.searchParams.get('fps'),
                quality: parsedUrl.searchParams.get('quality'),
                scale: parsedUrl.searchParams.get('scale'),
                monitor: parsedUrl.searchParams.get('monitor')
            });
            console.log(`🖥️ [Remote Desktop] viewer terhubung (${cfg.fps}fps, q${cfg.quality}, scale ${cfg.scale})`);
            ws.on('close', () => console.log('🖥️ [Remote Desktop] viewer disconnect'));
            return;
        }

        // Jambrong Live: bridge audio dua arah ke Gemini Live API
        if (parsedUrl.pathname === '/ws-live') {
            const liveToken = parsedUrl.searchParams.get('token');
            if (liveToken !== AUTH_TOKEN) {
                ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized' }));
                ws.close(4001, 'Unauthorized');
                return;
            }
            liveVoice.attach(ws, {
                model: parsedUrl.searchParams.get('model') || undefined,
                systemInstruction: buildLivePersona,
                onClose: (reason, durationMs) => {
                    console.log(`🎙️ [Jambrong Live] sesi ditutup (${reason}) setelah ${Math.round(durationMs / 1000)}s`);
                    broadcast({ type: 'live_status', active: false, reason });
                }
            });
            broadcast({ type: 'live_status', active: true });
            return;
        }

        const token = parsedUrl.searchParams.get('token');

        if (token !== AUTH_TOKEN) {

            console.warn(`🔒 [Security Guard]: Unauthorized WebSocket attempt blocked from ${req.socket.remoteAddress}`);

            ws.send(JSON.stringify({ type: 'auth_error', message: 'Akses ditolak. PIN salah atau belum login.' }));

            ws.close(4001, 'Unauthorized');

            return;

        }

    } catch(err) {

        ws.close(4001, 'Invalid Request');

        return;

    }



    ws.send(JSON.stringify({

        type: 'init',

        status: waStatus,

        qr: currentQR,

        lastPrivateMessage: lastPrivateMessage,

        lastGroupMessage: lastGroupMessage,

        totalContacts: localContacts.length,

        isSpeaking: isJarvisSpeaking,

        autoReplyEnabled: autoReplyEnabled,

        autoReplyExcluded: autoReplyExcluded

    }));



    ws.on('message', async (message) => {

        try {

            const data = JSON.parse(message);

            if (isJarvisSpeaking) return;



            if (data.type === 'voice_command') {

                handleVoiceCommand(data.command);

            }

            if (data.type === 'send_wa') {

                if (data.jid && data.text) {

                    await sendReply(data.jid, data.text);

                }

            }

        } catch (e) {

            console.error('[WS Message Error]:', e);

        }

    });

});



// ============================================================================
// SECURE REMOTE MEMORY BRIDGE API (Cross-Laptop Sync for Antigravity Mac)
// ============================================================================
const MEMORY_TOKEN_PATH = path.join(__dirname, 'memory_api_token.txt');
function getMemoryApiToken() {
    try {
        if (fs.existsSync(MEMORY_TOKEN_PATH)) {
            return fs.readFileSync(MEMORY_TOKEN_PATH, 'utf8').trim();
        }
    } catch (e) {}
    return '';
}

function requireMemoryAuth(req, res, next) {
    const expected = getMemoryApiToken();
    if (!expected) return res.status(503).json({ error: 'Memory API token not configured' });
    const authHeader = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const queryToken = (req.query.token || '').trim();
    if (authHeader !== expected && queryToken !== expected) {
        return res.status(401).json({ error: 'Unauthorized: invalid memory token' });
    }
    next();
}

app.get('/api/memory/context', requireMemoryAuth, (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const unifiedText = memoryDb.getUnifiedContextForPrompt(q);
        const memories = memoryDb.getMemories(50);
        const debugSummaries = memoryDb.searchDebugSummaries(q, 20);
        let docs = [];
        try {
            docs = memoryDb.db.prepare(
                `SELECT doc_title, COUNT(*) AS pages, MAX(created_at) AS updated_at
                 FROM tmp_document_memory GROUP BY doc_title ORDER BY updated_at DESC`
            ).all();
        } catch (e) {}
        res.json({ ok: true, query: q, unifiedText, memories, debugSummaries, docs });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/memory/wa', requireMemoryAuth, (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const limit = Math.min(parseInt(req.query.limit || '20', 10) || 20, 100);
        const rows = memoryDb.getRecentWaMessages(limit, q || null);
        res.json({ ok: true, count: rows.length, messages: rows });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/memory/docs', requireMemoryAuth, (req, res) => {
    try {
        const title = String(req.query.title || '').trim();
        const page = parseInt(req.query.page || '0', 10) || 0;
        const q = String(req.query.q || '').trim();
        if (!title && !q) {
            const list = memoryDb.db.prepare(
                `SELECT doc_title, COUNT(*) AS pages, MAX(created_at) AS updated_at
                 FROM tmp_document_memory GROUP BY doc_title ORDER BY updated_at DESC`
            ).all();
            return res.json({ ok: true, docs: list });
        }
        if (title && page > 0) {
            const row = memoryDb.db.prepare(
                `SELECT doc_title, page_number, content FROM tmp_document_memory
                 WHERE doc_title LIKE ? AND page_number = ? LIMIT 1`
            ).get(`%${title}%`, page);
            return res.json({ ok: true, page: row || null });
        }
        const rows = memoryDb.db.prepare(
            `SELECT doc_title, page_number, substr(content, 1, 1200) AS snippet
             FROM tmp_document_memory
             WHERE (? = '' OR doc_title LIKE ?) AND (? = '' OR content LIKE ?)
             ORDER BY page_number ASC LIMIT 10`
        ).all(title, `%${title}%`, q, `%${q}%`);
        res.json({ ok: true, matches: rows });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/memory/fact', requireMemoryAuth, (req, res) => {
    try {
        const { content, category = 'cross_device', source = 'mac_antigravity' } = req.body || {};
        if (!content || !String(content).trim()) {
            return res.status(400).json({ ok: false, error: 'content is required' });
        }
        const id = memoryDb.addMemory(String(content).trim(), String(category), String(source));
        res.json({ ok: true, id, saved: String(content).trim() });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/memory/debug', requireMemoryAuth, (req, res) => {
    try {
        const { title, repo = '', category = 'debug', rootCause = '', resolution = '', sourceSender = 'Mac Antigravity' } = req.body || {};
        if (!title || !String(title).trim()) {
            return res.status(400).json({ ok: false, error: 'title is required' });
        }
        const id = memoryDb.addDebugSummary({ title: String(title).trim(), sourceSender, jid: 'mac', repo, category, rootCause, resolution });
        res.json({ ok: true, id, title: String(title).trim() });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/pwa/memory-timeline', (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const category = String(req.query.category || 'all').trim();
        const limit = Math.min(parseInt(req.query.limit || '60', 10) || 60, 120);
        const items = memoryDb.getMemoryTimeline({ q, category, limit });
        res.json({ ok: true, count: items.length, items });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/pwa/memory-timeline', (req, res) => {
    try {
        const { content, category = 'capt_note' } = req.body || {};
        if (!content || !String(content).trim()) {
            return res.status(400).json({ ok: false, error: 'content is required' });
        }
        const id = memoryDb.addMemory(String(content).trim(), String(category), 'pwa_note');
        res.json({ ok: true, id });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// ==========================================
// PROACTIVE ACTION CARDS, VAULT, PRICE SNIPER & KNOWLEDGE ENDPOINTS
// ==========================================
app.get('/api/pwa/action-cards', (req, res) => {
    try {
        const status = String(req.query.status || 'pending');
        const cards = memoryDb.getProactiveCards(status, 15);
        res.json({ ok: true, count: cards.length, cards });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/pwa/action-cards/:id/resolve', (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const status = String(req.body?.status || 'approved');
        const resolved = memoryDb.resolveProactiveCard(id, status);
        if (!resolved) return res.status(404).json({ ok: false, error: 'Card not found' });
        broadcast({ type: 'proactive_cards_updated' });
        res.json({ ok: true, card: resolved });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/pwa/proactive/run', async (req, res) => {
    try {
        const mode = req.body?.mode === 'evening' ? 'evening' : 'morning';
        const sendWa = req.body?.sendWa !== false;
        const result = await runProactiveReport(mode, { sendWa, reason: 'manual_trigger' });
        res.json(result);
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/pwa/vault', (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const items = memoryDb.searchVaultItems(q, 30);
        res.json({ ok: true, count: items.length, items });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/pwa/vault', (req, res) => {
    try {
        const { docType = 'dokumen', title, entityRef = null, amount = null, dueDate = null, rawSummary = '' } = req.body || {};
        if (!title) return res.status(400).json({ ok: false, error: 'title is required' });
        const id = memoryDb.addVaultItem({ docType, title, entityRef, amount, dueDate, rawSummary });
        res.json({ ok: true, id });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/pwa/price-watch', (req, res) => {
    try {
        const watches = memoryDb.getActivePriceWatches();
        res.json({ ok: true, count: watches.length, watches });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/pwa/price-watch', (req, res) => {
    try {
        const { label, url, targetPrice } = req.body || {};
        if (!label || !url || !targetPrice) {
            return res.status(400).json({ ok: false, error: 'label, url, and targetPrice are required' });
        }
        const id = memoryDb.addPriceWatch({ label, url, targetPrice });
        res.json({ ok: true, id });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.delete('/api/pwa/price-watch/:id', (req, res) => {
    try {
        memoryDb.deletePriceWatch(parseInt(req.params.id, 10));
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/pwa/knowledge', (req, res) => {
    try {
        const entities = memoryDb.getKnowledgeEntities(40);
        res.json({ ok: true, count: entities.length, entities });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/pwa/knowledge', (req, res) => {
    try {
        const { entityName, entityType = 'fact', relation, value } = req.body || {};
        if (!entityName || !relation || !value) {
            return res.status(400).json({ ok: false, error: 'entityName, relation, value required' });
        }
        const id = memoryDb.upsertKnowledgeEntity({ entityName, entityType, relation, value, source: 'pwa_api' });
        res.json({ ok: true, id });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/telemetry', (req, res) => {

    const freeRam = (os.freemem() / (1024 ** 3)).toFixed(2);

    const totalRam = (os.totalmem() / (1024 ** 3)).toFixed(2);

    res.json({

        platform: os.platform(),

        arch: os.arch(),

        cpuCores: os.cpus().length,

        freeRamGB: freeRam,

        totalRamGB: totalRam,

        waStatus: waStatus,

        autoReplyEnabled: autoReplyEnabled,

        autoReplyExcluded: autoReplyExcluded,

        totalContacts: localContacts.length,

        lastPrivateSender: lastPrivateMessage ? lastPrivateMessage.sender : null

    });

});

app.get('/api/wa/auto-reply', (req, res) => {
    res.json({ enabled: autoReplyEnabled, excluded: autoReplyExcluded });
});

app.post('/api/wa/auto-reply', (req, res) => {
    const nextState = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !autoReplyEnabled;
    autoReplyEnabled = nextState;
    if (!autoReplyEnabled) {
        for (const [, entry] of autoReplyDebounceMap.entries()) {
            if (entry?.timer) clearTimeout(entry.timer);
        }
        autoReplyDebounceMap.clear();
    }
    memoryDb.setSetting('wa_auto_reply_enabled', String(autoReplyEnabled));
    broadcast({ type: 'auto_reply_status', enabled: autoReplyEnabled, excluded: autoReplyExcluded });
    console.log(`🤖 [PWA Toggle] Auto-Reply WA: ${autoReplyEnabled ? 'ON' : 'OFF'}`);
    res.json({ ok: true, enabled: autoReplyEnabled, excluded: autoReplyExcluded });
});

app.post('/api/wa/auto-reply/excluded', (req, res) => {
    const { list, action, entry } = req.body || {};
    if (Array.isArray(list)) {
        const seen = new Set();
        autoReplyExcluded = list
            .map(x => String(x || '').trim())
            .filter(x => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
    } else if (action === 'add' && entry && String(entry).trim()) {
        const clean = String(entry).trim();
        if (!autoReplyExcluded.some(x => x.toLowerCase() === clean.toLowerCase())) {
            autoReplyExcluded.push(clean);
        }
    } else if (action === 'remove' && entry) {
        const needle = String(entry).trim().toLowerCase();
        autoReplyExcluded = autoReplyExcluded.filter(x => x.toLowerCase() !== needle);
    }
    memoryDb.setSetting('wa_auto_reply_excluded', JSON.stringify(autoReplyExcluded));
    broadcast({ type: 'auto_reply_status', enabled: autoReplyEnabled, excluded: autoReplyExcluded });
    res.json({ ok: true, excluded: autoReplyExcluded });
});



server.listen(PORT, () => {
    try {
        const deskdiveBridge = require('./deskdive_bridge');
        if (deskdiveBridge.isInstalled()) {
            setTimeout(() => deskdiveBridge.ensureMcp().catch(() => {}), 2500);
        }
    } catch (e) {}

    console.log(`===============================================`);

    console.log(`🦾 EVERYTHING AI CO-PILOT ONLINE`);

    console.log(`🎙️ Voice Engine  : Daniel (British Voice Assistant)`);

    console.log(`📇 Contacts Engine: SQLite Native Mac WhatsApp (476 contacts)`);

    console.log(`🔔 Notifications : Voice Alerts + Action Banners Active`);

    console.log(`🌐 HUD Interface : http://localhost:${PORT}`);

    console.log(`===============================================`);

    

    // Load local WhatsApp contacts & cached groups

    loadMacWhatsAppContacts();

    loadCachedGroups();



    // Connect to WhatsApp

    connectToWhatsApp();



    // Start Cloudflare Tunnel with Auto-Healer

    startCloudflareTunnel();

    // Only auto-start OpenCode Web GUI if active engine is explicitly opencode
    if (activeAiEngine === 'opencode') ensureOpenCodeServer();

    // Start background worker untuk task berat (OpenCode v2, sesi kerja terpisah)
    taskRunner.startWorker('jambrong_opencode', 15000);

});

