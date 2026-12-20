const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'jarvis_memory.db');
const db = new DatabaseSync(DB_PATH);

// Enable WAL mode for fast, concurrent reads/writes
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
    CREATE TABLE IF NOT EXISTS chat_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL DEFAULT 'pwa',
        sender TEXT NOT NULL,
        role TEXT NOT NULL,
        message TEXT,
        image_url TEXT,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wa_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jid TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        is_group INTEGER DEFAULT 0,
        from_me INTEGER DEFAULT 0,
        text TEXT,
        media_path TEXT,
        image_summary TEXT,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT DEFAULT 'general',
        content TEXT NOT NULL,
        source TEXT DEFAULT 'auto',
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        command_id TEXT,
        action_type TEXT,
        prompt TEXT,
        result TEXT,
        status TEXT,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS debug_summaries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        source_sender TEXT,
        jid TEXT,
        repo TEXT,
        category TEXT DEFAULT 'debug',
        root_cause TEXT,
        resolution TEXT,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_channel_id ON chat_history(channel, id);
    CREATE INDEX IF NOT EXISTS idx_wa_sender ON wa_messages(sender_name, id);
    CREATE INDEX IF NOT EXISTS idx_wa_jid_id ON wa_messages(jid, id);
    CREATE INDEX IF NOT EXISTS idx_wa_created ON wa_messages(id);
    CREATE INDEX IF NOT EXISTS idx_debug_created ON debug_summaries(id);

    CREATE TABLE IF NOT EXISTS proactive_cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_type TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        action_label TEXT DEFAULT 'Jalankan',
        action_prompt TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        meta_json TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT
    );

    CREATE TABLE IF NOT EXISTS vault_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_type TEXT NOT NULL DEFAULT 'dokumen',
        title TEXT NOT NULL,
        entity_ref TEXT,
        amount TEXT,
        due_date TEXT,
        raw_summary TEXT,
        media_path TEXT,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS price_watches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT NOT NULL,
        url TEXT NOT NULL,
        target_price INTEGER NOT NULL,
        last_price INTEGER,
        last_checked_at TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS knowledge_entities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_name TEXT NOT NULL,
        entity_type TEXT NOT NULL DEFAULT 'person_or_topic',
        relation TEXT NOT NULL,
        value TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        source TEXT DEFAULT 'dream_cycle',
        updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cards_status ON proactive_cards(status, id);
    CREATE INDEX IF NOT EXISTS idx_vault_type ON vault_items(doc_type, id);
    CREATE INDEX IF NOT EXISTS idx_kg_entity ON knowledge_entities(entity_name, valid_to);
`);

try {
    db.exec('ALTER TABLE wa_messages ADD COLUMN image_summary TEXT;');
} catch (e) {
    // Column already exists
}

function nowIso() {
    return new Date().toISOString();
}

function addChatMessage({ channel = 'pwa', sender, role, message = '', imageUrl = null }) {
    const stmt = db.prepare(
        `INSERT INTO chat_history (channel, sender, role, message, image_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
    );
    const info = stmt.run(channel, sender, role, message, imageUrl, nowIso());
    return info.lastInsertRowid;
}

function getRecentChatHistory(channel = 'pwa', limit = 40) {
    const stmt = db.prepare(
        `SELECT id, channel, sender, role, message, image_url AS imageUrl, created_at AS createdAt
         FROM chat_history
         WHERE channel = ?
         ORDER BY id DESC
         LIMIT ?`
    );
    return stmt.all(channel, limit).reverse();
}

function logWaMessage({ jid, senderName, isGroup = false, fromMe = false, text = '', mediaPath = null, imageSummary = null }) {
    const stmt = db.prepare(
        `INSERT INTO wa_messages (jid, sender_name, is_group, from_me, text, media_path, image_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const info = stmt.run(jid, senderName, isGroup ? 1 : 0, fromMe ? 1 : 0, text, mediaPath, imageSummary, nowIso());
    return info.lastInsertRowid;
}

function updateWaImageSummary(id, summary) {
    if (!id || !summary) return;
    const stmt = db.prepare(`UPDATE wa_messages SET image_summary = ? WHERE id = ?`);
    stmt.run(summary.trim(), id);
}

function getRecentWaMessages(limit = 15, senderQuery = null) {
    if (senderQuery && senderQuery.trim()) {
        const q = `%${senderQuery.trim()}%`;
        const stmt = db.prepare(
            `SELECT id, jid, sender_name AS senderName, is_group AS isGroup, from_me AS fromMe, text, media_path AS mediaPath, image_summary AS imageSummary, created_at AS createdAt
             FROM wa_messages
             WHERE sender_name LIKE ? OR text LIKE ? OR image_summary LIKE ?
             ORDER BY id DESC
             LIMIT ?`
        );
        return stmt.all(q, q, q, limit).reverse();
    }
    const stmt = db.prepare(
        `SELECT id, jid, sender_name AS senderName, is_group AS isGroup, from_me AS fromMe, text, media_path AS mediaPath, image_summary AS imageSummary, created_at AS createdAt
         FROM wa_messages
         ORDER BY id DESC
         LIMIT ?`
    );
    return stmt.all(limit).reverse();
}

function getWaHistoryByJid(jid, limit = 8) {
    if (!jid) return [];
    const stmt = db.prepare(
        `SELECT id, jid, sender_name AS senderName, is_group AS isGroup, from_me AS fromMe, text, media_path AS mediaPath, image_summary AS imageSummary, created_at AS createdAt
         FROM wa_messages
         WHERE jid = ?
         ORDER BY id DESC
         LIMIT ?`
    );
    return stmt.all(jid, limit).reverse();
}

function getSetting(key, defaultValue = null) {
    const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key);
    return row ? row.value : defaultValue;
}

function setSetting(key, value) {
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value));
}

/**
 * Resolve Indonesian day references (senin/senen..minggu, kemarin) to local WIB YYYY-MM-DD prefixes.
 */
function extractTargetDatePrefix(prompt = '') {
    const lower = prompt.toLowerCase();
    const now = new Date();
    // Shift to WIB (+7h) for date calculation
    const wibNow = new Date(now.getTime() + 7 * 3600 * 1000);
    if (/\b(kemarin|kemaren)\b/.test(lower)) {
        const d = new Date(wibNow.getTime() - 24 * 3600 * 1000);
        return d.toISOString().slice(0, 10);
    }
    if (/\b(hari ini|tadi)\b/.test(lower)) {
        return wibNow.toISOString().slice(0, 10);
    }
    const dayMap = {
        minggu: 0, senin: 1, senen: 1, selasa: 2,
        rabu: 3, rebo: 3, kamis: 4, kemis: 4,
        jumat: 5, "jum'at": 5, sabtu: 6
    };
    for (const [word, targetDay] of Object.entries(dayMap)) {
        if (new RegExp(`\\b${word}\\b`, 'i').test(lower)) {
            const currentDay = wibNow.getUTCDay();
            let diff = (currentDay - targetDay + 7) % 7;
            if (diff === 0) diff = 7; // Usually refers to last week's day if same day or recent
            const targetDate = new Date(wibNow.getTime() - diff * 24 * 3600 * 1000);
            return targetDate.toISOString().slice(0, 10);
        }
    }
    return null;
}

function searchWaMessagesByPrompt(userPrompt = '', limit = 18) {
    const stopWords = new Set([
        'yang', 'yg', 'sama', 'dengan', 'dan', 'atau', 'dari', 'buat', 'untuk', 'tentang',
        'bahas', 'apa', 'aja', 'ya', 'bro', 'capt', 'jambrong', 'hari', 'kemarin', 'kemaren',
        'tadi', 'besok', 'senin', 'senen', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu',
        'gue', 'gw', 'lu', 'lo', 'kita', 'dia', 'itu', 'ini', 'chat', 'wa', 'whatsapp', 'pesan',
        'kirim', 'ngirim', 'gambar', 'foto', 'ss', 'screenshot', 'error', 'analisa', 'analisis',
        'cek', 'tolong', 'dong', 'nih', 'tuh', 'kan', 'kemarin', 'bisa', 'ga', 'gak', 'nggak'
    ]);

    const tokens = (userPrompt || '')
        .toLowerCase()
        .replace(/[^a-z0-9_\s]/g, ' ')
        .split(/\s+/)
        .filter(t => t.length >= 2 && !stopWords.has(t));

    const datePrefix = extractTargetDatePrefix(userPrompt);
    const clauses = [];
    const params = [];

    if (tokens.length > 0) {
        const tokenClauses = [];
        for (const t of tokens.slice(0, 5)) {
            const like = `%${t}%`;
            tokenClauses.push('(sender_name LIKE ? OR text LIKE ? OR image_summary LIKE ?)');
            params.push(like, like, like);
        }
        clauses.push(`(${tokenClauses.join(' OR ')})`);
    }

    if (datePrefix) {
        // created_at is stored in UTC ISO; also check +/- 1 day or convert via SQLite datetime(+7 hours)
        clauses.push(`date(datetime(created_at, '+7 hours')) = ?`);
        params.push(datePrefix);
    }

    if (clauses.length === 0) return [];

    // Prefer matching both date + keyword if both exist; if empty, fallback to keyword only
    const whereSql = clauses.join(' AND ');
    const stmt = db.prepare(
        `SELECT id, jid, sender_name AS senderName, is_group AS isGroup, from_me AS fromMe, text, media_path AS mediaPath, image_summary AS imageSummary, datetime(created_at, '+7 hours') AS localTime
         FROM wa_messages
         WHERE ${whereSql}
         ORDER BY id DESC
         LIMIT ?`
    );
    let rows = stmt.all(...params, limit);

    if (rows.length === 0 && datePrefix && tokens.length > 0) {
        // Fallback: keyword match across all dates
        const kwParams = [];
        const kwClauses = tokens.slice(0, 5).map(t => {
            const like = `%${t}%`;
            kwParams.push(like, like, like);
            return '(sender_name LIKE ? OR text LIKE ? OR image_summary LIKE ?)';
        });
        const fbStmt = db.prepare(
            `SELECT id, jid, sender_name AS senderName, is_group AS isGroup, from_me AS fromMe, text, media_path AS mediaPath, image_summary AS imageSummary, datetime(created_at, '+7 hours') AS localTime
             FROM wa_messages
             WHERE ${kwClauses.join(' OR ')}
             ORDER BY id DESC
             LIMIT ?`
        );
        rows = fbStmt.all(...kwParams, limit);
    }

    return rows.reverse();
}

function addMemory({ category = 'fact', content, source = 'capt' }) {
    if (!content || !content.trim()) return null;
    const stmt = db.prepare(
        `INSERT INTO memories (category, content, source, created_at)
         VALUES (?, ?, ?, ?)`
    );
    const info = stmt.run(category, content.trim(), source, nowIso());
    return info.lastInsertRowid;
}

function getMemories(limit = 15, query = null) {
    if (query && query.trim()) {
        const q = `%${query.trim()}%`;
        const stmt = db.prepare(
            `SELECT id, category, content, source, created_at AS createdAt
             FROM memories
             WHERE content LIKE ? OR category LIKE ?
             ORDER BY id DESC
             LIMIT ?`
        );
        return stmt.all(q, q, limit).reverse();
    }
    const stmt = db.prepare(
        `SELECT id, category, content, source, created_at AS createdAt
         FROM memories
         ORDER BY id DESC
         LIMIT ?`
    );
    return stmt.all(limit).reverse();
}

function logTask({ commandId = null, actionType = 'command', prompt = '', result = '', status = 'done' }) {
    const stmt = db.prepare(
        `INSERT INTO tasks_log (command_id, action_type, prompt, result, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
    );
    const info = stmt.run(commandId, actionType, prompt, result, status, nowIso());
    return info.lastInsertRowid;
}

function formatWaRowForPrompt(w) {
    const dir = w.fromMe ? 'User ->' : 'From';
    const grp = w.isGroup ? '[Group] ' : '';
    const timeStr = w.localTime || (w.createdAt ? w.createdAt.slice(0, 16).replace('T', ' ') : '');
    let line = `- [${timeStr}] ${grp}${dir} ${w.senderName}: "${(w.text || '').slice(0, 160)}"`;
    if (w.imageSummary) {
        line += ` [Isi Gambar: ${w.imageSummary}]`;
    }
    if (w.mediaPath) {
        line += ` [File Gambar: ${w.mediaPath}]`;
    }
    return line;
}

function addDebugSummary({ title, sourceSender = '', jid = '', repo = '', category = 'debug', rootCause = '', resolution = '' }) {
    if (!title || !title.trim()) return null;
    const stmt = db.prepare(
        `INSERT INTO debug_summaries (title, source_sender, jid, repo, category, root_cause, resolution, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const info = stmt.run(
        title.trim().slice(0, 200),
        String(sourceSender || '').trim(),
        String(jid || '').trim(),
        String(repo || '').trim(),
        String(category || 'debug').trim(),
        String(rootCause || '').trim(),
        String(resolution || '').trim(),
        nowIso()
    );
    return info.lastInsertRowid;
}

function searchDebugSummaries(userPrompt = '', limit = 5) {
    const tokens = (userPrompt || '')
        .toLowerCase()
        .replace(/[^a-z0-9_\s]/g, ' ')
        .split(/\s+/)
        .filter(t => t.length >= 3);

    if (tokens.length > 0) {
        const params = [];
        const clauses = tokens.slice(0, 5).map(t => {
            const like = `%${t}%`;
            params.push(like, like, like, like);
            return '(title LIKE ? OR root_cause LIKE ? OR resolution LIKE ? OR repo LIKE ?)';
        });
        const matched = db.prepare(
            `SELECT id, title, source_sender AS sourceSender, repo, category, root_cause AS rootCause, resolution, datetime(created_at, '+7 hours') AS localTime
             FROM debug_summaries
             WHERE ${clauses.join(' OR ')}
             ORDER BY id DESC
             LIMIT ?`
        ).all(...params, limit);
        if (matched.length > 0) return matched.reverse();
    }

    return db.prepare(
        `SELECT id, title, source_sender AS sourceSender, repo, category, root_cause AS rootCause, resolution, datetime(created_at, '+7 hours') AS localTime
         FROM debug_summaries
         ORDER BY id DESC
         LIMIT ?`
    ).all(limit).reverse();
}

function findRelatedWaAttachments({ sender = '', jid = '', limit = 4 }) {
    const rows = [];
    if (jid && jid.trim()) {
        rows.push(...db.prepare(
            `SELECT id, jid, sender_name AS senderName, text, media_path AS mediaPath, image_summary AS imageSummary, datetime(created_at, '+7 hours') AS localTime
             FROM wa_messages
             WHERE jid = ? AND from_me = 0
             ORDER BY id DESC
             LIMIT ?`
        ).all(jid.trim(), limit));
    }
    if (rows.length === 0 && sender && sender.trim()) {
        rows.push(...db.prepare(
            `SELECT id, jid, sender_name AS senderName, text, media_path AS mediaPath, image_summary AS imageSummary, datetime(created_at, '+7 hours') AS localTime
             FROM wa_messages
             WHERE sender_name LIKE ? AND from_me = 0
             ORDER BY id DESC
             LIMIT ?`
        ).all(`%${sender.trim()}%`, limit));
    }
    return rows.reverse();
}

/**
 * Build a compact cross-channel SQLite memory snapshot for the LLM prompt.
 */
function getUnifiedContextForPrompt(userPrompt = '') {
    const wantsDoc = /\b(kepkaban|nodin|skpd|stpd|pdf|dokumen|peraturan|akta|akreditasi|putus|banding)\b/i.test(userPrompt);
    const wantsWaOrExternal = /\b(wa|whatsapp|pesan|chat|email|gmail|surat|kerja|lowongan|linkedin|dba|deel|remote|mr|app|pajol|kang|mas|pak|bu)\b/i.test(userPrompt);
    const wordCount = String(userPrompt || '').trim().split(/\s+/).filter(Boolean).length;
    const isShortFollowUp = wordCount <= 6 && !wantsWaOrExternal && !wantsDoc;

    const recentChats = getRecentChatHistory('pwa', 8);
    const memories = isShortFollowUp
        ? []
        : getMemories(10).filter(m => wantsDoc || m.category !== 'tmp_doc').slice(0, 5);
    const knowledgeFacts = isShortFollowUp ? [] : getKnowledgeEntities(6);
    const debugSummaries = isShortFollowUp ? [] : searchDebugSummaries(userPrompt, 3);
    const recentWa = isShortFollowUp ? [] : getRecentWaMessages(4);
    const matchedWa = isShortFollowUp ? [] : searchWaMessagesByPrompt(userPrompt, 5);

    const parts = [];

    // PRIORITAS 1: Percakapan PWA terbaru selalu ditaruh paling atas agar AI tidak keluar konteks.
    if (recentChats.length > 0) {
        parts.push(
            'Recent PWA Chat History (PRIORITAS KONTEKS UTAMA — ikuti topik di sini):\n' +
            recentChats.map(c => `- ${c.sender}: ${(c.message || '').slice(0, 400)}${c.imageUrl ? ' [image]' : ''}`).join('\n')
        );
    }

    if (knowledgeFacts.length > 0) {
        parts.push(
            'Temporal Knowledge Graph (Active Facts - Referensi sekunder):\n' +
            knowledgeFacts.map(k => `- ${k.entityName} | ${k.relation}: ${k.value} (sejak ${String(k.validFrom).slice(0, 10)})`).join('\n')
        );
    }

    if (memories.length > 0) {
        parts.push(
            'Long-Term Memory (SQLite - Referensi sekunder, JANGAN seret jika tidak relevan):\n' +
            memories.map(m => `- [${m.category}] ${String(m.content || '').slice(0, 200)}`).join('\n')
        );
    }

    if (debugSummaries.length > 0) {
        parts.push(
            'Experiential Debug & Solution Memory (LoongFlow Summary):\n' +
            debugSummaries.map(d => `- [${d.localTime}] (${d.repo || d.category}) ${d.title}: ${d.rootCause}${d.resolution ? ` => Solusi: ${d.resolution}` : ''}`).join('\n')
        );
    }

    if (matchedWa.length > 0) {
        parts.push(
            'Relevant Historical WhatsApp Messages (Matched from SQLite):\n' +
            matchedWa.map(formatWaRowForPrompt).join('\n')
        );
    }

    if (recentWa.length > 0) {
        parts.push(
            'Latest WhatsApp Messages (SQLite):\n' +
            recentWa.map(formatWaRowForPrompt).join('\n')
        );
    }

    return parts.join('\n\n').slice(0, 4500);
}

/**
 * Expand search query with lightweight Indonesian/tech semantic synonyms.
 */
function expandTimelineTerms(query = '') {
    const rawTokens = query.toLowerCase().split(/[^a-z0-9_@.-]+/).filter(t => t.length >= 2);
    const synMap = {
        sppt: ['pajak', 'pbb', 'rumah', 'tagihan', 'bayar'],
        pajak: ['sppt', 'pbb', 'stpd', 'sptpd', 'ketetapan', 'office'],
        akun: ['gmail', 'email', 'passphrase', 'nik', 'login', 'pro'],
        password: ['passphrase', 'pin', 'otp', 'login'],
        krl: ['kereta', 'gapeka', 'stasiun', 'bekasi', 'manggarai'],
        qa: ['testing', 'test', 'dev', 'bug', 'fitur'],
        tagihan: ['bayar', 'kode bayar', 'rp', 'nominal', 'sppt'],
        rapat: ['meeting', 'zoom', 'jam', 'besok', 'jadwal'],
        error: ['bug', 'gagal', 'failed', 'solusi', 'fix']
    };
    const expanded = new Set(rawTokens);
    for (const tok of rawTokens) {
        if (synMap[tok]) synMap[tok].forEach(s => expanded.add(s));
    }
    return { rawTokens, allTokens: Array.from(expanded).slice(0, 12) };
}

/**
 * Classify a WA message into structured timeline entity category (or null if trivial chat).
 */
function classifyWaEntity(row) {
    const txt = `${row.text || ''} ${row.imageSummary || ''}`.trim();
    if (!txt && !row.mediaPath) return null;
    if (/^(ok|oke|siap|iya|yg|y|wkwk|hehe|haha|amin|makasih|sama2|\[stiker whatsapp\])$/i.test(txt)) return null;
    if (/\b(passphrase|password|nik:|otp|pin|login|gmail\.com|esign|api key|token)\b/i.test(txt)) return 'kredensial';
    if (/\b(sppt|pajak|kode bayar|tagihan|bayar|transfer|rp\.?\s?\d|nominal|iuran|kas)\b/i.test(txt)) return 'tagihan';
    if (/\b(deadline|batas akhir|jadwal|besok|jam \d|rapat|meeting|qa|tolong cek|janji|bentar)\b/i.test(txt)) return 'deadline';
    if (row.mediaPath && !String(row.mediaPath).endsWith('.webp')) return 'media';
    if (/https?:\/\/(github\.com|office|sharepoint|drive\.google)/i.test(txt)) return 'dokumen';
    return null;
}

/**
 * Build unified Semantic Memory Timeline across memories, debug_summaries, PDFs, and key WA entities.
 */
function getMemoryTimeline({ q = '', category = 'all', limit = 60 } = {}) {
    const query = String(q || '').trim();
    const { rawTokens, allTokens } = expandTimelineTerms(query);
    const items = [];

    const matchesQuery = (haystack) => {
        if (!query) return 1;
        const lower = String(haystack || '').toLowerCase();
        let score = 0;
        if (lower.includes(query.toLowerCase())) score += 10;
        for (const t of rawTokens) if (lower.includes(t)) score += 3;
        for (const t of allTokens) if (lower.includes(t)) score += 1;
        return score;
    };

    // 1. Long-term memories (skip noisy auto-ingest tmp_doc duplicates since docs are listed cleanly below)
    try {
        const memRows = db.prepare(
            `SELECT id, category, content, source, created_at AS createdAt, datetime(created_at, '+7 hours') AS localTime
             FROM memories ORDER BY id DESC LIMIT 120`
        ).all();
        for (const m of memRows) {
            if (m.category === 'tmp_doc') continue;
            const cat = m.category === 'capt_note' ? 'catatan' : 'memori';
            const score = matchesQuery(`${m.category} ${m.content}`);
            if (score > 0) {
                items.push({
                    id: `mem-${m.id}`,
                    entityType: cat,
                    title: m.category === 'capt_note' ? 'Catatan User' : 'Memori Tersimpan',
                    body: m.content,
                    source: m.source || 'sqlite',
                    localTime: m.localTime,
                    createdAt: m.createdAt,
                    score
                });
            }
        }
    } catch (e) {}

    // 2. Debug & Solution Summaries
    try {
        const dbgRows = db.prepare(
            `SELECT id, title, source_sender AS sourceSender, repo, category, root_cause AS rootCause, resolution, created_at AS createdAt, datetime(created_at, '+7 hours') AS localTime
             FROM debug_summaries ORDER BY id DESC LIMIT 80`
        ).all();
        for (const d of dbgRows) {
            const hay = `${d.title} ${d.repo} ${d.rootCause} ${d.resolution}`;
            const score = matchesQuery(hay);
            if (score > 0) {
                items.push({
                    id: `dbg-${d.id}`,
                    entityType: 'debug',
                    title: `${d.title}${d.repo ? ` (${d.repo})` : ''}`,
                    body: `${d.rootCause}${d.resolution ? `\nSolusi: ${d.resolution}` : ''}`,
                    source: d.sourceSender || 'Debug Memory',
                    localTime: d.localTime,
                    createdAt: d.createdAt,
                    score
                });
            }
        }
    } catch (e) {}

    // 3. Ingested PDF Documents (tmp_document_memory)
    try {
        const docRows = db.prepare(
            `SELECT doc_title AS docTitle, COUNT(*) AS pages, MAX(created_at) AS createdAt, datetime(MAX(created_at), '+7 hours') AS localTime,
                    GROUP_CONCAT(CASE WHEN page_number <= 2 THEN substr(content, 1, 250) END, ' ') AS preview
             FROM tmp_document_memory GROUP BY doc_title ORDER BY createdAt DESC LIMIT 40`
        ).all();
        for (const doc of docRows) {
            const hay = `${doc.docTitle} ${doc.preview || ''}`;
            const score = matchesQuery(hay);
            if (score > 0) {
                items.push({
                    id: `doc-${Buffer.from(doc.docTitle).toString('base64').slice(0, 12)}`,
                    entityType: 'dokumen',
                    title: `${doc.docTitle} (${doc.pages} hal)`,
                    body: (doc.preview || 'Dokumen PDF terindeks di memori.').replace(/\s+/g, ' ').slice(0, 220),
                    source: 'PDF Vault',
                    localTime: doc.localTime,
                    createdAt: doc.createdAt,
                    score
                });
            }
        }
    } catch (e) {}

    // 4. WhatsApp Structured Entities & Search
    try {
        const waRows = db.prepare(
            `SELECT id, jid, sender_name AS senderName, is_group AS isGroup, from_me AS fromMe, text, media_path AS mediaPath, image_summary AS imageSummary,
                    created_at AS createdAt, datetime(created_at, '+7 hours') AS localTime
             FROM wa_messages ORDER BY id DESC LIMIT 600`
        ).all();
        for (const w of waRows) {
            const entityCat = classifyWaEntity(w);
            const hay = `${w.senderName} ${w.text || ''} ${w.imageSummary || ''}`;
            const score = matchesQuery(hay);
            if (query) {
                if (score <= 0) continue;
            } else if (!entityCat) {
                continue;
            }
            const mediaFile = w.mediaPath ? path.basename(w.mediaPath) : null;
            const mediaUrl = mediaFile && /\.(jpg|jpeg|png|webp|mp4|pdf)$/i.test(mediaFile) ? `/wa_media/${mediaFile}` : null;
            items.push({
                id: `wa-${w.id}`,
                entityType: entityCat || 'wa',
                title: w.fromMe ? `User → ${w.senderName}` : w.senderName,
                body: w.imageSummary ? `${w.text ? w.text + '\n' : ''}[Visual]: ${w.imageSummary}` : (w.text || '[Lampiran Media]'),
                source: w.isGroup ? 'Grup WA' : 'DM WA',
                mediaUrl,
                localTime: w.localTime,
                createdAt: w.createdAt,
                score: score + (entityCat ? 1 : 0)
            });
        }
    } catch (e) {}

    const filtered = category && category !== 'all'
        ? items.filter(it => it.entityType === category)
        : items;

    filtered.sort((a, b) => {
        if (query && b.score !== a.score) return b.score - a.score;
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

    return filtered.slice(0, limit);
}

// ==========================================
// PROACTIVE ACTION CARDS (Edge-AI Style)
// ==========================================
function addProactiveCard({ cardType = 'info', title, summary, actionLabel = 'Jalankan', actionPrompt = null, meta = null, expiresHours = 36 }) {
    if (!title || !summary) return null;
    // Deduplicate pending cards with same title within last 12 hours
    const existing = db.prepare(
        `SELECT id FROM proactive_cards WHERE title = ? AND status = 'pending' AND datetime(created_at) >= datetime('now', '-12 hours') LIMIT 1`
    ).get(title.trim());
    if (existing) return existing.id;

    const expiresAt = new Date(Date.now() + expiresHours * 3600 * 1000).toISOString();
    const info = db.prepare(
        `INSERT INTO proactive_cards (card_type, title, summary, action_label, action_prompt, status, meta_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
    ).run(
        cardType,
        title.trim(),
        summary.trim(),
        actionLabel,
        actionPrompt,
        meta ? JSON.stringify(meta) : null,
        nowIso(),
        expiresAt
    );
    return info.lastInsertRowid;
}

function getProactiveCards(status = 'pending', limit = 15) {
    // Auto-expire old pending cards
    db.prepare(`UPDATE proactive_cards SET status = 'expired' WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?`).run(nowIso());
    return db.prepare(
        `SELECT id, card_type AS cardType, title, summary, action_label AS actionLabel, action_prompt AS actionPrompt,
                status, meta_json AS metaJson, created_at AS createdAt, datetime(created_at, '+7 hours') AS localTime
         FROM proactive_cards
         WHERE status = ?
         ORDER BY id DESC
         LIMIT ?`
    ).all(status, limit);
}

function resolveProactiveCard(id, status = 'approved') {
    const allowed = ['approved', 'dismissed', 'expired'];
    const finalStatus = allowed.includes(status) ? status : 'dismissed';
    const card = db.prepare(`SELECT id, card_type AS cardType, title, action_prompt AS actionPrompt FROM proactive_cards WHERE id = ?`).get(id);
    if (!card) return null;
    db.prepare(`UPDATE proactive_cards SET status = ? WHERE id = ?`).run(finalStatus, id);
    return { ...card, status: finalStatus };
}

// ==========================================
// DOCUMENT & STRUK VAULT
// ==========================================
function addVaultItem({ docType = 'dokumen', title, entityRef = null, amount = null, dueDate = null, rawSummary = '', mediaPath = null }) {
    if (!title) return null;
    const existing = db.prepare(
        `SELECT id FROM vault_items WHERE title = ? AND COALESCE(entity_ref, '') = COALESCE(?, '') AND datetime(created_at) >= datetime('now', '-24 hours') LIMIT 1`
    ).get(title.trim(), entityRef);
    if (existing) return existing.id;

    const info = db.prepare(
        `INSERT INTO vault_items (doc_type, title, entity_ref, amount, due_date, raw_summary, media_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(docType, title.trim(), entityRef, amount, dueDate, rawSummary, mediaPath, nowIso());
    return info.lastInsertRowid;
}

function searchVaultItems(q = '', limit = 25) {
    const query = String(q || '').trim().toLowerCase();
    const rows = db.prepare(
        `SELECT id, doc_type AS docType, title, entity_ref AS entityRef, amount, due_date AS dueDate,
                raw_summary AS rawSummary, media_path AS mediaPath, created_at AS createdAt,
                datetime(created_at, '+7 hours') AS localTime
         FROM vault_items ORDER BY id DESC LIMIT 150`
    ).all();
    if (!query) return rows.slice(0, limit);
    const words = query.split(/\s+/).filter(Boolean);
    return rows.filter(r => {
        const hay = `${r.docType} ${r.title} ${r.entityRef || ''} ${r.amount || ''} ${r.rawSummary || ''}`.toLowerCase();
        return words.some(w => hay.includes(w));
    }).slice(0, limit);
}

// ==========================================
// PRICE & TIKET SNIPER
// ==========================================
function addPriceWatch({ label, url, targetPrice }) {
    const info = db.prepare(
        `INSERT INTO price_watches (label, url, target_price, status, created_at) VALUES (?, ?, ?, 'active', ?)`
    ).run(label.trim(), url.trim(), Number(targetPrice) || 0, nowIso());
    return info.lastInsertRowid;
}

function getActivePriceWatches() {
    return db.prepare(
        `SELECT id, label, url, target_price AS targetPrice, last_price AS lastPrice, last_checked_at AS lastCheckedAt, status, created_at AS createdAt
         FROM price_watches WHERE status IN ('active', 'hit') ORDER BY id DESC`
    ).all();
}

function updatePriceWatchCheck(id, lastPrice, status = 'active') {
    db.prepare(`UPDATE price_watches SET last_price = ?, last_checked_at = ?, status = ? WHERE id = ?`)
        .run(lastPrice, nowIso(), status, id);
}

function deletePriceWatch(id) {
    db.prepare(`DELETE FROM price_watches WHERE id = ?`).run(id);
}

// ==========================================
// LIGHTWEIGHT TEMPORAL KNOWLEDGE & DREAM CYCLE
// ==========================================
function upsertKnowledgeEntity({ entityName, entityType = 'fact', relation, value, source = 'dream_cycle' }) {
    if (!entityName || !relation || !value) return null;
    const now = nowIso();
    const current = db.prepare(
        `SELECT id, value FROM knowledge_entities WHERE entity_name = ? AND relation = ? AND valid_to IS NULL ORDER BY id DESC LIMIT 1`
    ).get(entityName.trim(), relation.trim());

    if (current) {
        if (current.value === String(value).trim()) {
            db.prepare(`UPDATE knowledge_entities SET updated_at = ? WHERE id = ?`).run(now, current.id);
            return current.id;
        }
        // Close old temporal validity (Graphiti style)
        db.prepare(`UPDATE knowledge_entities SET valid_to = ?, updated_at = ? WHERE id = ?`).run(now, now, current.id);
    }

    const info = db.prepare(
        `INSERT INTO knowledge_entities (entity_name, entity_type, relation, value, valid_from, valid_to, source, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(entityName.trim(), entityType, relation.trim(), String(value).trim(), now, source, now);
    return info.lastInsertRowid;
}

function getKnowledgeEntities(limit = 30) {
    return db.prepare(
        `SELECT id, entity_name AS entityName, entity_type AS entityType, relation, value, valid_from AS validFrom, updated_at AS updatedAt
         FROM knowledge_entities WHERE valid_to IS NULL ORDER BY id DESC LIMIT ?`
    ).all(limit);
}

function runMiniDreamCycle() {
    // Zero-token SQLite cleanup & deduplication
    let removedDupes = 0;
    try {
        const dupeRows = db.prepare(`
            DELETE FROM memories
            WHERE id NOT IN (
                SELECT MAX(id) FROM memories GROUP BY content
            )
        `).run();
        removedDupes = dupeRows.changes || 0;
    } catch (e) {}

    // Extract recent structured entities from WA & memories using zero-token regex
    let extracted = 0;
    try {
        const recentWa = db.prepare(
            `SELECT sender_name, text, image_summary, media_path FROM wa_messages
             WHERE id > COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'last_dream_wa_id'), 0)
             ORDER BY id ASC LIMIT 200`
        ).all();

        let maxIdRow = db.prepare(`SELECT MAX(id) AS maxId FROM wa_messages`).get();
        if (maxIdRow && maxIdRow.maxId) {
            setSetting('last_dream_wa_id', String(maxIdRow.maxId));
        }

        for (const w of recentWa) {
            const combined = `${w.text || ''} ${w.image_summary || ''}`;
            // Auto-capture payment codes / receipts / bills into vault_items
            const kodeMatch = combined.match(/kode\s*bayar[:\s]*([0-9]{10,25})/i);
            const totalMatch = combined.match(/(?:rp\.?\s*|total[:\s]*)([0-9]{1,3}(?:[.,][0-9]{3})+(?:,[0-9]{2})?)/i);
            const tiketMatch = combined.match(/#([0-9]{4,7})/);
            if (kodeMatch || /struk|tagihan|stnk|pbb|skpd|nota|invoice|tiket\s*#/i.test(combined)) {
                addVaultItem({
                    docType: kodeMatch ? 'kode_bayar' : (tiketMatch ? 'tiket' : 'dokumen'),
                    title: tiketMatch ? `Tiket #${tiketMatch[1]} (${w.sender_name})` : `Catatan ${w.sender_name}`,
                    entityRef: kodeMatch ? kodeMatch[1] : (tiketMatch ? `#${tiketMatch[1]}` : null),
                    amount: totalMatch ? `Rp ${totalMatch[1]}` : null,
                    rawSummary: combined.slice(0, 260),
                    mediaPath: w.media_path || null
                });
                extracted++;
            }

            // Zero-token Temporal Knowledge Graph extraction (person/ticket/module/status changes)
            if (tiketMatch) {
                upsertKnowledgeEntity({
                    entityName: `Tiket #${tiketMatch[1]}`,
                    entityType: 'ticket',
                    relation: 'dilaporkan_oleh',
                    value: w.sender_name,
                    source: 'dream_cycle'
                });
                extracted++;
            }
            const mergeMatch = combined.match(/\bMR\s*!?([0-9]{3,6})\b/i);
            if (mergeMatch) {
                upsertKnowledgeEntity({
                    entityName: `MR !${mergeMatch[1]}`,
                    entityType: 'merge_request',
                    relation: 'update_terakhir',
                    value: `${w.sender_name}: ${combined.slice(0, 100)}`,
                    source: 'dream_cycle'
                });
                extracted++;
            }
            const procMatch = combined.match(/\b(PROC_[A-Z0-9_]+|TBL_[A-Z0-9_]+|V_[A-Z0-9_]+|X_[A-Z0-9_]+)\b/);
            if (procMatch && /(stopped|failed|loading|diganti|balikin|pakai|pake|error)/i.test(combined)) {
                upsertKnowledgeEntity({
                    entityName: procMatch[1],
                    entityType: 'db_object',
                    relation: 'status_terkini',
                    value: `${w.sender_name}: ${combined.slice(0, 110)}`,
                    source: 'dream_cycle'
                });
                extracted++;
            }
        }
    } catch (e) {}

    return { removedDupes, extracted };
}

// ==========================================
// ZERO-TOKEN PRE-FILTER & HOLIDAY RADAR
// ==========================================
function getUpcomingHolidaysWib(daysAhead = 16) {
    // Indonesian National Holidays 2026–2027 (zero-token static radar)
    const holidays = [
        { date: '2026-12-25', name: 'Hari Raya Natal' },
        { date: '2026-12-26', name: 'Cuti Bersama Natal (Long Weekend)' },
        { date: '2027-01-01', name: 'Tahun Baru 2027' },
        { date: '2027-01-16', name: 'Isra Mikraj Nabi Muhammad SAW' },
        { date: '2027-02-06', name: 'Tahun Baru Imlek 2578' },
        { date: '2027-03-08', name: 'Hari Suci Nyepi' },
        { date: '2027-03-10', name: 'Idul Fitri 1448 H (Perkiraan)' },
        { date: '2027-03-26', name: 'Wafat Yesus Kristus' },
        { date: '2027-05-01', name: 'Hari Buruh Internasional' }
    ];
    const nowWibMs = Date.now() + 7 * 3600 * 1000;
    const todayStr = new Date(nowWibMs).toISOString().slice(0, 10);
    const todayDate = new Date(todayStr + 'T00:00:00Z');

    return holidays
        .map(h => {
            const diffDays = Math.round((new Date(h.date + 'T00:00:00Z') - todayDate) / 86400000);
            return { ...h, diffDays };
        })
        .filter(h => h.diffDays >= 0 && h.diffDays <= daysAhead);
}

function buildZeroTokenDigest(mode = 'morning') {
    const hoursBack = mode === 'morning' ? 12 : 13;
    const waSince = db.prepare(
        `SELECT id, jid, sender_name AS senderName, is_group AS isGroup, from_me AS fromMe, text, image_summary AS imageSummary,
                datetime(created_at, '+7 hours') AS localTime
         FROM wa_messages
         WHERE datetime(created_at) >= datetime('now', ?)
         ORDER BY id DESC LIMIT 350`
    ).all(`-${hoursBack} hours`);

    const workGroupRe = /work|engineering|dev|project|ops/i;
    const sportGroupRe = /saha\.cc|badmintot|futsal|allstam|kebugaran|olahraga/i;
    const familyRe = /wife|istri|ibu|bapak|bapake|zurai|sayang/i;
    const urgentRe = /urgent|penting|tolong|error|bug|loading|stopped|failed|deadline|besok|bayar|tagihan|jatuh tempo/i;
    const cravingRe = /pengen|mau makan|nitip|titip|beli|kapan|jalan|libur|nonton/i;

    const workHighlights = [];
    const sportHighlights = [];
    const familyOpenLoops = [];
    const urgentMentions = [];

    // Track last message per private JID to detect unanswered messages
    const latestByJid = new Map();
    for (const m of waSince) {
        if (!m.isGroup && !latestByJid.has(m.jid)) {
            latestByJid.set(m.jid, m);
        }
        const content = m.imageSummary ? `${m.text || ''} [Gambar: ${m.imageSummary}]` : (m.text || '');
        if (!content.trim()) continue;

        if (!m.fromMe && familyRe.test(m.senderName)) {
            if (cravingRe.test(content) || urgentRe.test(content)) {
                familyOpenLoops.push({ sender: m.senderName, text: content.slice(0, 120), time: m.localTime });
            }
        }
        if (m.isGroup && workGroupRe.test(m.senderName) && urgentRe.test(content)) {
            workHighlights.push({ sender: m.senderName, text: content.slice(0, 130), time: m.localTime });
        }
        if (m.isGroup && sportGroupRe.test(m.senderName) && /mabar|gowes|main|besok|minggu|sabtu|jam/i.test(content)) {
            sportHighlights.push({ sender: m.senderName, text: content.slice(0, 120), time: m.localTime });
        }
        if (!m.fromMe && /assistant|@bot/i.test(content)) {
            urgentMentions.push({ sender: m.senderName, text: content.slice(0, 120), time: m.localTime });
        }
    }

    const unansweredDms = [];
    for (const [, m] of latestByJid.entries()) {
        if (!m.fromMe && (familyRe.test(m.senderName) || urgentRe.test(m.text || ''))) {
            unansweredDms.push({
                jid: m.jid,
                sender: m.senderName,
                text: (m.text || m.imageSummary || '[Media]').slice(0, 120),
                time: m.localTime
            });
        }
    }

    const upcomingHolidays = getUpcomingHolidaysWib(16);
    const activeWatches = getActivePriceWatches();
    const recentVault = searchVaultItems('', 5);

    return {
        mode,
        totalWaScanned: waSince.length,
        workHighlights: workHighlights.slice(0, 6),
        sportHighlights: sportHighlights.slice(0, 4),
        familyOpenLoops: familyOpenLoops.slice(0, 5),
        urgentMentions: urgentMentions.slice(0, 5),
        unansweredDms: unansweredDms.slice(0, 5),
        upcomingHolidays,
        activeWatches,
        recentVault
    };
}

module.exports = {
    DB_PATH,
    db,
    addChatMessage,
    getRecentChatHistory,
    logWaMessage,
    updateWaImageSummary,
    getRecentWaMessages,
    getWaHistoryByJid,
    getSetting,
    setSetting,
    searchWaMessagesByPrompt,
    addMemory,
    getMemories,
    addDebugSummary,
    searchDebugSummaries,
    findRelatedWaAttachments,
    logTask,
    getUnifiedContextForPrompt,
    getMemoryTimeline,
    addProactiveCard,
    getProactiveCards,
    resolveProactiveCard,
    addVaultItem,
    searchVaultItems,
    addPriceWatch,
    getActivePriceWatches,
    updatePriceWatchCheck,
    deletePriceWatch,
    upsertKnowledgeEntity,
    getKnowledgeEntities,
    runMiniDreamCycle,
    getUpcomingHolidaysWib,
    buildZeroTokenDigest
};
