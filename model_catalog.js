// Katalog model ZephRouter + penyimpanan pilihan model aktif.
// Sumber data: probe nyata /v1/chat/completions (lihat model_probe) — hanya
// model yang benar-benar HTTP 200 yang masuk daftar. Urutan = rank: paling atas
// paling bagus, paling bawah paling jelek (tier kualitas dulu, lalu murah = untung).
const memoryDb = require('./memory_db');

const SETTING_KEY = 'active_model';
const FALLBACK_MODEL = process.env.DEEPSEEK_MODEL || 'zr/deepseek-v4.1-flash';

// tier: S+ = kelas teratas, turun sampai D. quality = angka buat sorting mentah.
const CATALOG = [
    // ===== TIER S+ (flagship reasoning paling kuat) =====
    { id: 'zr/gpt-5.6-sol-review', name: 'GPT-5.6 Sol Review', tier: 'S+', quality: 100, mult: 10, ppm: 300, pool: 'premium', owner: 'openai', note: 'Flagship + review pass. Paling kuat, paling mahal.' },
    { id: 'zr/gpt-5.6-sol', name: 'GPT-5.6 Sol', tier: 'S+', quality: 99, mult: 9, ppm: 270, pool: 'premium', owner: 'openai', note: 'Flagship reasoning OpenAI.' },

    // ===== TIER S =====
    { id: 'zr/gpt-5.6-terra-review', name: 'GPT-5.6 Terra Review', tier: 'S', quality: 95, mult: 8, ppm: 240, pool: 'premium', owner: 'openai', note: 'Terra + review pass.' },
    { id: 'zr/gpt-5.6-terra', name: 'GPT-5.6 Terra', tier: 'S', quality: 94, mult: 7, ppm: 210, pool: 'premium', owner: 'openai', note: 'Kelas flagship, sedikit di bawah Sol.' },
    { id: 'zr/gpt-6.2-sol', name: 'GPT-6.2 Sol', tier: 'S', quality: 93, mult: 6, ppm: 180, pool: 'premium', owner: 'openai', note: 'Generasi 6.2.' },
    { id: 'zr/deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro', tier: 'S', quality: 90, mult: 5, ppm: 150, pool: 'premium', owner: 'wz', note: 'DeepSeek Pro — kuat di coding/teknis.' },

    // ===== TIER A =====
    { id: 'zr/gpt-5.6-luna-review', name: 'GPT-5.6 Luna Review', tier: 'A', quality: 88, mult: 5, ppm: 150, pool: 'premium', owner: 'openai', note: 'Luna + review pass.' },
    { id: 'zr/gpt-6.1-sol', name: 'GPT-6.1 Sol', tier: 'A', quality: 87, mult: 4, ppm: 120, pool: 'premium', owner: 'openai', note: 'Generasi 6.1.' },
    { id: 'zr/gpt-reserve', name: 'GPT Reserve', tier: 'A', quality: 86, mult: 4, ppm: 120, pool: 'premium', owner: 'openai', note: 'Cadangan premium OpenAI.' },
    { id: 'cx/gpt-5.6-luna', name: 'GPT-5.6 Luna (cx)', tier: 'A', quality: 85, mult: 4, ppm: 120, pool: 'premium', owner: 'openai', note: 'Luna via pool cx.' },
    { id: 'zr/gpt-6.1-terra', name: 'GPT-6.1 Terra', tier: 'A', quality: 85, mult: 3, ppm: 90, pool: 'premium', owner: 'openai', note: 'Terra generasi 6.1.' },
    { id: 'zr/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', tier: 'A', quality: 84, mult: 4, ppm: 120, pool: 'premium', owner: 'wz', note: 'Flash build 1017 — cepat & solid.' },
    { id: 'zr/gpt-6-sol', name: 'GPT-6 Sol', tier: 'A', quality: 84, mult: 3, ppm: 90, pool: 'premium', owner: 'openai', note: 'Generasi 6 dasar.' },
    { id: 'zr/glm-5.3', name: 'GLM 5.3', tier: 'A', quality: 83, mult: 4.5, ppm: 135, pool: 'reguler', owner: 'zhipu', note: 'Model besar Zhipu, serba bisa.' },
    { id: 'zr/gpt-6-luna', name: 'GPT-6 Luna', tier: 'A', quality: 82, mult: 2, ppm: 60, pool: 'reguler', owner: 'openai', note: 'Luna generasi 6 — value bagus.' },

    // ===== TIER B =====
    { id: 'zr/codex-auto-review', name: 'Codex Auto Review', tier: 'B', quality: 78, mult: 2, ppm: 60, pool: 'premium', owner: 'cx', note: 'Khusus review kode otomatis.' },
    { id: 'cx/gpt-6-luna', name: 'GPT-6 Luna (cx)', tier: 'B', quality: 78, mult: 2, ppm: 60, pool: 'premium', owner: 'openai', note: 'Luna generasi 6 via pool cx.' },
    { id: 'zr/gpt-5.6-luna', name: 'GPT-5.6 Luna', tier: 'B', quality: 77, mult: 4, ppm: 120, pool: 'reguler', owner: 'openai', note: 'Luna generasi 5.6.' },
    { id: 'zr/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', tier: 'B', quality: 76, mult: 4, ppm: 120, pool: 'reguler', owner: 'wz', note: 'Default Jambrong sekarang. Seimbang & murah.' },
    { id: 'zr/minimax-m3', name: 'MiniMax M3', tier: 'B', quality: 75, mult: 4, ppm: 120, pool: 'reguler', owner: 'minimax', note: 'MiniMax generasi M3.' },
    { id: 'zr/minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', tier: 'B', quality: 74, mult: 4, ppm: 120, pool: 'reguler', owner: 'minimax', note: 'Flash M3.1 — cepat.' },

    // ===== TIER C =====
    { id: 'zr/qwen3.8-flash', name: 'Qwen 3.8 Flash', tier: 'C', quality: 68, mult: 3.5, ppm: 105, pool: 'reguler', owner: 'wz', note: 'Qwen flash — ringan.' },
    { id: 'zr/mimo-v2.6-flash', name: 'MiMo v2.6 Flash', tier: 'C', quality: 67, mult: 3.5, ppm: 105, pool: 'reguler', owner: 'xiaomi', note: 'Xiaomi MiMo flash.' },
    { id: 'zr/glm-5.3-flash', name: 'GLM 5.3 Flash', tier: 'C', quality: 66, mult: 3.5, ppm: 105, pool: 'reguler', owner: 'zhipu', note: 'GLM flash.' },
    { id: 'zr/deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash 0731', tier: 'C', quality: 65, mult: 3.5, ppm: 105, pool: 'reguler', owner: 'wz', note: 'Flash generasi 4.' },
    { id: 'zr/glm-4.7-flash', name: 'GLM 4.7 Flash', tier: 'C', quality: 62, mult: 3, ppm: 90, pool: 'reguler', owner: 'zhipu', note: 'GLM flash generasi lama.' },

    // ===== TIER D (paling murah / paling lemah) =====
    { id: 'zr/ergo-1.0', name: 'Ergo 1.0', tier: 'D', quality: 50, mult: 1, ppm: 30, pool: 'reguler', owner: 'amazon', note: 'Paling murah. Buat tugas sepele/klasifikasi.' }
];

const VALID_IDS = new Set(CATALOG.map(m => m.id));

// Urutan rank sudah final di array: index 0 = rank 1 (paling bagus).
function listModels() {
    return CATALOG.map((m, i) => ({ ...m, rank: i + 1 }));
}

function isValidModel(id) {
    return VALID_IDS.has(String(id || ''));
}

function getActiveModel() {
    let saved = null;
    try { saved = memoryDb.getSetting(SETTING_KEY, null); } catch (e) {}
    if (saved && isValidModel(saved)) return saved;
    return FALLBACK_MODEL;
}

function setActiveModel(id) {
    const clean = String(id || '').trim();
    if (!isValidModel(clean)) {
        return { ok: false, error: `Model "${clean}" tidak ada di katalog yang terverifikasi.` };
    }
    try { memoryDb.setSetting(SETTING_KEY, clean); } catch (e) {
        return { ok: false, error: e.message };
    }
    return { ok: true, model: clean };
}

function getActiveModelInfo() {
    const id = getActiveModel();
    const found = CATALOG.find(m => m.id === id);
    return found ? { ...found, rank: CATALOG.indexOf(found) + 1 } : { id, name: id, tier: '?', rank: 0 };
}

module.exports = { CATALOG, listModels, isValidModel, getActiveModel, setActiveModel, getActiveModelInfo, FALLBACK_MODEL, SETTING_KEY };
