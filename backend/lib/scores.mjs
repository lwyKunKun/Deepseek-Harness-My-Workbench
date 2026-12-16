// 评分卡 —— 「找对象标准」场景：每相处一个人开一张卡，逐条打评判标准的分
//
// 存储 backend/memory/partner/评分卡.json（原子写，写法跟 territory.json / 想法库同款）。
//
// 一行一张卡：
//   { id, createdAt, name, job, channel, note, info, hard, red, bonus, verdict }
//   · id      全局自增，删了不复用（同想法库的身份证号语义）
//   · job     职业（可填，列表/详情直接改）
//   · channel 认识渠道（可填，如朋友介绍 / 相亲 / 社交软件）
//   · note    认识渠道下方的备注（可填，自由文本）
//   · info    基本信息 { age, height, weight, smoke, tattoo, cards, drink, housing,
//             car, education, marriage, settle, relationship, zodiac, mbti }（见 INFO_ITEMS，可填）
//   · hard    硬性 H1–H12 逐项：'pass' | 'fail' | 'unknown'（待核实）
//   · red     行为红线：[{ item: 'R1'–'R5', note }] 空数组 = 无红线
//   · bonus   加分 S1–S10 逐项：{ score: 0–5 或 -1（待观察）, note }
//   · verdict '重点相处' | '继续观察' | '淘汰' | ''（还没下结论）
//
// 库顶 hardRules：{ H1: '28–36 岁', ... } —— 覆盖 HARD_ITEMS 默认标准文案（全局，
// 不因某张卡改）。面板详情里「标准值可编辑」写的就是这里。
//
// 评判标准本身写在 项目信息.md §四（人看、场景 AI 开场读）；
// 这里只放**打分要用的结构化定义**（面板渲染选项、评级计算），两处改动要同步。

import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.mjs';

const FILE = '评分卡.json';

/** 硬性条件：id → [名称, 标准一句话]。与 项目信息.md §四 对齐（H2 已拍板 ≥175）。 */
export const HARD_ITEMS = {
  H1: ['年龄', '27–35 岁【初稿】'],
  H2: ['身高', '≥ 175cm'],
  H3: ['体重', 'BMI 18.5–24（按身高体重算）'],
  H4: ['成都住房', '在成都有房（含在还贷）'],
  H5: ['成都车牌', '有车（含在还贷）'],
  H6: ['抽烟', '不抽，应酬也不抽'],
  H7: ['纹身', '无纹身'],
  H8: ['婚史子女', '未婚、无子女【初稿】'],
  H9: ['定居', '人已在成都或 1 年内明确来成都'],
  H10: ['感情现状', '单身、无暧昧、以结婚为目的'],
  H11: ['打牌', '不打牌'],
  H12: ['喝酒', '不喝酒'],
  H13: ['学历', '本科及以上【初稿】'],
};

/** 加分项：id → [名称, 是否关键★]。★ 关键项 <3 分即淘汰。 */
export const BONUS_ITEMS = {
  S1: ['性格情绪稳', true],
  S2: ['爱心善良', true],
  S3: ['责任心', false],
  S4: ['沟通', false],
  S5: ['三观消费', true],
  S6: ['上进心', false],
  S7: ['生活能力', false],
  S8: ['生活情趣', false],
  S9: ['家庭关系', false],
  S10: ['对我的态度', true],
};

export const VERDICTS = ['重点相处', '继续观察', '淘汰'];

/**
 * 基本信息：每张卡填「他本人」的事实情况（区别于硬性的全局标准值）。
 * 行上存 row.info = { age: '32', height: '180', ... }，全是自由文本，详情里直接改。
 */
export const INFO_ITEMS = {
  age: '年龄',
  height: '身高',
  weight: '体重',
  smoke: '抽烟',
  tattoo: '纹身',
  cards: '打牌',
  drink: '喝酒',
  housing: '住房',
  car: '车',
  education: '学历',
  marriage: '婚史',
  settle: '定居',
  relationship: '感情经历',
  zodiac: '星座',
  mbti: 'MBTI',
};

const MAX_NOTE = 200;
const MAX_JOB = 40;
const MAX_CHANNEL = 40;
const MAX_RULE = 80;
const MAX_INFO = 40;

function dbPath() {
  return path.join(PATHS.memory, 'partner', FILE);
}

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(dbPath(), 'utf8'));
    if (j && Array.isArray(j.rows)) {
      // 字段比部分行年长时读时归一（教训见想法库 rounds）
      if (!j.hardRules || typeof j.hardRules !== 'object') j.hardRules = {};
      for (const r of j.rows) normalizeRow(r);
      return j;
    }
  } catch (e) { /* 还没有 = 空库 */ }
  return { version: 1, nextId: 1, hardRules: {}, rows: [] };
}

function save(db) {
  const p = dbPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
  return p;
}

/** 行结构归一：缺的字段补全默认形状。 */
function normalizeRow(r) {
  if (!r || typeof r !== 'object') return;
  if (typeof r.job !== 'string') r.job = '';
  else r.job = r.job.slice(0, MAX_JOB);
  if (typeof r.channel !== 'string') r.channel = '';
  else r.channel = r.channel.slice(0, MAX_CHANNEL);
  if (typeof r.note !== 'string') r.note = '';
  else r.note = r.note.slice(0, MAX_NOTE);
  if (!r.info || typeof r.info !== 'object') r.info = {};
  for (const k of Object.keys(INFO_ITEMS)) {
    const v = r.info[k];
    r.info[k] = typeof v === 'string' ? v.trim().slice(0, MAX_INFO) : '';
  }
  if (!r.hard || typeof r.hard !== 'object') r.hard = {};
  for (const k of Object.keys(HARD_ITEMS)) {
    const v = r.hard[k];
    r.hard[k] = v === 'pass' || v === 'fail' ? v : 'unknown';
  }
  if (!Array.isArray(r.red)) r.red = [];
  if (!r.bonus || typeof r.bonus !== 'object') r.bonus = {};
  for (const k of Object.keys(BONUS_ITEMS)) {
    const it = r.bonus[k];
    const score = it && Number.isFinite(Number(it.score)) ? Number(it.score) : -1;
    r.bonus[k] = {
      score: Math.min(5, Math.max(-1, score)),
      note: it && typeof it.note === 'string' ? it.note.slice(0, MAX_NOTE) : '',
    };
  }
  if (VERDICTS.indexOf(r.verdict) < 0) r.verdict = '';
}

/**
 * 合并默认 HARD_ITEMS 与库顶 hardRules 覆盖，形状仍是 { H1: [名称, 标准文案], ... }。
 * 面板渲染 / GET 一律走这里，别直接吐 HARD_ITEMS 常量。
 */
export function getHardItems() {
  const db = load();
  const out = {};
  for (const [k, [name, defRule]] of Object.entries(HARD_ITEMS)) {
    const ov = db.hardRules && typeof db.hardRules[k] === 'string' ? db.hardRules[k].trim() : '';
    out[k] = [name, ov || defRule];
  }
  return out;
}

/** 改一条硬性标准文案（全局）。空串 = 清回 HARD_ITEMS 默认。 */
export function setHardRule(key, rule) {
  if (!(key in HARD_ITEMS)) return { ok: false, error: '没有这条硬性：' + key };
  const db = load();
  if (!db.hardRules || typeof db.hardRules !== 'object') db.hardRules = {};
  const text = String(rule == null ? '' : rule).trim().slice(0, MAX_RULE);
  if (!text || text === HARD_ITEMS[key][1]) delete db.hardRules[key];
  else db.hardRules[key] = text;
  save(db);
  return { ok: true, hard: getHardItems(), key, rule: (getHardItems())[key][1] };
}

function rowOf(db, id) {
  const n = Number(id);
  return db.rows.find((r) => r.id === n) || null;
}

export function get(id) {
  return rowOf(load(), id);
}

/** 全部卡片（新的在前），附计算好的汇总：hardPass / hardFail / bonusTotal / rating。 */
export function list() {
  const db = load();
  const rows = db.rows.slice().sort((a, b) => b.id - a.id);
  return rows.map((r) => Object.assign({}, r, summary(r)));
}

/**
 * 按项目信息 §四 的规则算评级（面板实时显示用，存 verdict 仍由人拍板）。
 *   硬性任一 fail 或有红线 → 淘汰
 *   加分关键项（★）任一 0–2 分 → 淘汰
 *   硬性全过 + 加分 ≥40 → 重点相处；32–39 → 继续观察；<32 → 淘汰
 *   待观察项（score<0）>3 个 → 先按已知分算，标 ratingPending
 */
export function summary(row) {
  const hardKeys = Object.keys(HARD_ITEMS);
  const hardPass = hardKeys.filter((k) => row.hard[k] === 'pass').length;
  const hardFail = hardKeys.filter((k) => row.hard[k] === 'fail').length;
  const hardUnknown = hardKeys.filter((k) => row.hard[k] === 'unknown').length;
  let bonusTotal = 0;
  let bonusScored = 0;
  let pending = 0;
  let starLow = false;
  for (const [k, [, star]] of Object.entries(BONUS_ITEMS)) {
    const s = row.bonus[k].score;
    if (s < 0) pending += 1;
    else { bonusTotal += s; bonusScored += 1; if (star && s < 3) starLow = true; }
  }
  let rating = '';
  if (hardFail > 0 || row.red.length > 0 || starLow) rating = '淘汰';
  else if (hardUnknown > 0) rating = '待核实';
  else if (pending > 3) rating = '继续观察';
  else if (bonusTotal >= 40) rating = '重点相处';
  else if (bonusTotal >= 32) rating = '继续观察';
  else rating = '淘汰';
  return { hardPass, hardFail, hardUnknown, bonusTotal, bonusScored, pending, rating };
}

/** 开一张卡：只要称呼。硬性全 unknown、红线空、加分全待观察。 */
export function add(name) {
  const db = load();
  const n = String(name || '').trim().slice(0, 20);
  if (!n) return { ok: false, error: '要个称呼（以后就认这个）' };
  if (db.rows.some((r) => r.name === n)) return { ok: false, error: '已经有叫「' + n + '」的卡了' };
  const row = { id: db.nextId || 1, createdAt: Date.now(), name: n };
  normalizeRow(row);
  db.nextId = row.id + 1;
  db.rows.push(row);
  save(db);
  return { ok: true, row, total: db.rows.length };
}

/** 改称呼 / 职业 / 认识渠道 / 备注 / 基本信息（info，部分合并）/ 下结论。 */
export function update(id, patch = {}) {
  const db = load();
  const row = rowOf(db, id);
  if (!row) return { ok: false, error: '没有这张卡：#' + id };
  if (patch.name != null) {
    const n = String(patch.name || '').trim().slice(0, 20);
    if (!n) return { ok: false, error: '称呼不能空' };
    row.name = n;
  }
  if (patch.job != null) {
    row.job = String(patch.job || '').trim().slice(0, MAX_JOB);
  }
  if (patch.channel != null) {
    row.channel = String(patch.channel || '').trim().slice(0, MAX_CHANNEL);
  }
  if (patch.note != null) {
    row.note = String(patch.note || '').trim().slice(0, MAX_NOTE);
  }
  if (patch.info != null && typeof patch.info === 'object') {
    for (const k of Object.keys(INFO_ITEMS)) {
      if (patch.info[k] != null) {
        row.info[k] = String(patch.info[k] || '').trim().slice(0, MAX_INFO);
      }
    }
  }
  if (patch.verdict != null) {
    const v = String(patch.verdict || '').trim();
    if (v && VERDICTS.indexOf(v) < 0) return { ok: false, error: '不认识的结论：' + v };
    row.verdict = v;
  }
  save(db);
  return { ok: true, row };
}

/**
 * 记一项：
 *   hard  — 硬性单项 pass/fail/unknown
 *   red   — 红线增删（value=add|del）
 *   bonus — 加分 0–5 或 -1 待观察 + 事由
 *   rule  — 改全局硬性标准文案（不绑某张卡；id 可传 0；value=新文案）
 */
export function score(id, kind, key, value, note) {
  // 标准文案是全局的，不依赖某张卡
  if (kind === 'rule') {
    const r = setHardRule(key, value);
    if (!r.ok) return r;
    return { ok: true, hard: r.hard, key: r.key, rule: r.rule };
  }
  const db = load();
  const row = rowOf(db, id);
  if (!row) return { ok: false, error: '没有这张卡：#' + id };
  const why = String(note || '').slice(0, MAX_NOTE);
  if (kind === 'hard') {
    if (!(key in HARD_ITEMS)) return { ok: false, error: '没有这条硬性：' + key };
    const v = String(value || '');
    if (['pass', 'fail', 'unknown'].indexOf(v) < 0) return { ok: false, error: '硬性只能 pass / fail / unknown' };
    row.hard[key] = v;
  } else if (kind === 'red') {
    if (!(key in { R1: 1, R2: 1, R3: 1, R4: 1, R5: 1 })) return { ok: false, error: '没有这条红线：' + key };
    const on = value === 'add';
    row.red = row.red.filter((r) => r.item !== key);
    if (on) row.red.push({ item: key, note: why });
  } else if (kind === 'bonus') {
    if (!(key in BONUS_ITEMS)) return { ok: false, error: '没有这条加分：' + key };
    const s = Number(value);
    if (!Number.isFinite(s) || s < -1 || s > 5 || !Number.isInteger(s)) {
      return { ok: false, error: '加分是 0–5 的整数（-1 = 待观察）' };
    }
    row.bonus[key] = { score: s, note: why };
  } else {
    return { ok: false, error: '不认识的类型：' + kind };
  }
  save(db);
  return { ok: true, row, summary: summary(row) };
}

/** 删卡：真删出表，整行进回收站。 */
export function remove(id) {
  const db = load();
  const idx = db.rows.findIndex((r) => r.id === Number(id));
  if (idx < 0) return { ok: false, error: '没有这张卡：#' + id };
  const [row] = db.rows.splice(idx, 1);
  save(db);
  const dir = path.join(PATHS.data, 'trash', 'partner');
  fs.mkdirSync(dir, { recursive: true });
  const name = 'partner-#' + row.id + '-' + Date.now() + '.json';
  fs.writeFileSync(path.join(dir, name), JSON.stringify(row, null, 2) + '\n', 'utf8');
  return { ok: true, removed: row, trash: 'backend/data/trash/partner/' + name, total: db.rows.length };
}
