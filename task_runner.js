// task_runner.js — Long-running task queue + worker untuk Jambrong
// Basis: node:sqlite (DatabaseSync) -> nol dependency baru
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'jarvis_memory.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
CREATE TABLE IF NOT EXISTS agent_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  goal TEXT,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | running | done | failed | paused
  priority INTEGER NOT NULL DEFAULT 5,
  attempts INTEGER NOT NULL DEFAULT 0,
  progress TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_task_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  step_no INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_status ON agent_tasks(status, priority);
`);

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function addTask(title, goal = '', priority = 5) {
  const r = db.prepare(
    `INSERT INTO agent_tasks (title, goal, status, priority, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?, ?)`
  ).run(title, goal, priority, now(), now());
  return Number(r.lastInsertRowid);
}

function listTasks(status = null) {
  const sql = status
    ? `SELECT * FROM agent_tasks WHERE status = ? ORDER BY priority DESC, id DESC LIMIT 50`
    : `SELECT * FROM agent_tasks ORDER BY id DESC LIMIT 50`;
  return status ? db.prepare(sql).all(status) : db.prepare(sql).all();
}

function getTask(id) {
  return db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(id);
}

function setProgress(id, note) {
  db.prepare(`UPDATE agent_tasks SET progress = ?, updated_at = ? WHERE id = ?`).run(note, now(), id);
  const t = getTask(id);
  const n = db.prepare(`SELECT COUNT(*) AS c FROM agent_task_steps WHERE task_id = ?`).get(id).c + 1;
  db.prepare(`INSERT INTO agent_task_steps (task_id, step_no, note, created_at) VALUES (?, ?, ?, ?)`)
    .run(id, n, note, now());
}

function setStatus(id, status, result = null) {
  if (result === null) {
    db.prepare(`UPDATE agent_tasks SET status = ?, updated_at = ? WHERE id = ?`).run(status, now(), id);
  } else {
    db.prepare(`UPDATE agent_tasks SET status = ?, result = ?, updated_at = ? WHERE id = ?`).run(status, result, now(), id);
  }
}

// Requeue: balikin task (failed/paused/done) ke antrean pending biar diambil worker lagi
function requeueTask(id) {
  const t = getTask(id);
  if (!t) return { ok: false, message: 'task tidak ditemukan: ' + id };
  if (t.status === 'running') return { ok: false, message: 'task sedang berjalan, tidak bisa di-requeue' };
  db.prepare(
    `UPDATE agent_tasks SET status = 'pending', result = NULL, progress = NULL, updated_at = ? WHERE id = ?`
  ).run(now(), id);
  return { ok: true, id: Number(id), prev: t.status };
}

// ---------- Handler registry ----------
const handlers = new Map();
function registerHandler(name, fn) { handlers.set(name, fn); }

let running = false;

async function runOne(handlerName) {
  const task = db.prepare(
    `SELECT * FROM agent_tasks WHERE status = 'pending' ORDER BY priority DESC, id ASC LIMIT 1`
  ).get();
  if (!task) return { ok: false, message: 'no pending task' };
  const handler = handlers.get(handlerName);
  if (!handler) return { ok: false, message: 'handler tidak terdaftar: ' + handlerName };

  db.prepare(`UPDATE agent_tasks SET status='running', attempts=attempts+1, updated_at=? WHERE id=?`).run(now(), task.id);
  const ctx = {
    task,
    progress: (note) => { setProgress(task.id, note); console.log(`[task#${task.id}] ${note}`); },
  };
  try {
    const out = await handler(task, ctx);
    setStatus(task.id, 'done', typeof out === 'string' ? out : JSON.stringify(out ?? {}));
    console.log(`[task#${task.id}] DONE`);
    return { ok: true, id: task.id };
  } catch (e) {
    setStatus(task.id, 'failed', String(e && e.stack ? e.stack : e).slice(0, 2000));
    console.log(`[task#${task.id}] FAILED: ${e.message}`);
    return { ok: false, id: task.id, message: e.message };
  }
}

// Worker loop: jalan terus, tiap POLL_MS cek antrean. Cocok buat task panjang.
function recoverStaleRunningTasks() {
  const res = db.prepare(
    `UPDATE agent_tasks SET status = 'pending', progress = COALESCE(progress, '') || ' [Auto-recovered after server restart]', updated_at = ? WHERE status = 'running'`
  ).run(now());
  if (res.changes > 0) {
    console.log(`[task_runner] Auto-recovered ${res.changes} stale running task(s) -> pending`);
  }
  return res.changes;
}

function startWorker(handlerName, pollMs = 15000) {
  if (running) return;
  running = true;
  recoverStaleRunningTasks();
  console.log(`[task_runner] worker aktif (handler=${handlerName}, poll=${pollMs}ms)`);
  const tick = async () => {
    try { await runOne(handlerName); } catch (e) { console.log('[task_runner] tick err: ' + e.message); }
    setTimeout(tick, pollMs);
  };
  setTimeout(tick, 1000);
}

module.exports = {
  DB_PATH, addTask, listTasks, getTask, setProgress, setStatus, requeueTask,
  registerHandler, runOne, startWorker,
};

// ---------- CLI ----------
if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'add') {
    const id = addTask(args[0] || 'tanpa judul', args.slice(1).join(' '));
    console.log('Task ditambah, id=' + id);
  } else if (cmd === 'list') {
    for (const t of listTasks()) {
      console.log(`#${t.id} [${t.status}] (p${t.priority}) ${t.title} :: ${t.progress || '-'}`);
    }
  } else if (cmd === 'show') {
    console.log(JSON.stringify(getTask(Number(args[0])), null, 2));
  } else if (cmd === 'requeue') {
    const r = requeueTask(Number(args[0]));
    console.log(JSON.stringify(r));
  } else {
    console.log('Pemakaian: node task_runner.js add "judul" "goal" | list | show <id> | requeue <id>');
  }
}
