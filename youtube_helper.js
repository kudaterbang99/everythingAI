const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

const FFMPEG_BIN = findExecutable('ffmpeg') || 'ffmpeg';
const FFPROBE_BIN = findExecutable('ffprobe') || 'ffprobe';
const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CHROME_PROFILE_DIR = process.env.CHROME_PROFILE_DIR || 'Default';
const READY_UPLOAD_DIR = process.env.UPLOAD_READY_DIR || path.join(os.homedir(), 'Downloads', 'siap-upload');
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|avi|m4v)$/i;

function findExecutable(name) {
    const exeName = name.endsWith('.exe') ? name : `${name}.exe`;
    const candidates = [
        path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', exeName)
    ];
    for (const c of candidates) {
        if (c && fs.existsSync(c)) return c;
    }
    try {
        const wingetRoot = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
        if (fs.existsSync(wingetRoot)) {
            for (const pkg of fs.readdirSync(wingetRoot)) {
                if (!/ffmpeg/i.test(pkg)) continue;
                const pkgDir = path.join(wingetRoot, pkg);
                const stack = [pkgDir];
                while (stack.length) {
                    const cur = stack.pop();
                    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
                        const full = path.join(cur, ent.name);
                        if (ent.isDirectory()) stack.push(full);
                        else if (ent.name.toLowerCase() === exeName.toLowerCase()) return full;
                    }
                }
            }
        }
    } catch (e) {}
    return null;
}

function execFilePromise(cmd, args, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
            if (err) return reject(new Error(stderr || err.message));
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function listReadyUploadVideos() {
    if (!fs.existsSync(READY_UPLOAD_DIR)) return [];
    try {
        return fs.readdirSync(READY_UPLOAD_DIR, { withFileTypes: true })
            .filter(e => e.isFile() && VIDEO_EXT_RE.test(e.name))
            .map(e => {
                const full = path.join(READY_UPLOAD_DIR, e.name);
                const st = fs.statSync(full);
                return { name: e.name, path: full, mtimeMs: st.mtimeMs, size: st.size };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch (e) {
        return [];
    }
}

function resolveVideoPath(inputPath = '') {
    const clean = String(inputPath || '').trim().replace(/^["']|["']$/g, '');
    const readyList = listReadyUploadVideos();

    // 1. Kosong / "latest" / "terbaru" -> otomatis ambil file terbaru di ~/Downloads/siap-upload
    if (!clean || /^(latest|terbaru|terakhir|paling\s+baru|default)$/i.test(clean)) {
        return readyList.length > 0 ? readyList[0].path : null;
    }

    // 2. Pilihan berdasarkan nomor ("nomer 1", "nomor 2", "video 1", "no.1", "1")
    const numMatch = clean.match(/^(?:(?:video|file)\s+)?(?:nom[oe]r|no\.?|ke-?|#)?\s*(\d+)$/i);
    if (numMatch) {
        const idx = parseInt(numMatch[1], 10);
        if (idx >= 1 && readyList.length > 0) {
            const padded = String(idx).padStart(2, '0');
            const byName = readyList.find(v => {
                const stem = path.basename(v.name, path.extname(v.name));
                return new RegExp(`^(?:video[\\s_-]*)?(?:0*${idx}|${padded})(?:$|[^0-9])`, 'i').test(stem);
            });
            if (byName) return byName.path;
            if (readyList[idx - 1]) return readyList[idx - 1].path;
        }
    }

    // 3. Path absolut/relatif langsung yang ada di disk
    if (fs.existsSync(clean) && fs.statSync(clean).isFile()) {
        return path.resolve(clean);
    }

    // 4. Cari nama file di "siap upload" dulu, lalu folder umum lainnya
    const baseName = path.basename(clean).toLowerCase();
    const searchDirs = [
        READY_UPLOAD_DIR,
        path.join(os.homedir(), 'Videos'),
        path.join(os.homedir(), 'Downloads'),
        path.join(os.homedir(), 'Desktop'),
        path.join(os.homedir(), 'OneDrive', 'Desktop'),
        path.join(__dirname, 'public'),
        path.join(__dirname, 'uploads')
    ];
    for (const dir of searchDirs) {
        if (!fs.existsSync(dir)) continue;
        try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            const exact = entries.find(e => e.isFile() && e.name.toLowerCase() === baseName);
            if (exact) return path.join(dir, exact.name);
            const partial = entries.find(e => e.isFile() && VIDEO_EXT_RE.test(e.name) && e.name.toLowerCase().includes(baseName));
            if (partial) return path.join(dir, partial.name);
        } catch (e) {}
    }
    return null;
}

async function getVideoDurationSec(videoPath) {
    try {
        const { stdout } = await execFilePromise(FFPROBE_BIN, [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            videoPath
        ], 10000);
        const dur = parseFloat(stdout.trim());
        return Number.isFinite(dur) && dur > 0 ? dur : 10;
    } catch (e) {
        return 10;
    }
}

async function extractKeyframes(videoPath, count = 4) {
    const duration = await getVideoDurationSec(videoPath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt_frames_'));
    const fractions = count === 4 ? [0.12, 0.35, 0.62, 0.86] : [0.2, 0.5, 0.8];
    const framePaths = [];

    for (let i = 0; i < fractions.length; i++) {
        const ts = Math.max(0.2, Math.min(Math.max(0.5, duration - 0.3), duration * fractions[i])).toFixed(2);
        const outFile = path.join(outDir, `frame_${i + 1}.jpg`);
        try {
            await execFilePromise(FFMPEG_BIN, [
                '-y',
                '-ss', String(ts),
                '-i', videoPath,
                '-frames:v', '1',
                '-vf', 'scale=960:-2',
                '-q:v', '5',
                outFile
            ], 15000);
            if (fs.existsSync(outFile)) framePaths.push(outFile);
        } catch (e) {}
    }

    return { duration: Math.round(duration), outDir, framePaths };
}

async function generateTitleAndDescription(videoPath, hint = '') {
    const { duration, outDir, framePaths } = await extractKeyframes(videoPath, 4);
    const fileName = path.basename(videoPath);
    const apiKey = process.env.DEEPSEEK_API_KEY || '';
    const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.zephrouter.com/v1').replace(/\/+$/, '');

    try {
        if (framePaths.length > 0 && apiKey) {
            const contentParts = [
                {
                    type: 'text',
                    text: [
                        `Ini ${framePaths.length} frame berurutan dari video "${fileName}" (durasi ${duration} detik).`,
                        hint ? `Konteks tambahan dari Capt: "${hint}".` : '',
                        'Analisis isi visual/teks di frame video ini dan buatkan metadata upload YouTube yang akurat & natural (jangan ngarang isi yang tidak terlihat).',
                        'Balas HANYA JSON valid tanpa markdown fence dengan format: {"title":"judul YouTube menarik max 95 karakter","description":"deskripsi/caption 2-4 kalimat sesuai isi video + 3-5 hashtag relevan"}'
                    ].filter(Boolean).join('\n')
                },
                ...framePaths.map(fp => ({
                    type: 'image_url',
                    image_url: { url: `data:image/jpeg;base64,${fs.readFileSync(fp).toString('base64')}` }
                }))
            ];

            for (const vm of [process.env.ZEPH_VISION_MODEL || 'zr/gpt-6.1-terra', 'zr/gpt-6-luna']) {
                try {
                    const res = await fetch(`${baseUrl}/chat/completions`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                        signal: AbortSignal.timeout(30000),
                        body: JSON.stringify({
                            model: vm,
                            max_tokens: 500,
                            temperature: 0.4,
                            messages: [{ role: 'user', content: contentParts }]
                        })
                    });
                    if (!res.ok) continue;
                    const data = await res.json();
                    const raw = String(data?.choices?.[0]?.message?.content || '').trim();
                    const jsonMatch = raw.match(/\{[\s\S]*\}/);
                    if (jsonMatch) {
                        const parsed = JSON.parse(jsonMatch[0]);
                        if (parsed.title && parsed.description) {
                            return {
                                ok: true,
                                model: vm,
                                duration,
                                framesAnalyzed: framePaths.length,
                                title: String(parsed.title).slice(0, 100).trim(),
                                description: String(parsed.description).trim()
                            };
                        }
                    }
                } catch (e) {}
            }
        }
    } finally {
        try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {}
    }

    const fallbackTitle = path.basename(videoPath, path.extname(videoPath)).replace(/[_-]+/g, ' ').slice(0, 95);
    return {
        ok: true,
        model: 'fallback-filename',
        duration,
        framesAnalyzed: framePaths.length,
        title: fallbackTitle,
        description: `${fallbackTitle}${hint ? ` - ${hint}` : ''}`
    };
}

function openYoutubeUploadInChromeProfile() {
    const chromePath = fs.existsSync(CHROME_EXE) ? CHROME_EXE : 'chrome';
    try {
        const child = spawn(chromePath, [
            `--profile-directory=${CHROME_PROFILE_DIR}`,
            'https://www.youtube.com/upload'
        ], { detached: true, stdio: 'ignore' });
        child.unref();
        return true;
    } catch (e) {
        return false;
    }
}

async function prepareYoutubeUpload({ videoPath = 'latest', hint = '', openChrome = true } = {}) {
    const readyList = listReadyUploadVideos();
    const resolvedPath = resolveVideoPath(videoPath);
    if (!resolvedPath) {
        const listStr = readyList.length
            ? readyList.map((v, i) => `${i + 1}. ${v.name}`).join(', ')
            : '(folder kosong)';
        return {
            ok: false,
            readyUploadDir: READY_UPLOAD_DIR,
            availableVideos: readyList.map(v => v.name),
            error: `File video tidak ditemukan untuk "${videoPath || 'latest'}". Isi folder "${READY_UPLOAD_DIR}": ${listStr}`
        };
    }

    const meta = await generateTitleAndDescription(resolvedPath, hint);
    const chromeOpened = openChrome ? openYoutubeUploadInChromeProfile() : false;

    return {
        ok: true,
        resolvedPath,
        readyUploadDir: READY_UPLOAD_DIR,
        availableVideos: readyList.slice(0, 8).map(v => v.name),
        chromeProfile: `configured Chrome profile (${CHROME_PROFILE_DIR})`,
        chromeOpened,
        uploadUrl: 'https://www.youtube.com/upload',
        durationSec: meta.duration,
        framesAnalyzed: meta.framesAnalyzed,
        visionModel: meta.model,
        suggestedTitle: meta.title,
        suggestedDescription: meta.description,
        nextStepsForDeskDive: [
            '1. Panggil deskdive_act({ action: "wait", secs: 4 }) agar youtube.com/upload selesai redirect ke YouTube Studio, lalu deskdive_observe(goal="tombol Pilih File / Select Files"). Jika masih Loading, wait(3) + deskdive_observe lagi.',
            '2. Klik tombol Pilih File / Select Files.',
            `3. Tunggu 1 detik -> deskdive_observe(goal="kotak File name dan tombol Open di dialog Windows Explorer") -> isi kotak File name dengan action="fill" (x, y kotak File name, clear_first=true, text="${resolvedPath}", press_enter=false) -> lalu LANGSUNG KLIK tombol "Open" di sebelah kanan bawah kotak File name!`,
            '4. Tunggu 3 detik -> WAJIB deskdive_observe(goal="form Details Title & Description YouTube Studio"). Jika dialog Open masih terbuka, klik lagi tombol "Open".',
            '5. Setelah form Details terlihat, isi Judul pakai action="fill" (clear_first=true, text=suggestedTitle), lalu isi Deskripsi pakai action="fill" (text=suggestedDescription).',
            '6. WAJIB scroll ke bawah di panel KIRI form Details (scroll x=0.25, y=0.55, delta=-6) -> deskdive_observe(goal="radio button Yes, it\'s made for kids di panel kiri dan tombol Next di pojok kanan bawah modal") -> JANGAN pakai Alt+Tab (kalau Chrome tidak aktif pakai focus_window text="YouTube Studio") -> KLIK radio button "Yes, it\'s made for kids" (posisinya di panel kiri x < 0.35, JANGAN klik area video preview di kanan!) -> baru klik tombol "Next" di pojok kanan bawah modal (y > 0.80) berulang kali (Video elements -> Checks -> Visibility) sampai tahap Visibility selesai.'
        ]
    };
}

module.exports = {
    resolveVideoPath,
    generateTitleAndDescription,
    openYoutubeUploadInChromeProfile,
    prepareYoutubeUpload
};
