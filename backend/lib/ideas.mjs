// 想法库 —— 「零散想法」场景那张分页表格的存储与操作
//
// 一行一条想法，存 backend/memory/<scene>/想法库.json：
//   放在场景**自己的记忆目录** ⇒ 场景 AI 开场就能翻，不用跨地盘。
//   写法跟 territory.json 同款：原子写（tmp + rename），绝不留半截文件。
//
// 行结构：
//   { id, date, createdAt, text, tags, status, advice, adviceAt, advicePending, pendingAt, rounds }
//   · id      全局自增，删了不复用（表里「ID」列显示；「序号」是当前筛选下的行号）
//   · status  新想法 → 跟进中 → 已转交 / 放弃（界面随便改，这里不拦）
//   · advice  AI 建议 —— 场景 AI 通过 POST /api/ideas/advice 写回
//   · advicePending  派了单还没交卷的等待标记（界面画 ⏳，有它就自动轮询）
//   · rounds  接着聊的对话轮次 [{ at, user, ai }] —— 场景 AI 每答完一轮 POST /api/ideas/round 记一条，
//             详情弹层按轮展示；user=主人这轮说的话，ai=AI 这轮回复的要点

import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.mjs';

const FILE = '想法库.json';

export const STATUSES = ['新想法', '跟进中', '已转交', '放弃'];

const MAX_TEXT = 2000;
const MAX_ADVICE = 4000;
const MAX_TAGS = 8;

function dbPath(scene) {
  return path.join(PATHS.memory, scene, FILE);
}

function load(scene) {
  try {
    const j = JSON.parse(fs.readFileSync(dbPath(scene), 'utf8'));
    if (j && Array.isArray(j.rows)) {
      // rounds 字段比库里部分行年长（2026-12-13 加的）—— 读到就补上，
      // list 才能保证每行都带 rounds，不用等第一次 appendRound 才自愈
      for (const r of j.rows) {
        if (!Array.isArray(r.rounds)) r.rounds = [];
      }
      return j;
    }
  } catch (e) { /* 还没有 = 空库 */ }
  return { version: 1, nextId: 1, rows: [] };
}

function save(scene, db) {
  const p = dbPath(scene);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
  return p;
}

function localDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 「a,b、c」或数组 ⇒ 去重去空的标签清单。 */
function cleanTags(tags) {
  const arr = Array.isArray(tags) ? tags : String(tags || '').split(/[,，、]/);
  const out = [];
  for (const t of arr) {
    const s = String(t || '').trim().slice(0, 20);
    if (s && out.indexOf(s) < 0 && out.length < MAX_TAGS) out.push(s);
  }
  return out;
}

function rowOf(db, id) {
  const n = Number(id);
  return db.rows.find((r) => r.id === n) || null;
}

/** 单条（给派单流程用）。 */
export function get(scene, id) {
  return rowOf(load(scene), id);
}

/** 按 q / status 筛完全部行（不分页）；序号大的（新的）在前。 */
function filterRows(scene, opts = {}) {
  const db = load(scene);
  const q = String(opts.q || '').trim().toLowerCase();
  const status = String(opts.status || '').trim();
  let rows = db.rows.slice().sort((a, b) => b.id - a.id);
  if (status && STATUSES.indexOf(status) >= 0) rows = rows.filter((r) => r.status === status);
  if (q) {
    rows = rows.filter((r) =>
      String(r.text || '').toLowerCase().includes(q)
      || String(r.advice || '').toLowerCase().includes(q)
      || (r.tags || []).some((t) => String(t).toLowerCase().includes(q)));
  }
  return rows;
}

/** 分页清单：q 全文搜（想法/标签/建议），status 精确筛；序号大的（新的）在前。 */
export function list(scene, opts = {}) {
  const rows = filterRows(scene, opts);
  const total = rows.length;
  const size = Math.min(Math.max(Number(opts.size) || 10, 1), 100);
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(Number(opts.page) || 1, 1), pages);
  return { total, page, size, pages, rows: rows.slice((page - 1) * size, page * size) };
}

/** Markdown 表格单元格：竖线转义、换行改成 <br>，避免把表撑破。 */
function mdCell(s) {
  return String(s == null ? '' : s)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br>')
    .trim();
}

/**
 * 当前筛选结果 → Markdown 表（不分页，全量）。
 * 列：编号 / 日期 / 标签 / 状态 / 想法 / AI建议 —— 贴到别处直接能读。
 */
export function toMarkdown(scene, opts = {}) {
  const rows = filterRows(scene, opts);
  const q = String(opts.q || '').trim();
  const status = String(opts.status || '').trim();
  const bits = ['共 ' + rows.length + ' 条'];
  if (q) bits.push('关键词「' + q + '」');
  if (status) bits.push('状态「' + status + '」');
  const head = [
    '# 想法库 · ' + String(scene || 'ideas'),
    '',
    '> ' + bits.join('；') + '。',
    '> 导出时间 ' + localDate(Date.now()) + '。',
    '',
    '| 编号 | 日期 | 标签 | 状态 | 想法 | AI建议 |',
    '|---|---|---|---|---|---|',
  ];
  if (!rows.length) {
    return head.concat(['| （空） | | | | | |']).join('\n') + '\n';
  }
  const body = rows.map((r) =>
    '| #' + r.id
    + ' | ' + mdCell(r.date)
    + ' | ' + mdCell((r.tags || []).join('、'))
    + ' | ' + mdCell(r.status)
    + ' | ' + mdCell(r.text)
    + ' | ' + mdCell(r.advice)
    + ' |');
  return head.concat(body).join('\n') + '\n';
}

/**
 * 把当前筛选结果写成场景记忆目录下的「想法库导出.md」。
 * 返回 path / count / markdown，界面可同时复制正文、提示文件位置。
 */
export function exportMarkdown(scene, opts = {}) {
  const markdown = toMarkdown(scene, opts);
  const rows = filterRows(scene, opts);
  const dir = path.join(PATHS.memory, String(scene || 'ideas'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '想法库导出.md');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, markdown, 'utf8');
  fs.renameSync(tmp, file);
  return { path: file, rel: 'backend/memory/' + String(scene || 'ideas') + '/想法库导出.md', count: rows.length, markdown };
}

export function add(scene, text, tags) {
  const body = String(text || '').trim();
  if (!body) return { ok: false, error: '想法正文不能空' };
  if (body.length > MAX_TEXT) return { ok: false, error: '想法太长（上限 ' + MAX_TEXT + ' 字）—— 拆成几条' };
  const db = load(scene);
  const now = Date.now();
  const row = {
    id: db.nextId || 1,
    date: localDate(now),
    createdAt: now,
    text: body,
    tags: cleanTags(tags),
    status: STATUSES[0],
    advice: '',
    adviceAt: 0,
    advicePending: false,
    pendingAt: 0,
    rounds: [],
  };
  db.nextId = row.id + 1;
  db.rows.push(row);
  save(scene, db);
  return { ok: true, row, total: db.rows.length };
}

export function update(scene, id, patch = {}) {
  const db = load(scene);
  const row = rowOf(db, id);
  if (!row) return { ok: false, error: '没有这条想法：#' + id };
  if (patch.text != null) {
    const body = String(patch.text).trim();
    if (!body) return { ok: false, error: '想法正文不能空' };
    if (body.length > MAX_TEXT) return { ok: false, error: '想法太长（上限 ' + MAX_TEXT + ' 字）' };
    row.text = body;
  }
  if (patch.tags != null) row.tags = cleanTags(patch.tags);
  if (patch.status != null) {
    const s = String(patch.status).trim();
    if (STATUSES.indexOf(s) < 0) return { ok: false, error: '不认识的状态：' + s };
    row.status = s;
  }
  save(scene, db);
  return { ok: true, row };
}

/** 写 AI 建议（场景 AI 回填走这儿；人手动补写也收）—— 写上就清「待建议」。 */
export function setAdvice(scene, id, advice) {
  const db = load(scene);
  const row = rowOf(db, id);
  if (!row) return { ok: false, error: '没有这条想法：#' + id };
  const text = String(advice || '').trim();
  if (!text) return { ok: false, error: '建议不能空（要清掉请走编辑）' };
  if (text.length > MAX_ADVICE) return { ok: false, error: '建议太长（上限 ' + MAX_ADVICE + ' 字）' };
  row.advice = text;
  row.adviceAt = Date.now();
  row.advicePending = false;
  row.pendingAt = 0;
  save(scene, db);
  return { ok: true, row };
}

/**
 * 记一轮「接着聊」的对话（场景 AI 每答完一轮 POST 一次，只追加不改旧轮次）。
 * user = 主人这轮说的话（必填）；ai = 这轮回复的要点（可空）。
 * 返回 n = 这是该想法的第几轮。
 */
export function appendRound(scene, id, { user, ai } = {}) {
  const db = load(scene);
  const row = rowOf(db, id);
  if (!row) return { ok: false, error: '没有这条想法：#' + id };
  const u = String(user || '').trim();
  const a = String(ai || '').trim();
  if (!u && !a) return { ok: false, error: '这一轮是空的 —— 主人的话和你的回复至少记一样' };
  if (u.length > MAX_TEXT) return { ok: false, error: '主人的话太长（上限 ' + MAX_TEXT + ' 字）—— 写要点，别整段抄原文' };
  if (a.length > MAX_ADVICE) return { ok: false, error: '回复太长（上限 ' + MAX_ADVICE + ' 字）—— 写要点' };
  if (!Array.isArray(row.rounds)) row.rounds = [];
  const round = { at: Date.now(), user: u, ai: a };
  row.rounds.push(round);
  save(scene, db);
  return { ok: true, row, round, n: row.rounds.length };
}

export function markPending(scene, id, on) {
  const db = load(scene);
  const row = rowOf(db, id);
  if (!row) return { ok: false, error: '没有这条想法：#' + id };
  row.advicePending = !!on;
  row.pendingAt = on ? Date.now() : 0;
  save(scene, db);
  return { ok: true, row };
}

/** 删除：真删出表，但整行进回收站（backend/data/trash/ideas/）—— 删错了能捞回来。 */
export function remove(scene, id) {
  const db = load(scene);
  const idx = db.rows.findIndex((r) => r.id === Number(id));
  if (idx < 0) return { ok: false, error: '没有这条想法：#' + id };
  const [row] = db.rows.splice(idx, 1);
  save(scene, db);
  const dir = path.join(PATHS.data, 'trash', 'ideas');
  fs.mkdirSync(dir, { recursive: true });
  const name = scene + '-#' + row.id + '-' + Date.now() + '.json';
  fs.writeFileSync(path.join(dir, name), JSON.stringify(row, null, 2) + '\n', 'utf8');
  return { ok: true, removed: row, trash: 'backend/data/trash/ideas/' + name, total: db.rows.length };
}
