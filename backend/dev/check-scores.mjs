// 评分卡底座自测：job/channel/note 读时归一、update、hardRules 覆盖、rule 打分、不污染存量
// 用法：node backend/dev/check-scores.mjs
// ⚠ WB_ROOT 必须是 workbench 根（不是 backend/），否则会写到 backend/backend/memory

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.WB_ROOT = path.join(HERE, '..', '..');

const scores = await import('../lib/scores.mjs');
const { PATHS } = await import('../lib/config.mjs');

const FILE = path.join(PATHS.memory, 'partner', '评分卡.json');
const BACKUP = FILE + '.check-scores.bak';
let failed = 0;
function ok(cond, msg) {
  if (cond) console.log('  ✓', msg);
  else { console.error('  ✗', msg); failed += 1; }
}

// 备份真库，测完还原
const had = fs.existsSync(FILE);
if (had) fs.copyFileSync(FILE, BACKUP);

try {
  // 用隔离 nextId 空间：先读现有，记下来测完清掉我们加的卡
  const before = scores.list().map((r) => r.id);

  console.log('1. add + 读时归一 job/channel');
  const a = scores.add('__scores_test_甲__');
  ok(a.ok, '开卡 ok');
  ok(a.row.job === '' && a.row.channel === '', '新卡 job/channel 空串');
  ok(a.row.hard.H1 === 'unknown', '硬性默认 unknown');

  console.log('2. update job/channel');
  const u = scores.update(a.row.id, { job: '产品经理', channel: '朋友介绍' });
  ok(u.ok && u.row.job === '产品经理' && u.row.channel === '朋友介绍', '职业/渠道写上');
  const again = scores.get(a.row.id);
  ok(again.job === '产品经理' && again.channel === '朋友介绍', '落盘后再读仍在');

  console.log('3. 截断超长');
  const long = 'x'.repeat(100);
  const u2 = scores.update(a.row.id, { job: long, channel: long });
  ok(u2.row.job.length === 40 && u2.row.channel.length === 40, 'job/channel 截到 40');
  const un = scores.update(a.row.id, { note: '朋友婚礼上认识的' });
  ok(un.ok && un.row.note === '朋友婚礼上认识的', '备注写上');
  const un2 = scores.update(a.row.id, { note: 'y'.repeat(300) });
  ok(un2.row.note.length === 200, 'note 截到 200');

  console.log('3.5 update 基本信息 info');
  const ui = scores.update(a.row.id, { info: { age: '32', height: '180cm', bogus: '不认识' } });
  ok(ui.ok && ui.row.info.age === '32' && ui.row.info.height === '180cm', 'info 写上（未知键忽略）');
  ok(ui.row.info.weight === '', '未填的 info 键归一成空串');
  const ui2 = scores.update(a.row.id, { info: { weight: long } });
  ok(ui2.ok && ui2.row.info.weight.length === 40, 'info 超长截到 40');
  const ui3 = scores.update(a.row.id, { info: { zodiac: '天蝎座', mbti: 'INTJ' } });
  ok(ui3.ok && ui3.row.info.zodiac === '天蝎座' && ui3.row.info.mbti === 'INTJ', '星座/MBTI 写上');

  console.log('4. hardRules 覆盖 / 清空回默认');
  const initialRules = (() => {
    try { return Object.keys(JSON.parse(fs.readFileSync(FILE, 'utf8')).hardRules || {}); }
    catch (_) { return []; }
  })();
  // 真库可能已覆盖若干键（主人会在 UI 改标准），挑一个当前未被覆盖的键当对照组
  const probeKey = Object.keys(scores.HARD_ITEMS).find((k) => k !== 'H1' && !initialRules.includes(k)) || 'H2';
  const defH1 = scores.HARD_ITEMS.H1[1];
  const r1 = scores.setHardRule('H1', '28–36 岁【测试】');
  ok(r1.ok && r1.rule === '28–36 岁【测试】', 'setHardRule 生效');
  const merged = scores.getHardItems();
  ok(merged.H1[1] === '28–36 岁【测试】', 'getHardItems 返回覆盖值');
  ok(merged[probeKey][1] === scores.HARD_ITEMS[probeKey][1], '未覆盖的 ' + probeKey + ' 仍是默认');
  const r2 = scores.score(0, 'rule', 'H1', '');
  ok(r2.ok && r2.hard.H1[1] === defH1, '空串清回默认（via score kind=rule）');

  console.log('5. score kind=rule 非法 key');
  const bad = scores.score(0, 'rule', 'H99', 'x');
  ok(!bad.ok, '非法 H99 拒绝');

  console.log('6. 存量行无 job 字段时 list 归一');
  // 直接往库塞一条缺字段的老行
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  raw.rows.push({
    id: 999001,
    createdAt: Date.now(),
    name: '__scores_legacy__',
    hard: {}, red: [], bonus: {}, verdict: '',
  });
  fs.writeFileSync(FILE, JSON.stringify(raw, null, 2) + '\n');
  const listed = scores.list().find((r) => r.id === 999001);
  ok(listed && listed.job === '' && listed.channel === '' && listed.note === '', '老行 list 时补 job/channel/note');
  ok(listed.hard.H1 === 'unknown', '老行 hard 归一');

  console.log('7. 不破坏真实存量 id');
  const afterReal = scores.list().filter((r) => before.includes(r.id));
  ok(afterReal.length === before.length, '原有卡还在（' + before.length + '）');

  // 清测试行
  for (const id of [a.row.id, 999001]) {
    try { scores.remove(id); } catch (_) { /* */ }
  }
  // 清 hardRules 测试残留
  scores.setHardRule('H1', '');

  // 先还原再 exit —— process.exit 会跳过 finally
  if (had) {
    fs.copyFileSync(BACKUP, FILE);
    fs.unlinkSync(BACKUP);
  }
  console.log(failed ? '\nFAIL ' + failed : '\nPASS 全绿');
  process.exit(failed ? 1 : 0);
} catch (e) {
  if (had && fs.existsSync(BACKUP)) {
    fs.copyFileSync(BACKUP, FILE);
    try { fs.unlinkSync(BACKUP); } catch (_) { /* */ }
  }
  throw e;
}
