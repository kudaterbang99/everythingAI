/**
 * TIME-MACHINE MEMORY (FTS5)
 * Index semua jejak percakapan & dokumen Capt ke SQLite FTS5:
 *   - wa_messages (WhatsApp)
 *   - chat_history (PWA / Jambrong)
 *   - vault_items, tmp_document_memory, memories, knowledge_entities, debug_summaries
 *   - email (di-index saat read_emails dipakai / sync manual)
 *
 * Pertanyaan seperti "kapan terakhir bahas RKPT sama Kang Dian?" atau
 * "harga telur puyuh minggu lalu berapa?" dijawab INSTAN, 0 token AI,
 * lengkap dengan kutipan pesan asli + tanggal.
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'jarvis_memory.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 8000;');

// ---------------------------------------------------------------- SCHEMA
db.exec(`
CREATE TABLE IF NOT EXISTS tm_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    person TEXT,
    title TEXT,
    body TEXT,
    ts TEXT,
    meta TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_tm_docs_person ON tm_docs(person);
CREATE INDEX IF NOT EXISTS idx_tm_docs_ts ON tm_docs(ts);
CREATE INDEX IF NOT EXISTS idx_tm_docs_kind ON tm_docs(kind);

CREATE VIRTUAL TABLE IF NOT EXISTS tm_fts USING fts5(
    person,
    title,
    body,
    content='tm_docs',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_tm_ai AFTER INSERT ON tm_docs BEGIN
    INSERT INTO tm_fts(rowid, person, title, body) VALUES (new.id, new.person, new.title, new.body);
END;
CREATE TRIGGER IF NOT EXISTS trg_tm_ad AFTER DELETE ON tm_docs BEGIN
    INSERT INTO tm_fts(tm_fts, rowid, person, title, body) VALUES('delete', old.id, old.person, old.title, old.body);
END;
CREATE TRIGGER IF NOT EXISTS trg_tm_au AFTER UPDATE ON tm_docs BEGIN
    INSERT INTO tm_fts(tm_fts, rowid, person, title, body) VALUES('delete', old.id, old.person, old.title, old.body);
    INSERT INTO tm_fts(rowid, person, title, body) VALUES (new.id, new.person, new.title, new.body);
END;

CREATE TABLE IF NOT EXISTS tm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// Auto-index data baru tanpa cron (incremental)
db.exec(`
CREATE TRIGGER IF NOT EXISTS trg_tmsrc_wa AFTER INSERT ON wa_messages BEGIN
    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    VALUES (
        'wa', 'wa:' || new.id, new.sender_name,
        'WhatsApp | ' || coalesce(new.sender_name, 'Unknown'),
        coalesce(new.text, '') || CASE WHEN new.image_summary IS NOT NULL AND new.image_summary <> '' THEN ' [gambar: ' || new.image_summary || ']' ELSE '' END,
        new.created_at,
        'jid=' || coalesce(new.jid, '') || ';from_me=' || coalesce(new.from_me, 0) || ';group=' || coalesce(new.is_group, 0)
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_tmsrc_chat AFTER INSERT ON chat_history BEGIN
    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    VALUES (
        'pwa', 'chat:' || new.id, new.sender,
        'PWA (' || coalesce(new.channel, 'pwa') || ') | ' || coalesce(new.sender, ''),
        coalesce(new.message, ''), new.created_at,
        'channel=' || coalesce(new.channel, 'pwa') || ';role=' || coalesce(new.role, '')
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_tmsrc_vault AFTER INSERT ON vault_items BEGIN
    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    VALUES ('vault', 'vault:' || new.id, new.entity_ref,
        coalesce(new.doc_type, 'dokumen') || ' | ' || coalesce(new.title, ''),
        coalesce(new.raw_summary, '') || ' ' || coalesce(new.amount, ''), new.created_at,
        'amount=' || coalesce(new.amount, '') || ';due=' || coalesce(new.due_date, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_tmsrc_mem AFTER INSERT ON memories BEGIN
    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    VALUES ('memory', 'mem:' || new.id, null,
        'Memori ' || coalesce(new.category, 'general'), coalesce(new.content, ''),
        new.created_at, 'source=' || coalesce(new.source, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_tmsrc_doc AFTER INSERT ON tmp_document_memory BEGIN
    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    VALUES ('document', 'doc:' || new.id, null,
        coalesce(new.doc_title, 'Dokumen') || ' (hal. ' || coalesce(new.page_number, 1) || ')',
        coalesce(new.content, ''),
        replace(coalesce(new.created_at, datetime('now')), ' ', 'T'),
        'doc_type=' || coalesce(new.doc_type, ''));
END;
`);

const KIND_LABEL = {
    wa: 'WhatsApp', pwa: 'PWA', vault: 'Vault', document: 'Dokumen',
    memory: 'Memori', email: 'Email', knowledge: 'Knowledge', debug: 'Debug'
};

function countOf(sql, params = []) {
    try { return db.prepare(sql).get(...params)?.c || 0; } catch (e) { return 0; }
}

// ---------------------------------------------------------------- BACKFILL
function backfillSources() {
    const before = countOf('SELECT COUNT(*) c FROM tm_docs');

    db.exec(`
    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    SELECT 'wa', 'wa:' || w.id, w.sender_name,
           'WhatsApp | ' || coalesce(w.sender_name, 'Unknown'),
           coalesce(w.text, '') || CASE WHEN w.image_summary IS NOT NULL AND w.image_summary <> '' THEN ' [gambar: ' || w.image_summary || ']' ELSE '' END,
           w.created_at,
           'jid=' || coalesce(w.jid, '') || ';from_me=' || coalesce(w.from_me, 0) || ';group=' || coalesce(w.is_group, 0)
    FROM wa_messages w;

    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    SELECT 'pwa', 'chat:' || c.id, c.sender,
           'PWA (' || coalesce(c.channel, 'pwa') || ') | ' || coalesce(c.sender, ''),
           coalesce(c.message, ''), c.created_at,
           'channel=' || coalesce(c.channel, 'pwa') || ';role=' || coalesce(c.role, '')
    FROM chat_history c;

    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    SELECT 'vault', 'vault:' || v.id, v.entity_ref,
           coalesce(v.doc_type, 'dokumen') || ' | ' || coalesce(v.title, ''),
           coalesce(v.raw_summary, '') || ' ' || coalesce(v.amount, ''),
           v.created_at,
           'amount=' || coalesce(v.amount, '') || ';due=' || coalesce(v.due_date, '')
    FROM vault_items v;

    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    SELECT 'memory', 'mem:' || m.id, null,
           'Memori ' || coalesce(m.category, 'general'), coalesce(m.content, ''),
           m.created_at, 'source=' || coalesce(m.source, '')
    FROM memories m;

    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    SELECT 'knowledge', 'kg:' || k.id, k.entity_name,
           'Knowledge | ' || coalesce(k.entity_name, '') || ' | ' || coalesce(k.relation, ''),
           coalesce(k.value, ''), k.valid_from,
           'type=' || coalesce(k.entity_type, '') || ';source=' || coalesce(k.source, '')
    FROM knowledge_entities k;

    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    SELECT 'debug', 'dbg:' || d.id, d.source_sender,
           'Debug | ' || coalesce(d.title, ''),
           coalesce(d.root_cause, '') || ' => ' || coalesce(d.resolution, ''),
           d.created_at, 'repo=' || coalesce(d.repo, '')
    FROM debug_summaries d;

    INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
    SELECT 'document', 'doc:' || t.id, null,
           coalesce(t.doc_title, 'Dokumen') || ' (hal. ' || coalesce(t.page_number, 1) || ')',
           coalesce(t.content, ''),
           replace(coalesce(t.created_at, datetime('now')), ' ', 'T'),
           'doc_type=' || coalesce(t.doc_type, '')
    FROM tmp_document_memory t;
    `);

    db.exec("UPDATE tm_docs SET ts = replace(ts, ' ', 'T') WHERE kind = 'document' AND ts LIKE '% %';");

    const after = countOf('SELECT COUNT(*) c FROM tm_docs');
    db.prepare("INSERT INTO tm_meta(key,value) VALUES('last_sync',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(new Date().toISOString());
    return { added: after - before, total: after };
}

function rebuildFts() {
    db.exec("INSERT INTO tm_fts(tm_fts) VALUES('rebuild')");
    return { ftsRows: countOf('SELECT COUNT(*) c FROM tm_fts') };
}

function stats() {
    const perKind = db.prepare('SELECT kind, COUNT(*) c FROM tm_docs GROUP BY kind ORDER BY c DESC').all();
    const total = countOf('SELECT COUNT(*) c FROM tm_docs');
    const lastSync = db.prepare("SELECT value FROM tm_meta WHERE key='last_sync'").get()?.value || null;
    const oldest = db.prepare('SELECT MIN(ts) m FROM tm_docs').get()?.m || null;
    const newest = db.prepare('SELECT MAX(ts) m FROM tm_docs').get()?.m || null;
    return { total, perKind, lastSync, oldest, newest };
}

// ---------------------------------------------------------------- EMAIL
function indexEmails(emails = []) {
    if (!Array.isArray(emails) || !emails.length) return { indexed: 0 };
    const stmt = db.prepare(`INSERT OR IGNORE INTO tm_docs(kind, ref, person, title, body, ts, meta)
        VALUES ('email', ?, ?, ?, ?, ?, ?)`);
    let n = 0;
    for (const e of emails) {
        if (!e) continue;
        const ref = 'email:' + (e.uid || (e.date + '|' + e.subject));
        const r = stmt.run(
            ref,
            e.from || null,
            'Email | ' + (e.subject || '(Tanpa Subjek)'),
            e.snippet || e.subject || '',
            e.date || new Date().toISOString(),
            'from=' + (e.from || '') + ';unread=' + (e.unread ? 1 : 0)
        );
        if (r.changes) n++;
    }
    if (n) db.prepare("INSERT INTO tm_meta(key,value) VALUES('last_email_sync',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(new Date().toISOString());
    return { indexed: n };
}

// ---------------------------------------------------------------- QUERY PARSING
const STOP = new Set(['kapan', 'terakhir', 'pertama', 'kali', 'bahas', 'bahasan', 'bahasin', 'membahas',
    'ngomong', 'ngomongin', 'omongin', 'chat', 'chating', 'sama', 'dengan', 'dong', 'bro', 'mbrong',
    'capt', 'gue', 'gw', 'aku', 'lu', 'lo', 'kamu', 'yang', 'itu', 'ini', 'apa', 'apaan', 'berapa', 'brp',
    'minggu', 'bulan', 'tahun', 'lalu', 'hari', 'kemarin', 'kmrn', 'tadi', 'pagi', 'siang', 'sore', 'malam',
    'pernah', 'inget', 'ingat', 'gak', 'ga', 'nggak', 'engga', 'sih', 'ya', 'nya', 'di', 'ke', 'dari', 'untuk',
    'buat', 'terus', 'dan', 'atau', 'ada', 'pesan', 'message', 'riwayat', 'cari', 'carikan', 'tampilkan',
    'lihat', 'liat', 'cek', 'waktu', 'jam', 'tanggal', 'memori', 'memory', 'time', 'machine',
    'soal', 'tentang', 'perihal', 'kalo', 'kalau', 'kan', 'deh', 'aja', 'juga', 'masih', 'udah', 'udh',
    'belum', 'maksud', 'mksd', 'kira', 'kira2', 'sebutin', 'sebutkan', 'kasih', 'tau', 'tahu',
    'terkahir', 'trakhir', 'the', 'what', 'when', 'bikin', 'buatkan', 'pasang', 'fitur', 'modul',
    'implementasi', 'refactor', 'debug', 'error', 'script', 'request', 'permintaan', 'bang', 'kak', 'pak',
    'mas', 'mba', 'mbak', 'kang', 'mana', 'gimana', 'coba', 'tolong']);

function normalizePerson(s = '') {
    return String(s)
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

const PERSON_ALIASES = [
    { aliases: ['kang dian', 'pak nurzaman', 'nurzaman'], target: 'nurzaman' },
    { aliases: ['istri', 'wife', 'my wife'], target: 'my wife' },
    { aliases: ['roby'], target: 'roby' },
    { aliases: ['anwar'], target: 'anwar' },
    { aliases: ['rahmat'], target: 'rahmat' },
    { aliases: ['bagas'], target: 'bagas' },
    { aliases: ['aghni'], target: 'aghni' },
    { aliases: ['mba ila'], target: 'ila' },
    { aliases: ['tante anit'], target: 'anit' },
    { aliases: ['hafidz'], target: 'hafidz' },
    { aliases: ['seful'], target: 'seful' },
    { aliases: ['andhika'], target: 'andhika' }
];

let personCache = { at: 0, list: [] };
function knownPersons() {
    if (Date.now() - personCache.at < 60000 && personCache.list.length) return personCache.list;
    const rows = db.prepare("SELECT person, COUNT(*) c FROM tm_docs WHERE person IS NOT NULL AND person <> '' GROUP BY person").all();
    const map = new Map();
    for (const r of rows) {
        const norm = normalizePerson(r.person);
        if (!norm || norm.length < 3) continue;
        const prev = map.get(norm);
        if (!prev || r.c > prev.c) map.set(norm, { norm, raw: r.person, c: r.c });
    }
    personCache = { at: Date.now(), list: Array.from(map.values()) };
    return personCache.list;
}

function detectPerson(question) {
    const qn = normalizePerson(question);
    if (!qn) return null;
    const padded = ' ' + qn + ' ';
    let best = null;

    for (const a of PERSON_ALIASES) {
        for (const alias of a.aliases) {
            if (padded.includes(' ' + alias + ' ')) {
                return { needle: a.target, via: 'alias:' + alias, score: alias.length + 100 };
            }
        }
    }

    for (const p of knownPersons()) {
        const words = p.norm.split(' ').filter(w => w.length >= 4);
        for (const w of words) {
            if (padded.includes(' ' + w + ' ')) {
                if (!best || w.length > best.score) best = { needle: p.norm, via: w, score: w.length };
            }
        }
        if (p.norm.length >= 5 && padded.includes(' ' + p.norm + ' ')) {
            if (!best || p.norm.length + 10 > best.score) best = { needle: p.norm, via: p.raw, score: p.norm.length + 10 };
        }
    }
    return best;
}

function extractKeywords(question = '') {
    const raw = String(question).toLowerCase()
        .replace(/time[\s-]?machine/g, ' ')
        .replace(/[^\p{L}\p{N}\s.#-]/gu, ' ')
        .split(/\s+/);
    const out = [];
    for (let w of raw) {
        w = w.replace(/^[.#-]+|[.#-]+$/g, '');
        if (!w || w.length < 3) continue;
        if (STOP.has(w)) continue;
        if (!out.includes(w)) out.push(w);
    }
    return out;
}

// ------------------------------------------------------------- TIME RANGE
const WIB_MS = 7 * 3600 * 1000;
function wibDayStart(offsetDays = 0) {
    const nowWib = new Date(Date.now() + WIB_MS);
    const startUtc = Date.UTC(nowWib.getUTCFullYear(), nowWib.getUTCMonth(), nowWib.getUTCDate()) - WIB_MS;
    return startUtc + offsetDays * 86400000;
}

function detectRange(question = '') {
    const q = String(question).toLowerCase();
    const iso = (ms) => new Date(ms).toISOString();
    const now = new Date().toISOString();
    if (/\bkemarin\b|\bkmrn\b/.test(q)) return { label: 'kemarin', from: iso(wibDayStart(-1)), to: iso(wibDayStart(0)) };
    if (/minggu\s+lalu|pekan\s+lalu/.test(q)) return { label: 'minggu lalu (7-14 hari lalu)', from: iso(wibDayStart(-14)), to: iso(wibDayStart(-7)) };
    if (/minggu\s+ini|7\s+hari/.test(q)) return { label: '7 hari terakhir', from: iso(wibDayStart(-7)), to: now };
    if (/bulan\s+lalu/.test(q)) return { label: 'bulan lalu (30-60 hari lalu)', from: iso(wibDayStart(-60)), to: iso(wibDayStart(-30)) };
    if (/bulan\s+ini|30\s+hari/.test(q)) return { label: '30 hari terakhir', from: iso(wibDayStart(-30)), to: now };
    if (/tahun\s+lalu/.test(q)) return { label: 'tahun lalu', from: iso(wibDayStart(-730)), to: iso(wibDayStart(-365)) };
    if (/hari\s+ini|sekarang/.test(q)) return { label: 'hari ini', from: iso(wibDayStart(0)), to: now };
    return null;
}

// ------------------------------------------------------------- SEARCH
function ftsExpr(keywords, op = ' AND ') {
    return keywords.map(k => '"' + k.replace(/"/g, '') + '"*').join(op);
}

function runSearch(matchExpr, { person = null, range = null, limit = 8, order = 'desc' } = {}) {
    const params = [matchExpr];
    let sql = `SELECT d.id, d.kind, d.ref, d.person, d.title, d.ts, d.meta,
                      snippet(tm_fts, 2, '[[', ']]', ' … ', 20) AS snip,
                      bm25(tm_fts, 5.0, 1.5, 1.0) AS rank
               FROM tm_fts JOIN tm_docs d ON d.id = tm_fts.rowid
               WHERE tm_fts MATCH ? AND length(coalesce(d.body,'')) > 0`;
    if (person) { sql += ' AND d.person LIKE ?'; params.push('%' + person + '%'); }
    if (range) { sql += ' AND d.ts >= ? AND d.ts <= ?'; params.push(range.from, range.to); }
    sql += ' ORDER BY d.ts ' + (order === 'asc' ? 'ASC' : 'DESC') + ' LIMIT ?';
    params.push(limit);
    try { return db.prepare(sql).all(...params); } catch (e) { return []; }
}

function countSearch(matchExpr, { person = null, range = null } = {}) {
    const params = [matchExpr];
    let sql = `SELECT COUNT(*) c FROM tm_fts JOIN tm_docs d ON d.id = tm_fts.rowid
               WHERE tm_fts MATCH ? AND length(coalesce(d.body,'')) > 0`;
    if (person) { sql += ' AND d.person LIKE ?'; params.push('%' + person + '%'); }
    if (range) { sql += ' AND d.ts >= ? AND d.ts <= ?'; params.push(range.from, range.to); }
    try { return db.prepare(sql).get(...params)?.c || 0; } catch (e) { return 0; }
}

function runPersonOnly(person, { range = null, limit = 6, order = 'desc' } = {}) {
    const params = ['%' + person + '%'];
    let sql = `SELECT d.id, d.kind, d.ref, d.person, d.title, d.ts, d.meta,
                      substr(coalesce(d.body,''), 1, 200) AS snip, 0 AS rank
               FROM tm_docs d WHERE d.person LIKE ? AND length(coalesce(d.body,'')) > 0`;
    if (range) { sql += ' AND d.ts >= ? AND d.ts <= ?'; params.push(range.from, range.to); }
    sql += ' ORDER BY d.ts ' + (order === 'asc' ? 'ASC' : 'DESC') + ' LIMIT ?';
    params.push(limit);
    try { return db.prepare(sql).all(...params); } catch (e) { return []; }
}

function countPersonOnly(person, range = null) {
    const params = ['%' + person + '%'];
    let sql = `SELECT COUNT(*) c FROM tm_docs WHERE person LIKE ? AND length(coalesce(body,'')) > 0`;
    if (range) { sql += ' AND ts >= ? AND ts <= ?'; params.push(range.from, range.to); }
    try { return db.prepare(sql).get(...params)?.c || 0; } catch (e) { return 0; }
}

function search(question = '', { person = null, range = null, limit = 6, order = 'desc', keywords = null } = {}) {
    const kws = keywords || extractKeywords(question);
    let rows = [];
    if (kws.length) {
        rows = runSearch(ftsExpr(kws, ' AND '), { person, range, limit, order });
        if (!rows.length) rows = runSearch(ftsExpr(kws, ' OR '), { person, range, limit, order });
    }
    let fellBackToPerson = false;
    if (!rows.length && person) { rows = runPersonOnly(person.needle || person, { range, limit, order }); fellBackToPerson = rows.length > 0; }
    let total = 0;
    if (kws.length) total = countSearch(ftsExpr(kws, ' AND '), { person, range }) || countSearch(ftsExpr(kws, ' OR '), { person, range });
    if (!total) total = fellBackToPerson ? countPersonOnly(person.needle || person, range) : rows.length;
    return { rows, keywords: kws, total, person, range, fellBackToPerson };
}

// ------------------------------------------------------------- FORMAT
function fmtDate(ts) {
    if (!ts) return 'tanggal ?';
    const d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(ts) ? ts : ts + 'Z');
    if (isNaN(d.getTime())) return String(ts).slice(0, 16).replace('T', ' ');
    try {
        const s = new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: false
        }).format(d);
        return s.replace(/\./g, ':') + ' WIB';
    } catch (e) { return d.toISOString(); }
}

function cleanSnippet(s = '') {
    return String(s).replace(/\s+/g, ' ').trim();
}

function formatResults(res, _question = '') {
    const { rows, keywords, total, person, range } = res;
    const st = stats();
    const kwLabel = keywords.length ? keywords.join(', ') : '(tanpa kata kunci)';
    if (!rows.length) {
        return '🕰️ **Time-Machine Memory** — nggak nemu jejak "' + kwLabel + '"' +
            (person ? ' dari **' + (person.needle || person) + '**' : '') +
            (range ? ' di rentang ' + range.label : '') +
            '.\nIndex sekarang: **' + st.total + '** dokumen (' + st.perKind.map(k => k.kind + ':' + k.c).join(', ') + '). Coba kata kunci lain.';
    }
    const lines = [];
    lines.push('🕰️ **Time-Machine Memory** — ' + rows.length + ' jejak (dari ' + total + ' hit, 0 token AI)');
    if (person) lines.push('👤 Filter orang: **' + (person.needle || person) + '**');
    if (range) lines.push('📅 Rentang: **' + range.label + '**');
    lines.push('');
    rows.forEach((r, i) => {
        const kind = KIND_LABEL[r.kind] || r.kind;
        const who = r.person && String(r.person).trim() ? ' · ' + String(r.person).trim() : '';
        lines.push('**' + (i + 1) + '. ' + fmtDate(r.ts) + '** · ' + kind + who);
        lines.push('> ' + cleanSnippet(r.snip));
        lines.push('  ↳ `' + r.ref + '`');
    });
    const first = rows[0];
    lines.push('');
    lines.push('📌 Paling relevan/terbaru: **' + fmtDate(first.ts) + '**' + (first.person ? ' · ' + first.person : '') + ' (' + (KIND_LABEL[first.kind] || first.kind) + ')');
    return lines.join('\n');
}

// ------------------------------------------------------------- INTENT GATE
function isTimeMachineQuery(question = '') {
    const q = String(question).trim();
    if (!q || q.length < 6) return false;

    // Jangan bajak permintaan development/fitur
    const devIntent = /(bikin|buat(?:kan)?|pasang(?:in)?|tambah(?:in|kan))\s+(fitur|modul|script|tool|endpoint|api|tabel|database)|request\s+(?:time|fitur)|kerjakan\s+task|audit\s+repo/i;
    if (devIntent.test(q)) return false;

    const patterns = [
        /kapan\s+(?:terakhir|pertama|sih|ya|kali)/i,
        /(?:terakhir|pertama)\s+(?:kali\s+)?(?:bahas|ngomong|ngobrol|chat|omongin|kirim|dapet|terima|bilang|nyebut)/i,
        /(?:bahas|ngomong|ngobrol|omongin)\w*\s+(?:soal|tentang|perihal)\s+\S+/i,
        /(?:inget|ingat)\s+(?:gak|ga|nggak|ngga)?\s*(?:kapan|waktu|pernah|soal|kalau|pas)\b/i,
        /^(?:cari|carikan|tampilkan|lihat|liat|cek)\s+(?:pesan|chat|riwayat|jejak|memori)/i,
        /riwayat|jejak\s+pesan/i,
        /time[\s-]?machine/i,
        /(?:harga|ongkir|biaya|nilai|tarif|rate).*(?:minggu|bulan|tahun|kemarin|lalu|terakhir)/i
    ];
    if (!patterns.some(p => p.test(q))) return false;

    const kws = extractKeywords(q);
    const person = detectPerson(q);
    return Boolean(kws.length || person);
}

// ------------------------------------------------------------- ANSWER
function tryAnswer(question = '', { limit = 5 } = {}) {
    if (!isTimeMachineQuery(question)) return null;
    const person = detectPerson(question);
    const range = detectRange(question);
    const kws = extractKeywords(question);
    const order = /pertama|awal|dulu/i.test(question) && !/terakhir/i.test(question) ? 'asc' : 'desc';
    const res = search(question, { person, range, limit, order, keywords: kws });
    return {
        handled: true,
        reply: formatResults(res, question),
        meta: {
            keywords: res.keywords,
            person: person ? person.needle : null,
            personVia: person ? person.via : null,
            range: range ? range.label : null,
            total: res.total,
            shown: res.rows.length,
            order
        }
    };
}

module.exports = {
    init: () => ({ ok: true }),
    backfillSources,
    rebuildFts,
    stats,
    indexEmails,
    search,
    tryAnswer,
    isTimeMachineQuery,
    detectPerson,
    detectRange,
    extractKeywords,
    fmtDate,
    db
};

// ------------------------------------------------------------- CLI
if (require.main === module) {
    const arg = process.argv.slice(2).join(' ').trim();
    if (!arg || arg === 'sync') {
        const b = backfillSources();
        const rb = rebuildFts();
        console.log('BACKFILL', JSON.stringify(b), 'FTS', JSON.stringify(rb));
        console.log('STATS', JSON.stringify(stats(), null, 2));
    } else if (arg === 'stats') {
        console.log(JSON.stringify(stats(), null, 2));
    } else {
        const out = tryAnswer(arg);
        console.log(out ? out.reply : '(bukan query time-machine)');
        if (out) console.log('\nMETA', JSON.stringify(out.meta));
    }
}