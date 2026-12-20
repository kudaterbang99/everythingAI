const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, exec } = require('child_process');
const puppeteer = require('puppeteer-core');

const MEDIA_DIR = path.join(os.tmpdir(), 'jarvis_media');
if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });

function findBrowserExecutable() {
    const candidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    for (const p of candidates) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

/**
 * Open a URL in headless Chrome/Edge, take a fast compressed JPEG screenshot, and extract page title/text.
 */
async function openAndScreenshotUrl(rawUrl, { fullPage = false, waitMs = 1500 } = {}) {
    let url = (rawUrl || '').trim();
    if (!url) throw new Error('URL kosong');
    if (!/^https?:\/\//i.test(url)) {
        url = 'https://' + url;
    }

    const executablePath = findBrowserExecutable();
    if (!executablePath) {
        throw new Error('Chrome/Edge executable tidak ditemukan di laptop.');
    }

    const filename = `ss_web_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
    const filePath = path.join(MEDIA_DIR, filename);

    let browser = null;
    try {
        browser = await puppeteer.launch({
            executablePath,
            headless: 'new',
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
        });
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

        try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        } catch (navErr) {
            console.warn('[Puppeteer Nav Warning]:', navErr.message);
        }
        try {
            await page.waitForNetworkIdle({ idleTime: 500, timeout: 3000 });
        } catch (e) {}
        if (waitMs > 0) {
            await new Promise(r => setTimeout(r, waitMs));
        }

        await page.screenshot({
            path: filePath,
            type: 'jpeg',
            quality: 85,
            fullPage
        });

        const meta = await page.evaluate(() => ({
            title: document.title || '',
            snippet: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 400)
        }));

        return {
            url,
            filename,
            filePath,
            imageUrl: `/media/${filename}`,
            title: meta.title,
            snippet: meta.snippet
        };
    } finally {
        if (browser) {
            try { await browser.close(); } catch (e) {}
        }
    }
}

/**
 * Capture the actual Windows laptop desktop screen as a compressed JPEG using Python PIL (AMSI-safe).
 */
function captureDesktopScreenshot() {
    return new Promise((resolve, reject) => {
        const filename = `ss_desktop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
        const filePath = path.join(MEDIA_DIR, filename);
        const pyCode = `import ctypes, time
from PIL import ImageGrab
try:
    img = ImageGrab.grab(all_screens=True)
except Exception:
    try:
        ctypes.windll.user32.SendMessageW(0xFFFF, 0x0112, 0xF170, -1)
        time.sleep(0.4)
        img = ImageGrab.grab(all_screens=True)
    except Exception as e:
        raise e
img.convert('RGB').save(r'${filePath}', 'JPEG', quality=85)`;
        const pythonBin = process.platform === 'win32' ? 'python' : 'python3';

        execFile(pythonBin, ['-c', pyCode], { timeout: 15000 }, (err, stdout, stderr) => {
            if (err || !fs.existsSync(filePath)) {
                const msg = (stderr || (err ? err.message : '')).includes('screen grab failed')
                    ? 'Layar laptop sedang sleep/lid tertutup sehingga Windows mematikan render tampilan desktop.'
                    : (stderr || (err ? err.message : 'Gagal mengambil screenshot layar laptop'));
                return reject(new Error(msg));
            }
            resolve({
                filename,
                filePath,
                imageUrl: `/media/${filename}`
            });
        });
    });
}

/**
 * Open a URL or safe desktop application visibly on the laptop.
 */
function openOnLaptop(target) {
    return new Promise((resolve) => {
        const clean = (target || '').trim();
        if (!clean) return resolve(false);
        exec(`start "" "${clean.replace(/"/g, '')}"`, (err) => {
            resolve(!err);
        });
    });
}

/**
 * Windows Media and Sound Control (Play/Pause, Next, Prev, Volume Up/Down/Mute, Lock)
 */
function controlLaptopMedia(action, repeat = 1) {
    return new Promise((resolve) => {
        const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
        const keyMap = {
            play_pause: 0xB3,
            play: 0xB3,
            pause: 0xB3,
            next: 0xB0,
            prev: 0xB1,
            vol_up: 0xAF,
            vol_down: 0xAE,
            mute: 0xAD
        };
        if (action === 'lock') {
            const pyCode = 'import ctypes; ctypes.windll.user32.LockWorkStation()';
            execFile(pythonBin, ['-c', pyCode], (err) => resolve(!err));
            return;
        }
        const vk = keyMap[action];
        if (!vk) return resolve(false);
        const count = Math.min(Math.max(repeat, 1), 25);
        const pyCode = `import ctypes, time
u = ctypes.windll.user32
for _ in range(${count}):
    u.keybd_event(${vk}, 0, 0, 0)
    u.keybd_event(${vk}, 0, 2, 0)
    time.sleep(0.04)`;
        execFile(pythonBin, ['-c', pyCode], (err) => resolve(!err));
    });
}

module.exports = {
    MEDIA_DIR,
    findBrowserExecutable,
    openAndScreenshotUrl,
    captureDesktopScreenshot,
    openOnLaptop,
    controlLaptopMedia
};
