'use strict';
/* ============================================================================
 *  晓问校园 · AI 校园智能问答助手  —  服务端
 *  ---------------------------------------------------------------------------
 *  零依赖：只用 Node 内置模块（http / sqlite / crypto / fs），无需 npm install。
 *  启动：node server.js      （或 npm start）
 *  数据库：默认 SQLite（开箱即用），config/database.json 里可切换到 MySQL / PG
 * ==========================================================================*/

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Workbench } = require('./workbench');
const { AIConfigStore, callChat, testConnection } = require('./ai');
const { parseXlsx, parseCsv, decodeText, gridToCourses, rowsToText } = require('./schedule-file');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(ROOT, 'config', 'database.json');
const KB_FILE = path.join(ROOT, 'data', 'kb.json');
const SCHEMA_FILE = path.join(ROOT, 'db', 'schema.sql');

const SESSION_TTL = 12 * 60 * 60 * 1000;
/* 与 main.js 的 SERVER_BUILD 保持一致：版本不一致时桌面端会重启旧服务 */
const BUILD = '2026-12-04-ai-3';

/* 学习工作台：课表 / 待办 / 今日安排 / 知识点（本地优先，落 data/workbench.json） */
const WB = new Workbench(ROOT);

/* AI 模型配置：按用户隔离，Key 加密保存在 data/ai-config.json */
const AI = new AIConfigStore(ROOT);

/* ========================================================================== *
 *  1. 配置读写
 * ========================================================================== */

function readConfig() {
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  return JSON.parse(raw);
}

function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

/* ========================================================================== *
 *  2. 数据库适配层
 *     —— 想接自己的数据库，只需要在这里加一个 Adapter（见 MysqlAdapter 示例）
 *     统一接口：init / ping / createUser / findUserByNo / findUserById /
 *              touchLogin / addConversation / listConversations / countUsers / stats
 * ========================================================================== */

class SqliteAdapter {
  constructor(cfg) {
    this.cfg = cfg;
    this.kind = 'sqlite';
    this.displayName = 'SQLite（本地文件）';
    this.target = cfg.file;
    this.db = null;
  }

  async init() {
    const { DatabaseSync } = require('node:sqlite');
    const file = path.resolve(ROOT, this.cfg.file || './db/app.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.target = path.relative(ROOT, file);
    this.db = new DatabaseSync(file);
    const schema = fs.readFileSync(SCHEMA_FILE, 'utf8');
    this.db.exec(schema);
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  async ping() {
    this.db.prepare('SELECT 1 AS ok').get();
    return true;
  }

  async createUser(u) {
    const stmt = this.db.prepare(
      `INSERT INTO users (student_no, name, college, grade, password_hash, role)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const r = stmt.run(u.studentNo, u.name, u.college || '', u.grade || '', u.passwordHash, u.role || 'student');
    return Number(r.lastInsertRowid);
  }

  async findUserByNo(no) {
    return this.db.prepare('SELECT * FROM users WHERE student_no = ?').get(String(no)) || null;
  }

  async findUserById(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) || null;
  }

  async touchLogin(id) {
    this.db.prepare(`UPDATE users SET last_login_at = datetime('now','localtime') WHERE id = ?`).run(Number(id));
  }

  async addConversation(c) {
    const stmt = this.db.prepare(
      `INSERT INTO conversations (user_id, question, kb_id, page, chapter) VALUES (?, ?, ?, ?, ?)`
    );
    const r = stmt.run(Number(c.userId), c.question, c.kbId || null, c.page || null, c.chapter || null);
    return Number(r.lastInsertRowid);
  }

  async listConversations(userId, limit = 20) {
    return this.db.prepare(
      `SELECT id, question, kb_id AS kbId, page, chapter, created_at AS createdAt
       FROM conversations WHERE user_id = ? ORDER BY id DESC LIMIT ?`
    ).all(Number(userId), Number(limit));
  }

  async countUsers() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  }

  async stats() {
    const users = this.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    const conv = this.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
    const top = this.db.prepare(
      `SELECT kb_id AS kbId, COUNT(*) AS n FROM conversations
       WHERE kb_id IS NOT NULL GROUP BY kb_id ORDER BY n DESC LIMIT 5`
    ).all();
    const schema = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    ).all().map(r => r.name);
    return { users, conversations: conv, topQuestions: top, tables: schema, version: 'SQLite' };
  }

  async close() {
    try { this.db && this.db.close(); } catch (_) {}
    this.db = null;
  }
}

/* -------- MySQL / PostgreSQL：位置已留好，装好驱动 + 改 config 即可 -------- */

const MYSQL_DDL = [
  `CREATE TABLE IF NOT EXISTS users (
     id INT AUTO_INCREMENT PRIMARY KEY,
     student_no VARCHAR(32) NOT NULL UNIQUE,
     name VARCHAR(64) NOT NULL,
     college VARCHAR(128) DEFAULT '',
     grade VARCHAR(32) DEFAULT '',
     password_hash VARCHAR(255) NOT NULL,
     role VARCHAR(16) NOT NULL DEFAULT 'student',
     status VARCHAR(16) NOT NULL DEFAULT 'active',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     last_login_at DATETIME NULL
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS conversations (
     id INT AUTO_INCREMENT PRIMARY KEY,
     user_id INT NOT NULL,
     question TEXT NOT NULL,
     kb_id VARCHAR(64) NULL,
     page INT NULL,
     chapter VARCHAR(255) NULL,
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     INDEX idx_conv_user (user_id, id),
     CONSTRAINT fk_conv_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS audit_log (
     id INT AUTO_INCREMENT PRIMARY KEY,
     user_id INT NULL,
     action VARCHAR(64) NOT NULL,
     detail TEXT NULL,
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

class MysqlAdapter {
  constructor(cfg) {
    this.cfg = cfg;
    this.kind = 'mysql';
    this.displayName = 'MySQL';
    this.target = `${cfg.host}:${cfg.port}/${cfg.database}`;
    this.pool = null;
  }

  static async driver() {
    try {
      return require('mysql2/promise');
    } catch (_) {
      throw new Error('未安装 mysql2 驱动。请先执行：npm i mysql2');
    }
  }

  async init() {
    const mysql = await MysqlAdapter.driver();
    this.pool = mysql.createPool({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.cfg.database,
      charset: this.cfg.charset || 'utf8mb4',
      waitForConnections: true,
      connectionLimit: 10
    });
    for (const sql of MYSQL_DDL) await this.pool.query(sql);
  }

  async ping() {
    await this.pool.query('SELECT 1');
    return true;
  }

  async createUser(u) {
    const [r] = await this.pool.query(
      `INSERT INTO users (student_no, name, college, grade, password_hash, role)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [u.studentNo, u.name, u.college || '', u.grade || '', u.passwordHash, u.role || 'student']
    );
    return r.insertId;
  }

  async findUserByNo(no) {
    const [rows] = await this.pool.query('SELECT * FROM users WHERE student_no = ? LIMIT 1', [String(no)]);
    return rows[0] || null;
  }

  async findUserById(id) {
    const [rows] = await this.pool.query('SELECT * FROM users WHERE id = ? LIMIT 1', [Number(id)]);
    return rows[0] || null;
  }

  async touchLogin(id) {
    await this.pool.query('UPDATE users SET last_login_at = NOW() WHERE id = ?', [Number(id)]);
  }

  async addConversation(c) {
    const [r] = await this.pool.query(
      `INSERT INTO conversations (user_id, question, kb_id, page, chapter) VALUES (?, ?, ?, ?, ?)`,
      [Number(c.userId), c.question, c.kbId || null, c.page || null, c.chapter || null]
    );
    return r.insertId;
  }

  async listConversations(userId, limit = 20) {
    const [rows] = await this.pool.query(
      `SELECT id, question, kb_id AS kbId, page, chapter, created_at AS createdAt
       FROM conversations WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
      [Number(userId), Number(limit)]
    );
    return rows;
  }

  async countUsers() {
    const [rows] = await this.pool.query('SELECT COUNT(*) AS n FROM users');
    return rows[0].n;
  }

  async stats() {
    const [[u]] = await this.pool.query('SELECT COUNT(*) AS n FROM users');
    const [[c]] = await this.pool.query('SELECT COUNT(*) AS n FROM conversations');
    const [top] = await this.pool.query(
      `SELECT kb_id AS kbId, COUNT(*) AS n FROM conversations
       WHERE kb_id IS NOT NULL GROUP BY kb_id ORDER BY n DESC LIMIT 5`
    );
    const [tables] = await this.pool.query(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name`,
      [this.cfg.database]
    );
    return {
      users: u.n,
      conversations: c.n,
      topQuestions: top,
      tables: tables.map(t => t.name),
      version: 'MySQL'
    };
  }

  async close() {
    try { this.pool && await this.pool.end(); } catch (_) {}
    this.pool = null;
  }
}

class PostgresAdapter {
  constructor(cfg) {
    this.cfg = cfg;
    this.kind = 'postgres';
    this.displayName = 'PostgreSQL';
    this.target = (cfg.connectionString || '').replace(/:[^:@]*@/, ':****@');
    this.pool = null;
  }

  static async driver() {
    try {
      return require('pg');
    } catch (_) {
      throw new Error('未安装 pg 驱动。请先执行：npm i pg');
    }
  }

  async init() {
    const { Pool } = await PostgresAdapter.driver();
    this.pool = new Pool({ connectionString: this.cfg.connectionString });
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        student_no VARCHAR(32) NOT NULL UNIQUE,
        name VARCHAR(64) NOT NULL,
        college VARCHAR(128) DEFAULT '',
        grade VARCHAR(32) DEFAULT '',
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(16) NOT NULL DEFAULT 'student',
        status VARCHAR(16) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        last_login_at TIMESTAMP NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        kb_id VARCHAR(64),
        page INTEGER,
        chapter VARCHAR(255),
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id, id DESC);
    `);
  }

  async ping() { await this.pool.query('SELECT 1'); return true; }

  async createUser(u) {
    const r = await this.pool.query(
      `INSERT INTO users (student_no, name, college, grade, password_hash, role)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [u.studentNo, u.name, u.college || '', u.grade || '', u.passwordHash, u.role || 'student']
    );
    return r.rows[0].id;
  }

  async findUserByNo(no) {
    const r = await this.pool.query('SELECT * FROM users WHERE student_no = $1 LIMIT 1', [String(no)]);
    return r.rows[0] || null;
  }

  async findUserById(id) {
    const r = await this.pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [Number(id)]);
    return r.rows[0] || null;
  }

  async touchLogin(id) {
    await this.pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [Number(id)]);
  }

  async addConversation(c) {
    const r = await this.pool.query(
      `INSERT INTO conversations (user_id, question, kb_id, page, chapter)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [Number(c.userId), c.question, c.kbId || null, c.page || null, c.chapter || null]
    );
    return r.rows[0].id;
  }

  async listConversations(userId, limit = 20) {
    const r = await this.pool.query(
      `SELECT id, question, kb_id AS "kbId", page, chapter, created_at AS "createdAt"
       FROM conversations WHERE user_id = $1 ORDER BY id DESC LIMIT $2`,
      [Number(userId), Number(limit)]
    );
    return r.rows;
  }

  async countUsers() {
    const r = await this.pool.query('SELECT COUNT(*)::int AS n FROM users');
    return r.rows[0].n;
  }

  async stats() {
    const u = await this.pool.query('SELECT COUNT(*)::int AS n FROM users');
    const c = await this.pool.query('SELECT COUNT(*)::int AS n FROM conversations');
    const t = await this.pool.query(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema='public' ORDER BY table_name`
    );
    return {
      users: u.rows[0].n,
      conversations: c.rows[0].n,
      topQuestions: [],
      tables: t.rows.map(r => r.name),
      version: 'PostgreSQL'
    };
  }

  async close() {
    try { this.pool && await this.pool.end(); } catch (_) {}
    this.pool = null;
  }
}

/* —— 驱动工厂：新增数据库类型，在这里加一个分支即可 —— */
function buildAdapter(cfg) {
  switch (cfg.driver) {
    case 'sqlite': return new SqliteAdapter(cfg.sqlite || {});
    case 'mysql': return new MysqlAdapter(cfg.mysql || {});
    case 'postgres': return new PostgresAdapter(cfg.postgres || {});
    default: throw new Error(`不支持的数据库类型：${cfg.driver}`);
  }
}

/* —— 当前运行中的连接状态 —— */
const dbState = {
  adapter: null,
  driver: null,
  connected: false,
  error: null,
  since: null
};

async function activateDatabase(cfg) {
  const adapter = buildAdapter(cfg);
  await adapter.init();
  await adapter.ping();
  if (dbState.adapter) await dbState.adapter.close();
  dbState.adapter = adapter;
  dbState.driver = adapter.kind;
  dbState.connected = true;
  dbState.error = null;
  dbState.since = new Date().toISOString();
  return adapter;
}

/* ========================================================================== *
 *  3. 密码与会话
 * ========================================================================== */

function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(pwd, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(test, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const sessions = new Map(); // token -> { userId, exp }

function createSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { userId, exp: Date.now() + SESSION_TTL });
  return token;
}

function getSessionUserId(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = sessions.get(token);
  if (!s) return null;
  if (s.exp < Date.now()) { sessions.delete(token); return null; }
  return s.userId;
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    studentNo: u.student_no,
    name: u.name,
    college: u.college,
    grade: u.grade,
    role: u.role,
    createdAt: u.created_at,
    lastLoginAt: u.last_login_at
  };
}

/* ========================================================================== *
 *  4. 知识库检索
 * ========================================================================== */

let KB = { items: [], chapters: [] };
try {
  KB = JSON.parse(fs.readFileSync(KB_FILE, 'utf8'));
} catch (e) {
  console.warn('[warn] data/kb.json 读取失败：', e.message);
}

/* 精修答案的命中门槛：按关键词长度计分，避免「竞赛」这种宽泛词把整条抢走 */
const MIN_SCORE = 3;

function matchQuestion(question) {
  const q = String(question || '').trim();
  if (!q) return { item: null, score: 0 };

  let best = null;
  let score = 0;
  for (const item of KB.items) {
    let s = 0;
    for (const kw of item.kw || []) {
      if (kw && q.includes(kw)) s += kw.length;   // 关键词越长越具体，得分越高
    }
    if (item.title && q.includes(item.title)) s += 4;
    if (s > score) { score = s; best = item; }
  }
  if (score < MIN_SCORE) return { item: null, score };
  return { item: best, score };
}

/* 没命中时给出的人工兜底建议 */
function suggestQuestions(n = 4) {
  return KB.items.slice(0, n).map(it => it.q);
}

/* ========================================================================== *
 *  4.1 全书条款索引（48 项制度 / 956 条）
 *      KB 里是精修过的「结构化答案」，这里兜底覆盖整本手册的原文检索。
 * ========================================================================== */

let MANUAL = { blocks: [], docs: [] };
try {
  MANUAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'manual-blocks.json'), 'utf8'));
  console.log(`[index] 手册条款索引：${MANUAL.blocks.length} 条 / ${MANUAL.docs.length} 项制度`);
} catch (e) {
  console.warn('[warn] manual-blocks.json 读取失败：', e.message);
}

/* 中文检索：不用 2-gram（噪声太大，会把"几点开门"匹配到实习规程），
   改为「去疑问词 → 关键词片段 → 精确包含」打分。 */

const STOP_WORDS = [
  '什么', '怎么样', '怎么', '如何', '为什么', '哪些', '哪个', '多少', '几个', '几本',
  '可以', '能够', '需要', '应该', '请问', '一下', '是不是', '有没有',
  '关于', '有关', '相关', '规定', '办法',
  '吗', '呢', '吧', '啊', '呀', '的', '了',
  '能', '要', '会', '想', '去', '给', '让', '把', '被',
  '我', '你', '他', '她', '它', '们', '这', '那', '些', '个'
];

/* 口语 → 条文用词，解决「当兵」对不上「应征入伍」这类问题 */
const SYNONYMS = {
  '当兵': ['入伍', '参军', '应征', '征兵'],
  '参军': ['入伍', '当兵', '应征', '征兵'],
  '征兵': ['应征', '入伍', '应征入伍', '服兵役'],
  '入伍': ['应征', '征兵', '服兵役'],
  '应征': ['征兵', '入伍'],
  '退伍': ['退役'],
  '退役': ['退伍'],
  '挂科': ['补考', '重修', '不及格'],
  '没过': ['不及格', '重修', '补考'],
  '旷课': ['缺勤', '缺课', '逃课'],
  '宿舍': ['寝室', '公寓'],
  '学费': ['收费', '缴费'],
  '入党': ['党员', '推优'],
  '心理': ['心理健康', '咨询'],
  '医保': ['医疗', '保险'],
  '社团': ['学生社团', '学生组织'],
  '补助': ['资助', '助学金', '困难'],
  '请假': ['销假', '批假', '准假']
};

function extractKeywords(q) {
  let s = q;
  for (const w of STOP_WORDS) s = s.split(w).join('\u0001');
  return s.split('\u0001').map(x => x.trim()).filter(x => x.length >= 2);
}

function variantsOf(kw) {
  const out = [kw];
  for (const k of Object.keys(SYNONYMS)) {
    if (kw.includes(k)) out.push(...SYNONYMS[k]);
  }
  return out;
}

/* 二元组覆盖率：容忍措辞差异（「关于毕业生离校规定」vs「关于毕业生离校的若干规定」） */
function bigramRatio(hay, kw) {
  if (!hay || kw.length < 3) return 0;
  let hit = 0, total = 0;
  for (let i = 0; i + 2 <= kw.length; i++) {
    total++;
    if (hay.includes(kw.slice(i, i + 2))) hit++;
  }
  return total ? hit / total : 0;
}

/* 命中完整片段得满分；同义词次之；否则按二元组覆盖率打折 */
function partialHit(text, kw) {
  if (text.includes(kw)) return 1;
  for (const v of variantsOf(kw)) {
    if (v === kw) continue;
    if (text.includes(v)) return 0.9;
    const r = bigramRatio(text, v);
    if (r >= 0.6) return r;
  }
  return bigramRatio(text, kw);
}

const FT_MIN = 0.45; // 低于此分视为没找到

/** 给全书条款打分并按相关度排序（searchManual / AI 上下文共用） */
function rankManual(question) {
  const q = String(question || '').replace(/[\s，。？！、；：“”‘’（）()《》,.!?;:]/g, '');
  if (q.length < 2) return [];
  const kws = extractKeywords(q);
  if (!kws.length) return [];

  const totalLen = kws.reduce((a, k) => a + k.length, 0);
  const ranked = [];
  for (const b of MANUAL.blocks) {
    const text = b.text || '';
    const doc = b.doc || '';
    const chapter = b.chapter || '';
    let hit = 0;
    for (const k of kws) {
      let v = partialHit(text, k);
      // 制度名 / 章节名也参与：「校外竞赛认定」这种词往往只出现在章节标题里
      if (v < 1 && doc.includes(k)) v = 1;
      else if (v < 0.9) {
        const cr = Math.max(bigramRatio(doc, k), bigramRatio(chapter, k) * 0.95);
        if (cr > v) v = cr;
      }
      hit += k.length * v;
    }
    let score = hit / totalLen;
    if (score > 0) {
      if (kws.some((k) => doc.includes(k))) score += 0.15;        // 命中所属制度名，显著加分
      if (kws.some((k) => chapter.includes(k))) score += 0.08;    // 命中所属章节名
      if (doc.includes('琼台师范学院')) score += 0.02;           // 本校制度优先
    }
    if (score > 0) ranked.push({ block: b, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

function toFulltext(block, score) {
  return {
    mode: 'fulltext',
    id: 'ft-' + block.id,
    title: `${block.doc} · ${block.art}`,
    doc: block.doc,
    art: block.art,
    page: block.page,
    chapter: block.chapter || '',
    text: block.text,
    score: Number(score.toFixed(3))
  };
}

function searchManual(question) {
  const ranked = rankManual(question);
  if (!ranked.length || ranked[0].score < FT_MIN) return null;
  return toFulltext(ranked[0].block, ranked[0].score);
}

/** 取相关度最高的若干条款，供 AI 组织答案时参考 */
function searchManualTop(question, limit = 3) {
  const ranked = rankManual(question);
  const out = [];
  for (const item of ranked) {
    if (out.length >= limit) break;
    if (item.score < FT_MIN * 0.75) break;
    out.push(toFulltext(item.block, item.score));
  }
  return out;
}

/* ========================================================================== *
 *  4.2 知识库导入：上传新版规定 PDF，自动切条并入索引
 * ========================================================================== */

function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from('--' + (m[1] || m[2]).trim(), 'utf8');
  const parts = [];
  let idx = buf.indexOf(boundary);

  while (idx !== -1) {
    let start = idx + boundary.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    start += 2; // 跳过 \r\n
    const next = buf.indexOf(boundary, start);
    if (next === -1) break;

    const chunk = buf.slice(start, next - 2);
    const sep = chunk.indexOf('\r\n\r\n');
    if (sep !== -1) {
      const head = chunk.slice(0, sep).toString('utf8');
      const body = chunk.slice(sep + 4);
      const fn = /filename="([^"]*)"/.exec(head);
      const nm = /name="([^"]*)"/.exec(head);
      parts.push({
        name: nm ? nm[1] : '',
        filename: fn ? fn[1] : '',
        data: body
      });
    }
    idx = next;
  }
  return parts;
}

async function extractPdfPages(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    disableFontFace: true
  }).promise;

  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const text = content.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim();
    pages.push(text);
  }
  return pages;
}

/* 与 tools/build-index.py 相同的切分规则，输出物理页码 */
function splitArticleBlocks(pages) {
  const full = pages.join('\n');
  const offsets = [];
  let pos = 0;
  for (const p of pages) { offsets.push(pos); pos += p.length + 1; }

  const pageAt = (off) => {
    let lo = 0, hi = offsets.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= off) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return ans + 1;
  };

  const PATTERNS = [
    /第[一二三四五六七八九十百零〇]{1,8}条/g,
    /(?:(?<=[。；：！？\n])|^)\s*[一二三四五六七八九十]{1,3}\s*、/gm,
    /(?:(?<=[。；：！？\n])|^)\s*[（(][一二三四五六七八九十]{1,3}[）)]/gm,
    /(?:(?<=[。；：！？\n])|^)\s*\d{1,2}\s*[、.．]/gm
  ];

  for (const re of PATTERNS) {
    const marks = [...full.matchAll(re)].map((m) => ({ pos: m.index, label: m[0].trim() }));
    if (marks.length >= 3) {
      return marks.map((mk, i) => {
        const end = i + 1 < marks.length ? marks[i + 1].pos : full.length;
        return { art: mk.label, page: pageAt(mk.pos), text: full.slice(mk.pos, end).trim() };
      }).filter((b) => b.text.length >= 25);
    }
  }

  // 没有编号：按段落
  const out = [];
  let cur = '';
  let startOff = 0;
  let off = 0;
  for (const line of full.split('\n')) {
    if (!cur) startOff = off;
    cur += line;
    off += line.length + 1;
    if (cur.length >= 320) { out.push({ text: cur, page: pageAt(startOff) }); cur = ''; }
  }
  if (cur.trim()) out.push({ text: cur, page: pageAt(startOff) });

  return out.filter((c) => c.text.trim().length >= 30)
    .map((c, i) => ({ art: `第 ${i + 1} 段`, page: c.page, text: c.text.trim().slice(0, 1800) }));
}

function readRawBody(req, limit = 100 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('文件太大（上限 100MB）')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* 统一检索：先精修答案，再全文兜底 */
function resolveAnswer(question) {
  const { item, score } = matchQuestion(question);
  if (item) return { item: { ...item, mode: 'kb' }, score };
  const ft = searchManual(question);
  if (ft) return { item: ft, score: ft.score };
  return { item: null, score };
}

/* ========================================================================== *
 *  4.3 AI 回答：把检索到的手册条款 + 工作台快照交给模型组织答案
 *      —— 页码只允许来自检索结果；模型编造的页码会被移除
 * ========================================================================== */

const AI_SYSTEM_PROMPT = `你是「晓问校园」的 AI 学习助理，服务对象是琼台师范学院的学生。
回答要求：
1. 用简体中文，先给结论，再分点说明；语气像耐心的学长学姐，简洁、可执行。
2. 校园规章、办事流程类问题：优先依据下面提供的《学生手册》条款回答，并在相应句子后用 [P页码] 标注；页码只能使用提供的页码，不得编造。
3. 如果条款不足以回答，或者根本没有提供条款：先明确说「学生手册中没有找到直接依据」，再基于常识给出一般性建议，并提醒以学校正式通知或对应部门的解释为准；不要编造条款或页码。
4. 日常聊天、学习建议、通用知识类问题：正常回答，不必引用手册，也不要强行说「手册没找到」。
5. 可以结合今日课程、待办、考试、成绩等上下文给建议；不要编造课程、成绩或考试信息。
6. 不要输出表格，不要使用 HTML；可以用短标题、列表和加粗。`;

/** 是否属于校园规章 / 办事流程类问题（决定是否做手册检索与引用） */
function looksCampusPolicy(question) {
  const q = String(question || '');
  return /(学生手册|学校|学院|校区|规章|规定|办法|制度|条例|处分|违纪|作弊|学籍|休学|复学|退学|转专业|毕业|学位|奖学|助学|资助|困难认定|宿舍|住宿|门禁|请假|旷课|考勤|征兵|入伍|退役|学费|缴费|社团|入党|志愿|第二课堂|学分认定|实习|论文|医保|申诉|学生证|校园卡|图书馆|食堂|校历|开学|放假|补考|重修|考试纪律|考场)/.test(q);
}

const EXPANSION_CACHE = new Map();
const EXPANSION_TTL = 30 * 60 * 1000;

function parseExpansions(text) {
  const raw = String(text || '');
  const bracket = raw.match(/\[[\s\S]*\]/);
  let list = [];
  if (bracket) {
    try { list = JSON.parse(bracket[0]); } catch (_) {}
  }
  if (!Array.isArray(list) || !list.length) list = raw.split(/[,，、\n]/);
  return [...new Set(list
    .map((s) => String(s).trim().replace(/^["'“”]|["'“”]$/g, ''))
    .filter((s) => s.length >= 2 && s.length <= 24))].slice(0, 10);
}

/** AI 查询扩展：把口语问题改写成手册里的制度用语，缓解同义词漏检 */
async function expandQuery(question, cfg) {
  const cacheKey = String(question || '').slice(0, 80);
  const hit = EXPANSION_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.at < EXPANSION_TTL) return hit.terms;
  try {
    const result = await callChat(cfg, [
      { role: 'system', content: '你是检索词扩展助手。只输出 JSON 字符串数组，不要解释。' },
      {
        role: 'user',
        content: `把下面的校园问题改写成用于检索《学生手册》的关键词和同义词，最多 10 个，包含口语说法、正式制度用语和相关概念。\n问题：${question}`
      }
    ], { temperature: 0, maxTokens: 140, timeoutMs: 20000 });
    const terms = parseExpansions(result.content);
    if (terms.length) EXPANSION_CACHE.set(cacheKey, { at: Date.now(), terms });
    return terms;
  } catch (_) {
    return [];
  }
}

function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
    .slice(-6)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }))
    .filter((m) => m.content.trim());
}

/** 组装 AI 参考资料：精修答案 + Top 条款 + 工作台快照 */
function buildAiContext(question, ctx, opts = {}) {
  const policy = opts.policy !== false;
  const expansions = Array.isArray(opts.expansions) ? opts.expansions : [];
  const citations = [];
  const seen = new Set();
  const add = (c) => {
    const key = `${c.page}|${c.doc || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    citations.push(c);
  };

  let local = { item: null };
  if (policy) {
    local = resolveAnswer(question);

    if (local.item) {
      if (local.item.mode === 'kb') {
        const fullDoc = String(local.item.headNum || '').split('　')[0].trim();
        const baseDoc = fullDoc || local.item.head || '';
        add({
          kbId: local.item.id,
          page: local.item.page,
          title: local.item.title,
          doc: baseDoc || '学生手册',
          art: local.item.headNum || local.item.chapter || '',
          chapter: local.item.chapter || '',
          text: (local.item.excerpt || []).join('\n')
        });
      } else {
        add({
          page: local.item.page,
          title: local.item.doc,
          doc: local.item.doc,
          art: local.item.art,
          chapter: local.item.chapter || '',
          text: local.item.text || ''
        });
      }
    }

    // 没有精修答案时，用 AI 扩展出的同义词一起检索；有精修答案时只补同一制度的条款
    const retrievalQuery = expansions.length ? `${question} ${expansions.join(' ')}` : question;
    const limit = local.item ? 2 : (expansions.length ? 4 : 3);
    for (const block of searchManualTop(retrievalQuery, limit)) {
      if (local.item && local.item.mode === 'kb') {
        const baseDoc = String(local.item.headNum || '').split('　')[0].trim();
        if (baseDoc && block.doc !== baseDoc) continue;
      }
      add({
        page: block.page,
        title: block.doc,
        doc: block.doc,
        art: block.art,
        chapter: block.chapter || '',
        text: block.text || ''
      });
    }
  }

  const parts = [];
  citations.slice(0, 4).forEach((c, i) => {
    const body = String(c.text || '').slice(0, 700);
    parts.push(`【手册条款 ${i + 1}】P${c.page} · ${c.doc || '学生手册'}${c.art ? ` · ${c.art}` : ''}\n${body}`);
  });

  let snapshot = '';
  if (opts.includeSnapshot !== false) {
    try {
      const s = WB.summary(ctx.key, ctx.demo);
      const lines = [];
      lines.push(`日期：${s.dateLabel} ${s.weekdayName}，${s.weekLabel}`);
      if (s.today.courses.length) {
        lines.push(`今日课程：${s.today.courses.map((c) => `${c.time} ${c.title}（${c.location || '地点待定'}）`).join('；')}`);
      } else {
        lines.push('今日课程：无');
      }
      const openTodos = s.today.todos.filter((t) => !t.done);
      if (openTodos.length) lines.push(`到期待办：${openTodos.map((t) => `${t.title}（${t.dueLabel}）`).join('；')}`);
      if (s.nextExam) lines.push(`最近考试：${s.nextExam.dateLabel} ${s.nextExam.timeLabel} ${s.nextExam.course}（${s.nextExam.location || '地点待定'}）`);
      if (s.stats.gpa != null) lines.push(`成绩：加权 GPA ${s.stats.gpa}，${s.stats.credits} 学分`);
      if (s.stats.reviewDue) lines.push(`待复习知识点：${s.stats.reviewDue} 个`);
      snapshot = lines.join('\n');
    } catch (_) {}
  }

  return { citations, context: parts.join('\n\n'), snapshot, expanded: expansions.length, policy };
}

async function askWithAI(question, ctx, cfg, history) {
  const policy = looksCampusPolicy(question);
  const curated = matchQuestion(question).item;
  // 只有校园事务、且没有命中精修答案时，才花一次小请求做同义词扩展
  const expansions = (policy && !curated) ? await expandQuery(question, cfg) : [];
  // 闲聊不把课表/待办快照发给模型，减少不必要的数据外发
  const includeSnapshot = policy || /(今天|明天|这周|下周|课|待办|作业|考试|成绩|复习|学习|安排|知识)/.test(question);
  const pack = buildAiContext(question, ctx, { policy, expansions, includeSnapshot });

  const messages = [{ role: 'system', content: AI_SYSTEM_PROMPT }];
  for (const m of history) messages.push(m);

  const guidance = pack.context
    ? `\n可参考的《学生手册》条款：\n${pack.context}`
    : policy
      ? '\n手册检索没有命中直接条款。请先明确说明「学生手册中没有找到直接依据」，再基于常识给出一般性建议，并提醒以学校正式通知或对应部门解释为准。'
      : '\n这是通用问题，不需要引用《学生手册》，直接正常回答即可。';

  const payload = [
    `问题：${question}`,
    `问题类型：${policy ? '校园规章 / 办事流程' : '日常聊天 / 学习 / 通用知识'}`,
    guidance,
    pack.snapshot ? `\n当前学习工作台快照（仅在相关时参考）：\n${pack.snapshot}` : ''
  ].join('\n');

  messages.push({ role: 'user', content: payload });

  const result = await callChat(cfg, messages, { temperature: 0.4, maxTokens: 1200 });
  let content = String(result.content || '').trim();
  if (!content) throw new Error('模型没有返回内容');

  // 页码白名单：模型只能用检索到的页码
  const allowedPages = new Set(pack.citations.map((c) => Number(c.page)).filter(Boolean));
  let removed = 0;
  content = content.replace(/[ \t]*\[P\s*(\d{1,4})\s*\][ \t]*/gi, (m, p) => {
    if (allowedPages.has(Number(p))) return `[P${p}]`;
    removed++;
    return '';
  });
  content = content.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  return {
    mode: 'ai',
    tool: 'ai',
    title: 'AI 回答',
    content,
    citations: pack.citations.slice(0, 4),
    model: result.model || cfg.model,
    provider: cfg.provider,
    policy,
    expanded: expansions.length,
    removedCitations: removed,
    usage: result.usage || null,
    score: 0
  };
}

/* ========================================================================== *
 *  5. HTTP 工具
 * ========================================================================== */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/* 静态文件（支持 Range，PDF 才能正常分段加载） */
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  let stat;
  try { stat = fs.statSync(filePath); }
  catch (_) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }

  if (stat.isDirectory()) { serveStatic(req, res, path.join(rel, 'index.html')); return; }

  const mime = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const isHtml = path.extname(filePath).toLowerCase() === '.html';
  const isCode = /\.(?:js|css)$/i.test(filePath);
  // 本地应用：HTML / JS / CSS 都要求重新校验，改完刷新即可生效，避免浏览器缓存旧版前端
  const cacheControl = (isHtml || isCode) ? 'no-cache, must-revalidate' : 'public, max-age=3600';
  const range = req.headers.range;

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      let start = m[1] === '' ? null : parseInt(m[1], 10);
      let end = m[2] === '' ? null : parseInt(m[2], 10);
      if (start === null && end !== null) { start = stat.size - end; end = stat.size - 1; }
      if (start === null) start = 0;
      if (end === null || end >= stat.size) end = stat.size - 1;
      if (start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': mime,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl
  });
  fs.createReadStream(filePath).pipe(res);
}

/* ========================================================================== *
 *  6. API 路由
 * ========================================================================== */

function requireDb(res) {
  if (!dbState.adapter || !dbState.connected) {
    sendJson(res, 503, { error: '数据库未连接，请先到「数据库连接」页配置' });
    return null;
  }
  return dbState.adapter;
}

/* ========================================================================== *
 *  6.1 学习工作台接口
 *      —— 课表 / 待办 / 今日安排 / 知识点，数据独立存在 data/workbench.json
 * ========================================================================== */

async function wbContext(req) {
  const uid = getSessionUserId(req);
  let user = null;
  if (uid && dbState.adapter && dbState.connected) {
    try { user = await dbState.adapter.findUserById(uid); } catch (_) {}
  }
  // 未登录访客与演示账号拿同一套演示数据；新注册用户从空课表开始
  const demo = !uid || !user || user.student_no === '202301152038';
  return { uid, key: uid ? `u${uid}` : 'guest', demo };
}

async function handleWorkbench(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  const ctx = await wbContext(req);
  const { key, demo } = ctx;

  try {
    /* —— 汇总 / 今日 —— */
    if (p === '/api/wb/summary' && method === 'GET') {
      return sendJson(res, 200, { ok: true, ...WB.summary(key, demo) });
    }
    if (p === '/api/wb/today' && method === 'GET') {
      const offset = Number(url.searchParams.get('offset')) || 0;
      const day = new Date();
      day.setDate(day.getDate() + Math.max(-30, Math.min(30, offset)));
      return sendJson(res, 200, { ok: true, ...WB.dayView(key, demo, day) });
    }

    /* —— 课表 —— */
    if (p === '/api/wb/schedule' && method === 'GET') {
      const week = Number(url.searchParams.get('week')) || 0;
      return sendJson(res, 200, { ok: true, ...WB.week(key, demo, week) });
    }
    if (p === '/api/wb/courses' && method === 'GET') {
      return sendJson(res, 200, { ok: true, courses: WB.courses(key, demo) });
    }
    if (p === '/api/wb/schedule/import' && method === 'POST') {
      const b = await readBody(req);
      return sendJson(res, 200, { ok: true, ...WB.importPreview(key, demo, String(b.text || '')) });
    }
    if (p === '/api/wb/schedule/import/file' && method === 'POST') {
      const raw = await readRawBody(req, 25 * 1024 * 1024);
      const parts = parseMultipart(raw, req.headers['content-type']);
      if (!parts) throw new Error('上传格式不正确');
      const file = parts.find((x) => x.filename);
      if (!file || !file.data || !file.data.length) throw new Error('没有收到文件');
      const filename = decodeURIComponent(file.filename);
      const ext = path.extname(filename).toLowerCase();
      const aiFlag = String((parts.find((x) => x.name === 'ai') || {}).data || '').trim() === '1';

      let courses = [];
      let source = '';
      let note = '';
      let sheetName = '';

      if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
        if (file.data.length > 8 * 1024 * 1024) throw new Error('图片不能超过 8MB，请压缩或裁剪后再上传');
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const dataUrl = `data:${mime};base64,${file.data.toString('base64')}`;
        const r = await aiParseSchedule({ image: dataUrl }, ctx);
        courses = r.courses;
        source = 'ai-image';
        note = `AI 图片识别 · ${r.model}`;
      } else if (ext === '.xlsx') {
        const sheet = parseXlsx(file.data);
        sheetName = sheet.name;
        const local = gridToCourses(sheet.rows);
        if (aiFlag || !local.courses.length) {
          const r = await aiParseSchedule({ rowsText: rowsToText(sheet.rows) }, ctx);
          courses = r.courses;
          source = 'ai-table';
          note = `AI 表格解析 · ${r.model} · ${sheet.name}`;
        } else {
          courses = local.courses;
          source = 'table';
          note = `本地表格解析 · ${sheet.name}`;
        }
      } else if (ext === '.csv' || ext === '.txt') {
        const text = decodeText(file.data);
        const rows = parseCsv(text);
        const local = gridToCourses(rows);
        if (!aiFlag && local.courses.length) {
          courses = local.courses;
          source = 'table';
          note = '本地 CSV 解析';
        } else if (!aiFlag) {
          const txt = WB.importPreview(key, demo, text);
          if (txt.courses.length) {
            courses = txt.courses;
            source = 'text';
            note = '本地文本解析';
          }
        }
        if (!courses.length) {
          const r = await aiParseSchedule({ rowsText: rowsToText(rows) }, ctx);
          courses = r.courses;
          source = 'ai-table';
          note = `AI 表格解析 · ${r.model}`;
        }
      } else {
        throw new Error('只支持 .xlsx / .csv / .txt / .png / .jpg / .jpeg / .webp');
      }

      const preview = WB.previewCourses(key, demo, courses);
      return sendJson(res, 200, {
        ok: true,
        ...preview,
        source,
        note,
        sheet: sheetName
      });
    }
    if (p === '/api/wb/schedule/import/commit' && method === 'POST') {
      const b = await readBody(req);
      const r = WB.importCommit(key, demo, b.courses, Boolean(b.replace));
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (p === '/api/wb/schedule/course' && method === 'POST') {
      const b = await readBody(req);
      const course = WB.saveCourse(key, demo, b.course || b);
      return sendJson(res, 200, { ok: true, course });
    }
    const courseM = /^\/api\/wb\/schedule\/course\/([A-Za-z0-9_-]+)$/.exec(p);
    if (courseM) {
      if (method === 'PUT') {
        const b = await readBody(req);
        const course = WB.saveCourse(key, demo, { ...(b.course || b), id: courseM[1] });
        return sendJson(res, 200, { ok: true, course });
      }
      if (method === 'DELETE') {
        const ok = WB.deleteCourse(key, demo, courseM[1]);
        return sendJson(res, 200, { ok });
      }
    }

    /* —— 学期设置 / 重置演示数据 —— */
    if (p === '/api/wb/term' && method === 'PUT') {
      const b = await readBody(req);
      const term = WB.updateTerm(key, demo, b);
      return sendJson(res, 200, { ok: true, term });
    }
    if (p === '/api/wb/reset' && method === 'POST') {
      const summary = WB.reset(key, demo);
      return sendJson(res, 200, { ok: true, summary });
    }

    /* —— 考试 —— */
    if (p === '/api/wb/exams' && method === 'GET') {
      return sendJson(res, 200, { ok: true, ...WB.listExams(key, demo) });
    }
    if (p === '/api/wb/exams' && method === 'POST') {
      const b = await readBody(req);
      const exam = WB.saveExam(key, demo, b.exam || b);
      return sendJson(res, 200, { ok: true, exam, ...WB.listExams(key, demo) });
    }
    const examM = /^\/api\/wb\/exams\/([A-Za-z0-9_-]+)$/.exec(p);
    if (examM) {
      if (method === 'PUT') {
        const b = await readBody(req);
        const exam = WB.saveExam(key, demo, { ...(b.exam || b), id: examM[1] });
        return sendJson(res, 200, { ok: true, exam, ...WB.listExams(key, demo) });
      }
      if (method === 'DELETE') {
        const ok = WB.deleteExam(key, demo, examM[1]);
        return sendJson(res, 200, { ok, ...WB.listExams(key, demo) });
      }
    }

    /* —— 成绩 —— */
    if (p === '/api/wb/grades' && method === 'GET') {
      return sendJson(res, 200, { ok: true, ...WB.grades(key, demo, undefined, url.searchParams.get('term') || '') });
    }
    if (p === '/api/wb/grades' && method === 'POST') {
      const b = await readBody(req);
      const grade = WB.saveGrade(key, demo, b.grade || b);
      return sendJson(res, 200, { ok: true, grade, ...WB.grades(key, demo) });
    }
    const gradeM = /^\/api\/wb\/grades\/([A-Za-z0-9_-]+)$/.exec(p);
    if (gradeM) {
      if (method === 'PUT') {
        const b = await readBody(req);
        const grade = WB.saveGrade(key, demo, { ...(b.grade || b), id: gradeM[1] });
        return sendJson(res, 200, { ok: true, grade, ...WB.grades(key, demo) });
      }
      if (method === 'DELETE') {
        const ok = WB.deleteGrade(key, demo, gradeM[1]);
        return sendJson(res, 200, { ok, ...WB.grades(key, demo) });
      }
    }

    /* —— 提示词模板 —— */
    if (p === '/api/wb/prompts' && method === 'GET') {
      return sendJson(res, 200, { ok: true, ...WB.listPrompts(key, demo) });
    }
    if (p === '/api/wb/prompts' && method === 'POST') {
      const b = await readBody(req);
      const prompt = WB.savePrompt(key, demo, b.prompt || b);
      return sendJson(res, 200, { ok: true, prompt, ...WB.listPrompts(key, demo) });
    }
    const promptM = /^\/api\/wb\/prompts\/([A-Za-z0-9_-]+)$/.exec(p);
    if (promptM) {
      if (method === 'PUT') {
        const b = await readBody(req);
        const prompt = WB.savePrompt(key, demo, { ...(b.prompt || b), id: promptM[1] });
        return sendJson(res, 200, { ok: true, prompt, ...WB.listPrompts(key, demo) });
      }
      if (method === 'DELETE') {
        const ok = WB.deletePrompt(key, demo, promptM[1]);
        return sendJson(res, 200, { ok, ...WB.listPrompts(key, demo) });
      }
    }

    /* —— 用量统计 —— */
    if (p === '/api/wb/usage' && method === 'GET') {
      const days = Number(url.searchParams.get('days')) || 14;
      return sendJson(res, 200, { ok: true, ...WB.usage(key, demo, undefined, days) });
    }

    /* —— 数据导出 / 清空 —— */
    if (p === '/api/wb/export/json' && method === 'GET') {
      const data = WB.exportData(key, demo);
      const body = JSON.stringify(data, null, 2);
      const filename = `晓问校园-学习数据-${new Date().toISOString().slice(0, 10)}.json`;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
      });
      return res.end(body);
    }
    if (p === '/api/wb/clear' && method === 'POST') {
      return sendJson(res, 200, { ok: true, summary: WB.clearLearning(key, demo) });
    }

    /* —— 待办 —— */
    if (p === '/api/wb/todos' && method === 'GET') {
      const status = url.searchParams.get('status') || 'open';
      return sendJson(res, 200, { ok: true, ...WB.listTodos(key, demo, new Date(), status) });
    }
    if (p === '/api/wb/todos' && method === 'POST') {
      const b = await readBody(req);
      if (!b.title && b.text) {
        const parsed = WB.parseTodo(key, demo, String(b.text));
        if (!parsed.dueAt) return sendJson(res, 400, { ok: false, error: '没有识别出截止时间，请补充「明天 / 周五 / 12月5日」这样的日期' });
        const todo = WB.addTodo(key, demo, {
          title: parsed.title,
          dueAt: parsed.dueAt,
          course: parsed.course,
          priority: b.priority || (/(重要|急|尽快)/.test(String(b.text)) ? 'high' : 'normal')
        });
        return sendJson(res, 200, { ok: true, todo, parsed });
      }
      const todo = WB.addTodo(key, demo, b);
      return sendJson(res, 200, { ok: true, todo });
    }
    if (p === '/api/wb/todos/parse' && method === 'POST') {
      const b = await readBody(req);
      return sendJson(res, 200, { ok: true, ...WB.parseTodo(key, demo, String(b.text || '')) });
    }
    const todoM = /^\/api\/wb\/todos\/([A-Za-z0-9_-]+)$/.exec(p);
    if (todoM) {
      if (method === 'PUT') {
        const b = await readBody(req);
        const todo = WB.updateTodo(key, demo, todoM[1], b);
        return sendJson(res, 200, { ok: true, todo });
      }
      if (method === 'DELETE') {
        return sendJson(res, 200, { ok: WB.deleteTodo(key, demo, todoM[1]) });
      }
    }

    /* —— 知识点 —— */
    if (p === '/api/wb/knowledge' && method === 'GET') {
      const list = WB.listKnowledge(key, demo, new Date(), {
        q: url.searchParams.get('q') || '',
        category: url.searchParams.get('category') || '',
        dueOnly: url.searchParams.get('due') === '1',
        limit: Number(url.searchParams.get('limit')) || 0
      });
      return sendJson(res, 200, { ok: true, ...list });
    }
    if (p === '/api/wb/knowledge' && method === 'POST') {
      const b = await readBody(req);
      const result = WB.addKnowledge(key, demo, b);
      return sendJson(res, 200, { ok: true, ...result });
    }
    const knowM = /^\/api\/wb\/knowledge\/([A-Za-z0-9_-]+)$/.exec(p);
    if (knowM) {
      if (method === 'PUT') {
        const b = await readBody(req);
        return sendJson(res, 200, { ok: true, entry: WB.updateKnowledge(key, demo, knowM[1], b) });
      }
      if (method === 'DELETE') {
        return sendJson(res, 200, { ok: WB.deleteKnowledge(key, demo, knowM[1]) });
      }
    }
    const reviewM = /^\/api\/wb\/knowledge\/([A-Za-z0-9_-]+)\/review$/.exec(p);
    if (reviewM && method === 'POST') {
      const b = await readBody(req);
      const entry = WB.reviewKnowledge(key, demo, reviewM[1], Number(b.quality) || 0);
      return sendJson(res, 200, { ok: true, entry });
    }

    /* —— ICS 导出 —— */
    if (p === '/api/wb/export/ics' && method === 'GET') {
      const type = url.searchParams.get('type') === 'todos' ? 'todos' : url.searchParams.get('type') === 'exams' ? 'exams' : 'schedule';
      const { filename, body } = WB.ics(key, demo, type);
      res.writeHead(200, {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
      });
      return res.end(body);
    }

    return sendJson(res, 404, { ok: false, error: `接口不存在：${method} ${p}` });
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: e.message || '操作失败' });
  }
}

/* 从模型回复中抽取课程 JSON 数组 */
function extractCourseArray(raw) {
  const text = String(raw || '');
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      const arr = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(arr)) return arr;
    } catch (_) {}
  }
  const objStart = text.indexOf('{');
  const objEnd = text.lastIndexOf('}');
  if (objStart >= 0 && objEnd > objStart) {
    try {
      const obj = JSON.parse(text.slice(objStart, objEnd + 1));
      if (obj && Array.isArray(obj.courses)) return obj.courses;
    } catch (_) {}
  }
  throw new Error('模型没有返回可解析的课表 JSON，请重试或改用粘贴文本');
}

/** 用当前配置的 AI 模型识别图片 / 表格课表 */
async function aiParseSchedule(input, ctx) {
  const cfg = AI.raw(ctx.key);
  if (!cfg || !cfg.enabled || !cfg.apiKey) {
    throw new Error(input.image
      ? '图片识别需要先到「设置 → AI 模型」配置并启用模型'
      : '用 AI 解析表格需要先到「设置 → AI 模型」配置并启用模型');
  }

  const prompt = `你是课表识别助手。请从${input.image ? '这张课表图片' : '下面的课表表格'}中提取所有课程，只输出 JSON 数组，不要解释。
数组元素格式：
{"title":"课程名","weekday":1,"periods":[1,2],"weeks":"1-16","location":"教室","teacher":"教师"}
规则：
- weekday：1=周一 … 7=周日；
- periods：节次号数组。网格课表里一行是一节，同一门课连续多节请合并成 [1,2]；
- weeks：周次，如 "1-16"；图片/表格里没有就填 "1-18"；
- location / teacher：没有就留空字符串，不要编造；
- 课表可能是「行=节次、列=星期」的网格，也可能是「一行一门课」的清单；合并单元格请还原；
- 单元格里的「@报国楼305（王）」表示地点报国楼305、教师王。

课表内容：`;

  let userContent;
  if (input.image) {
    userContent = [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: input.image, detail: 'high' } }
    ];
  } else {
    userContent = `${prompt}\n${String(input.rowsText || '').slice(0, 12000)}`;
  }

  let result;
  try {
    result = await callChat(cfg, [
      { role: 'system', content: '你是课表识别助手。只输出 JSON 数组，不要输出代码块或解释。' },
      { role: 'user', content: userContent }
    ], { temperature: 0, maxTokens: 3000, timeoutMs: 90000 });
  } catch (e) {
    if (input.image) {
      throw new Error(`图片识别失败：${e.message}。当前模型可能不支持图片输入，可改用表格/CSV 或粘贴文本导入`);
    }
    throw new Error(`AI 表格解析失败：${e.message}`);
  }

  const raw = extractCourseArray(result.content);
  const courses = raw.filter((x) => x && typeof x === 'object' && String(x.title || x.course || '').trim());
  if (!courses.length) throw new Error('AI 没有从文件中识别出课程，请换一张更清晰的图片或改用表格导入');
  return { courses, model: result.model || cfg.model };
}

async function handleAi(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  const ctx = await wbContext(req);

  try {
    if (p === '/api/ai/config' && method === 'GET') {
      return sendJson(res, 200, { ok: true, config: AI.get(ctx.key) });
    }
    if (p === '/api/ai/config' && method === 'PUT') {
      const b = await readBody(req);
      const config = AI.save(ctx.key, b);
      return sendJson(res, 200, { ok: true, config });
    }
    if (p === '/api/ai/config' && method === 'DELETE') {
      return sendJson(res, 200, { ok: true, config: AI.clear(ctx.key) });
    }
    if (p === '/api/ai/test' && method === 'POST') {
      const b = await readBody(req);
      const saved = AI.raw(ctx.key) || {};
      const config = {
        provider: b.provider || saved.provider || 'custom',
        baseUrl: String(b.baseUrl || saved.baseUrl || '').trim(),
        model: String(b.model || saved.model || '').trim(),
        apiKey: String(b.apiKey || '').trim() || saved.apiKey || ''
      };
      if (!config.apiKey) throw new Error('请先填写 API Key');
      const result = await testConnection(config);
      return sendJson(res, 200, { ok: result.ok, ...result });
    }
    return sendJson(res, 404, { ok: false, error: `接口不存在：${method} ${p}` });
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: e.message || 'AI 配置失败' });
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  /* --- 学习工作台 --- */
  if (p.startsWith('/api/wb/')) return handleWorkbench(req, res, url);

  /* --- AI 模型配置 --- */
  if (p.startsWith('/api/ai/')) return handleAi(req, res, url);

  /* --- 健康检查 --- */
  if (p === '/api/health' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      build: BUILD,
      driver: dbState.driver,
      connected: dbState.connected,
      uptime: process.uptime(),
      kb: KB.items.length
    });
  }

  /* --- 数据库状态 --- */
  if (p === '/api/db/status' && method === 'GET') {
    const cfg = readConfig();
    let stats = null;
    if (dbState.adapter && dbState.connected) {
      try { stats = await dbState.adapter.stats(); } catch (e) { stats = { error: e.message }; }
    }
    return sendJson(res, 200, {
      connected: dbState.connected,
      driver: dbState.driver || cfg.driver,
      driverLabel: dbState.adapter ? dbState.adapter.displayName : null,
      target: dbState.adapter ? dbState.adapter.target : null,
      since: dbState.since,
      error: dbState.error,
      config: cfg,
      stats
    });
  }

  /* --- 测试连接（不改） --- */
  if (p === '/api/db/test' && method === 'POST') {
    const body = await readBody(req);
    const cfg = body.config || body;
    const started = Date.now();
    let probe = null;
    try {
      probe = buildAdapter(cfg);
      await probe.init();
      await probe.ping();
      const s = await probe.stats();
      await probe.close();
      return sendJson(res, 200, {
        ok: true,
        driver: probe.kind,
        driverLabel: probe.displayName,
        target: probe.target,
        ms: Date.now() - started,
        tables: s.tables,
        users: s.users
      });
    } catch (e) {
      try { probe && await probe.close(); } catch (_) {}
      return sendJson(res, 400, { ok: false, error: e.message, ms: Date.now() - started });
    }
  }

  /* --- 保存并启用 --- */
  if (p === '/api/db/activate' && method === 'POST') {
    const body = await readBody(req);
    const cfg = body.config;
    if (!cfg || !cfg.driver) return sendJson(res, 400, { error: '缺少 config.driver' });
    try {
      const prevCfg = readConfig();
      const merged = { ...prevCfg, ...cfg };
      await activateDatabase(merged);
      writeConfig(merged);
      await seedIfEmpty(dbState.adapter);
      return sendJson(res, 200, {
        ok: true,
        driver: dbState.driver,
        target: dbState.adapter.target
      });
    } catch (e) {
      dbState.error = e.message;
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  /* --- 知识库 --- */
  if (p === '/api/kb' && method === 'GET') {
    return sendJson(res, 200, {
      ...KB,
      totalBlocks: MANUAL.blocks.length,
      sections: MANUAL.sections || []
    });
  }

  /* --- 知识库：导入新版规定 PDF --- */
  if (p === '/api/kb/import' && method === 'POST') {
    try {
      const raw = await readRawBody(req);
      const parts = parseMultipart(raw, req.headers['content-type']);
      const file = parts && parts.find((x) => x.filename);
      if (!file) return sendJson(res, 400, { error: '没有收到文件' });
      if (!/\.pdf$/i.test(file.filename)) return sendJson(res, 400, { error: '目前只支持 PDF 文件' });

      const rawName = decodeURIComponent(file.filename);
      const docName = rawName.replace(/\.pdf$/i, '');

      const pages = await extractPdfPages(file.data);
      const blocks = splitArticleBlocks(pages);
      if (!blocks.length) return sendJson(res, 400, { error: '没能从这份 PDF 里解析出条文' });

      const stamp = Date.now();
      const added = blocks.map((b, i) => ({
        id: `imp${stamp}_${i}`,
        doc: docName,
        art: b.art,
        page: b.page,
        text: b.text,
        src: rawName,
        imported: true
      }));

      MANUAL.blocks.push(...added);

      // 落盘，重启后仍然有效
      try {
        const kbFile = path.join(ROOT, 'data', 'manual-blocks.json');
        const saved = JSON.parse(fs.readFileSync(kbFile, 'utf8'));
        saved.blocks = MANUAL.blocks;
        saved.importedDocs = saved.importedDocs || [];
        saved.importedDocs.push({
          name: docName,
          file: rawName,
          pages: pages.length,
          blocks: added.length,
          at: new Date().toISOString()
        });
        fs.writeFileSync(kbFile, JSON.stringify(saved), 'utf8');
      } catch (e) {
        console.warn('[warn] 索引落盘失败：', e.message);
      }

      return sendJson(res, 200, {
        ok: true,
        doc: docName,
        pages: pages.length,
        blocks: added.length,
        sample: added.slice(0, 3).map((b) => ({ art: b.art, page: b.page, text: b.text.slice(0, 60) }))
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  /* --- 已导入的文件 --- */
  if (p === '/api/kb/imports' && method === 'GET') {
    let list = [];
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'manual-blocks.json'), 'utf8'));
      list = saved.importedDocs || [];
    } catch (_) {}
    return sendJson(res, 200, { ok: true, list, totalBlocks: MANUAL.blocks.length });
  }

  /* --- 注册 --- */
  if (p === '/api/auth/register' && method === 'POST') {
    const db = requireDb(res); if (!db) return;
    const b = await readBody(req);
    const studentNo = String(b.studentNo || '').trim();
    const name = String(b.name || '').trim();
    const password = String(b.password || '');

    if (!/^\d{6,20}$/.test(studentNo)) return sendJson(res, 400, { error: '学号应为 6–20 位数字' });
    if (name.length < 2) return sendJson(res, 400, { error: '请填写真实姓名' });
    if (password.length < 6) return sendJson(res, 400, { error: '密码至少 6 位' });

    const exists = await db.findUserByNo(studentNo);
    if (exists) return sendJson(res, 409, { error: '该学号已注册，请直接登录' });

    const id = await db.createUser({
      studentNo, name,
      college: String(b.college || ''),
      grade: String(b.grade || ''),
      passwordHash: hashPassword(password)
    });
    const user = await db.findUserById(id);
    const token = createSession(user.id);
    return sendJson(res, 201, { ok: true, token, user: publicUser(user) });
  }

  /* --- 登录 --- */
  if (p === '/api/auth/login' && method === 'POST') {
    const db = requireDb(res); if (!db) return;
    const b = await readBody(req);
    const studentNo = String(b.studentNo || '').trim();
    const password = String(b.password || '');

    const user = await db.findUserByNo(studentNo);
    if (!user) return sendJson(res, 401, { error: '学号或密码不正确' });
    if (user.status !== 'active') return sendJson(res, 403, { error: '账号已被停用' });
    if (!verifyPassword(password, user.password_hash)) {
      return sendJson(res, 401, { error: '学号或密码不正确' });
    }
    await db.touchLogin(user.id);
    const token = createSession(user.id);
    return sendJson(res, 200, { ok: true, token, user: publicUser(user) });
  }

  /* --- 当前用户 --- */
  if (p === '/api/auth/me' && method === 'GET') {
    const db = requireDb(res); if (!db) return;
    const uid = getSessionUserId(req);
    if (!uid) return sendJson(res, 401, { error: '未登录' });
    const user = await db.findUserById(uid);
    if (!user) return sendJson(res, 401, { error: '用户不存在' });
    return sendJson(res, 200, { ok: true, user: publicUser(user) });
  }

  /* --- 提问（先走学习助理，再走手册知识库；返回答案并落库） --- */
  if (p === '/api/ask' && method === 'POST') {
    const b = await readBody(req);
    const question = String(b.question || '').trim();
    if (!question) return sendJson(res, 400, { error: '问题不能为空' });

    const uid = getSessionUserId(req);
    const ctx = await wbContext(req);
    try { WB.ensure(ctx.key, ctx.demo); } catch (_) {}
    const toolItem = WB.answer(question, ctx.key, ctx.demo);

    let item = null;
    let score = 0;
    let aiError = null;
    let aiEnabled = false;

    if (toolItem) {
      item = toolItem;
    } else {
      const cfg = AI.raw(ctx.key);
      aiEnabled = Boolean(cfg && cfg.enabled && cfg.apiKey);
      if (aiEnabled) {
        try {
          item = await askWithAI(question, ctx, cfg, sanitizeHistory(b.history));
        } catch (e) {
          aiError = e.message;
          console.warn('[ai] 调用失败，回退本地检索:', e.message);
          const local = resolveAnswer(question);
          item = local.item;
          score = local.score;
        }
      } else {
        const local = resolveAnswer(question);
        item = local.item;
        score = local.score;
      }
    }

    try {
      WB.logEvent(ctx.key, {
        mode: item ? item.mode : 'none',
        tool: item ? (item.tool || item.mode) : 'none',
        question
      });
    } catch (e) { console.warn('[warn] 用量记录失败:', e.message); }

    if (uid && dbState.adapter && dbState.connected) {
      try {
        await dbState.adapter.addConversation({
          userId: uid,
          question,
          kbId: item ? (item.id || `wb:${item.tool}`) : null,
          page: item ? item.page : null,
          chapter: item ? item.chapter : null
        });
      } catch (e) { console.warn('[warn] 会话落库失败:', e.message); }
    }

    return sendJson(res, 200, {
      ok: true,
      item,
      score,
      mode: item ? item.mode : 'none',
      aiEnabled,
      aiError,
      loggedIn: Boolean(uid),
      suggestions: item ? [] : suggestQuestions()
    });
  }

  /* --- 我的历史 --- */
  if (p === '/api/history' && method === 'GET') {
    const db = requireDb(res); if (!db) return;
    const uid = getSessionUserId(req);
    if (!uid) return sendJson(res, 401, { error: '未登录' });
    const list = await db.listConversations(uid, 20);
    return sendJson(res, 200, { ok: true, list });
  }

  /* --- 统计 --- */
  if (p === '/api/stats' && method === 'GET') {
    const db = requireDb(res); if (!db) return;
    return sendJson(res, 200, { ok: true, stats: await db.stats() });
  }

  return sendJson(res, 404, { error: `接口不存在：${method} ${p}` });
}

/* ========================================================================== *
 *  7. 初始化种子数据
 * ========================================================================== */

async function seedIfEmpty(db) {
  const n = await db.countUsers();
  if (n > 0) return;
  await db.createUser({
    studentNo: '202301152038',
    name: '李明轩',
    college: '信息科学技术学院',
    grade: '2023 级',
    passwordHash: hashPassword('campus2025')
  });
  console.log('  ↳ 已创建演示账号：202301152038 / campus2025');
}

/* ========================================================================== *
 *  8. 启动
 * ========================================================================== */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (e) {
      console.error('[api error]', e);
      if (!res.headersSent) sendJson(res, 500, { error: e.message || '服务器内部错误' });
    }
    return;
  }

  serveStatic(req, res, url.pathname);
});

(async () => {
  const cfg = readConfig();
  const port = (cfg.server && cfg.server.port) || 3000;
  const host = (cfg.server && cfg.server.host) || '127.0.0.1';

  console.log('\n  晓问校园 · AI 校园智能问答助手');
  console.log('  ─────────────────────────────');

  try {
    await activateDatabase(cfg);
    await seedIfEmpty(dbState.adapter);
    console.log(`  ✓ 数据库已连接：${dbState.adapter.displayName}`);
    console.log(`    位置：${dbState.adapter.target}`);
  } catch (e) {
    dbState.connected = false;
    dbState.error = e.message;
    console.error('  ✗ 数据库连接失败：', e.message);
    console.error('    → 打开 http://' + host + ':' + port + '/db-settings.html 配置，');
    console.error('    → 或直接修改 config/database.json');
  }

  server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✗ 端口 ${port} 已被占用 —— 多半是上次的服务还在跑。`);
    console.error('    解决办法（任选其一）：');
    console.error('      1) 双击项目目录里的 stop.bat     ← 自动结束占用进程');
    console.error('      2) 双击 start.bat                 ← 会自动清理后启动');
    console.error(`      3) 或改 config/database.json 里的 server.port 为其它端口\n`);
    process.exit(1);
  }
  if (err.code === 'EACCES') {
    console.error(`\n  ✗ 没有权限监听端口 ${port}，请换一个大于 1024 的端口。\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(port, host, () => {
    console.log(`\n  ▸ 应用入口：http://${host}:${port}/`);
    console.log(`  ▸ 数据库配置：http://${host}:${port}/db-settings.html\n`);
  });
})();

process.on('SIGINT', async () => {
  console.log('\n正在关闭…');
  try { dbState.adapter && await dbState.adapter.close(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000);
});


