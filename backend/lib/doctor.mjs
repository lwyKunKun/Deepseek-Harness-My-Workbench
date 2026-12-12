// doctor.mjs —— 自检（可被界面调用）
//
// ⚠ 判据原则：**看得见的落点才算过**。
//   「我改了配置」不等于「它生效了」—— 这里查的是文件、连接、画面前置条件。
//
// 这份是**模块**：界面上的「自检」按钮调它，不用开命令行。
//
// 两种口径：
//   doctor()            —— 全局（工作台桌面 / 自检按钮）
//   doctor({ scene })   —— 只查这一个场景（场景详情里的「体检」面板）

import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ENGINE, SERVER, MEMORY_SOFT_LIMIT } from './config.mjs';
import { loadScenes } from './scenes.mjs';
import { probe } from './engine.mjs';
import { getCookie, rpc, flattenSessions } from './dsh-cli.mjs';
import * as loadGate from './loadgate.mjs';
import * as gpu from './gpu.mjs';
import * as dispatch from './dispatch.mjs';
import * as triage from './triage.mjs';
import * as mem from './memory.mjs';
import { ownedPorts } from './panelports.mjs';

// 跟 server.mjs 同一套戳：插件热加载时 authority/selftest/writelog 也要是新的
const STAMP = import.meta.url.includes('?') ? '?' + import.meta.url.split('?')[1] : '';
const authority = await import('./authority.mjs' + STAMP);
const writelog = await import('./writelog.mjs' + STAMP);
const selftest = await import('./selftest.mjs' + STAMP);

function collectHarnessSessions(scenes, onlySceneId) {
  const sessions = [];
  for (const sc of scenes) {
    if (onlySceneId && sc.id !== onlySceneId) continue;
    for (const p of sc.panels || []) {
      if (p.type === 'harness' && p.sessionId) {
        sessions.push({ sessionId: p.sessionId, scene: sc.id, sceneName: sc.name });
      }
    }
  }
  return sessions;
}

/** 场景级体检：只看跟这个场景有关的项。 */
async function doctorScene(sceneId) {
  const rows = [];
  const check = (name, ok, detail) => rows.push({ name, ok: !!ok, detail: detail || '', scope: 'scene' });

  const scenes = loadScenes();
  const sc = scenes.find((s) => s.id === sceneId);
  if (!sc) {
    check('场景存在', false, '找不到场景 id=' + sceneId);
    return { rows, fail: 1, ok: false, scene: sceneId };
  }

  // ① 场景配置
  check('场景配置', !(sc.errors || []).length,
    (sc.errors || []).length ? sc.errors.join('; ') : sc.name + '（' + sc.id + '）配置合法');

  // ② 记忆结构 + §〇
  {
    const h = mem.health(sc.id);
    check('记忆结构', h.problems.length === 0,
      h.problems.length ? h.problems.join('；') : '有 项目信息.md + 身份卡.md');
    check('§〇 红线', h.sec0 <= MEMORY_SOFT_LIMIT,
      h.sec0 > MEMORY_SOFT_LIMIT
        ? '§〇 ' + h.sec0 + 'B 超 4KB'
        : '§〇 ' + h.sec0 + 'B 在 4KB 内'
          + (h.warns.length ? '（⚠ ' + h.warns.join('；') + '）' : ''));
  }

  // ③ 会话绑定（只看本场景 harness 面板）
  {
    const cookie = await getCookie();
    const harness = (sc.panels || []).filter((p) => p.type === 'harness');
    if (!harness.length) {
      check('会话绑定', true, '本场景没有 AI 面板');
    } else if (!cookie) {
      check('会话绑定', false, '没认证 —— 打开工作台界面点右上角「引擎」连一次');
    } else {
      const listRes = await rpc('session/list', { _request: {} }, cookie);
      const sessions = listRes.ok ? flattenSessions(listRes.value) : [];
      const byId = new Map(sessions.map((s) => [s.sessionId, s]));
      let miss = 0;
      let bound = 0;
      const details = [];
      for (const p of harness) {
        if (!p.sessionId) { miss++; details.push(p.id + ' 没写 sessionId'); continue; }
        const s = byId.get(p.sessionId);
        if (!s) { miss++; details.push(p.id + ' 的 sessionId 在引擎里找不到'); continue; }
        bound++;
        if (p.sessionTitle && s.title && s.title !== p.sessionTitle) {
          miss++; details.push(p.id + ' 标题对不上');
        }
      }
      check('会话绑定', miss === 0,
        miss === 0 ? bound + ' 个 AI 面板都绑到真实会话了'
          : miss + ' 个面板有问题：' + details.slice(0, 4).join('；'));
    }
  }

  // ④ 本场景越界（只扫本场景会话）
  {
    const sessions = collectHarnessSessions([sc]);
    const rep = authority.audit({ sessions });
    check('本场景越界', rep.violations.length === 0,
      rep.violations.length
        ? rep.violations.length + ' 次越界：' + rep.violations.slice(0, 3).map((v) => v.path).join('；')
        : '扫了 ' + rep.scanned + ' 个会话 / ' + rep.touches.length + ' 次写入，0 次越界'
          + ((rep.ratified || []).length ? '（另有 ' + rep.ratified.length + ' 次机主已追认的历史写入）' : ''));
  }

  // ⑤ 本场景写痕撞车（丢行才算红）
  {
    const sessions = collectHarnessSessions(scenes); // 全量写入史，再滤本场景
    const hist = writelog.buildHistory({ sessions });
    const mine = hist.collisions.filter((c) => c.by === sc.id || c.over === sc.id || c.byName === sc.name || c.overName === sc.name);
    const lost = mine.filter((c) => c.lostCount > 0);
    check('写痕与撞车', lost.length === 0,
      mine.length === 0
        ? '本场景没有同路径两个写入者'
        : mine.length + ' 次撞车（其中 ' + lost.length + ' 次真的丢了行）'
          + (mine.length ? '：' + mine.slice(0, 2).map((c) => c.byName + '→' + c.overName).join('；') : ''));
  }

  // ⑥ 项目目录（有绑才查）
  {
    const root = sc.projectRoot || (sc.meta && sc.meta.projectRoot) || '';
    if (!root) {
      check('项目目录', true, '本场景未绑定项目目录');
    } else {
      const ok = fs.existsSync(root);
      check('项目目录', ok, ok ? root : '绑定了但不存在：' + root);
    }
  }

  // ⑦ 本场景在地盘表里
  {
    const t = authority.loadTerritory();
    const entry = (t.scenes || {})[sc.id];
    check('地盘登记', !!entry,
      entry
        ? '地盘 ' + ((entry.territory || []).length) + ' 条 · notTouch ' + ((entry.notTouch || []).length) + ' 条'
        : 'territory.json 里没有 ' + sc.id + ' —— 写文件会被判未登记');
  }

  const fail = rows.filter((r) => !r.ok).length;
  return { rows, fail, ok: fail === 0, scene: sceneId, sceneName: sc.name };
}

/** 全局体检（工作台桌面）。 */
async function doctorGlobal() {
  const rows = [];
  const check = (name, ok, detail) => rows.push({ name, ok: !!ok, detail: detail || '', scope: 'platform' });

  // ① Node
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number(process.versions.node.split('.')[1]);
  check('Node 版本', major > 22 || (major === 22 && minor >= 9), '当前 ' + process.versions.node + '（需要 >=22.9）');

  // ② 引擎在不在
  const st = await probe();
  check('引擎连通', st.up, ENGINE.base + (st.up ? '  ✓ HTTP ' + st.status : '  ✗ 没连上（先起 dsh web）'));

  // ③ 前端文件齐不齐（2026-11-23 起：frontend/web + backend/server.mjs）
  const need = [
    'frontend/web/index.html',
    'frontend/web/style.css',
    'frontend/web/app.js',
    'frontend/web/panels.js',
    'frontend/web/pin.js',
    'backend/server.mjs',
  ];
  const missing = need.filter((f) => !fs.existsSync(path.join(PATHS.root, f)));
  check('前端文件', !missing.length, missing.length ? '缺：' + missing.join(', ') : need.length + ' 个都在');

  // ④ 场景配置能解析吗
  const scenes = loadScenes();
  const badScenes = scenes.filter((s) => (s.errors || []).length);
  check('场景配置', scenes.length > 0 && !badScenes.length,
    scenes.length === 0 ? 'scenarios/ 里没有场景'
      : badScenes.length ? badScenes.map((s) => s.id + ': ' + s.errors.join('; ')).join(' | ')
        : scenes.length + ' 个场景都合法');

  // ⑤ 面板类型都注册了吗
  const regSrc = fs.readFileSync(path.join(PATHS.web, 'panels.js'), 'utf8');
  const registered = new Set([...regSrc.matchAll(/^PANELS\.([A-Za-z0-9_-]+)\s*=/gm)].map((m) => m[1]));
  const usedTypes = new Set();
  for (const s of scenes) for (const p of s.panels || []) usedTypes.add(p.type);
  const unknown = [...usedTypes].filter((t) => !registered.has(t));
  check('面板类型注册', !unknown.length,
    unknown.length ? '没注册：' + unknown.join(', ') + '（面板会显示成灰字，不会报错）'
      : [...usedTypes].join(', ') || '没有面板');

  // ⑥ 端口没被占（⚠ 要分清「被谁占」：插件模式下这些端口是我们自己开的）
  const net = await import('node:net');
  const probePort = (port) => new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.setTimeout(600, () => { s.destroy(); resolve(false); });
  });
  const busy = [];
  for (const p of [SERVER.port, SERVER.port + 1]) if (await probePort(p)) busy.push(p);
  const running = busy.indexOf(SERVER.port) >= 0;
  const mine = ownedPorts();
  const foreign = busy.filter((p) => !mine.includes(p));
  check('工作台端口', running || busy.length === 0 || foreign.length === 0,
    running ? SERVER.port + ' 已被占用 ⇒ 工作台正在跑（正常）'
      : foreign.length ? '面板端口被占：' + foreign.join(', ') + '（换个 WB_PANEL_PORT_BASE）'
        : busy.length ? '面板端口 ' + busy.join(', ') + ' 由工作台自己占着（正常：跑在 DSH 引擎里）'
          : SERVER.port + ' 空着，可以启动');

  // ⑦ 引擎认证 + 会话绑定
  const cookie = await getCookie();
  if (!cookie) {
    check('引擎认证', false, '没认证 —— 打开工作台界面点右上角「引擎」连一次，或设 DSH_TOKEN');
  } else {
    const listRes = await rpc('session/list', { _request: {} }, cookie);
    const sessions = listRes.ok ? flattenSessions(listRes.value) : [];
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    check('引擎认证', true, '已认证，引擎里 ' + sessions.length + ' 条会话');

    let miss = 0;
    let bound = 0;
    const details = [];
    for (const sc of scenes) {
      for (const p of sc.panels || []) {
        if (p.type !== 'harness') continue;
        if (!p.sessionId) { miss++; details.push(sc.id + '/' + p.id + ' 没写 sessionId'); continue; }
        const s = byId.get(p.sessionId);
        if (!s) { miss++; details.push(sc.id + '/' + p.id + ' 的 sessionId 在引擎里找不到'); continue; }
        bound++;
        if (p.sessionTitle && s.title && s.title !== p.sessionTitle) {
          miss++; details.push(sc.id + '/' + p.id + ' 标题对不上');
        }
      }
    }
    check('会话绑定', miss === 0, miss === 0 ? bound + ' 个 AI 面板都绑到真实会话了'
      : miss + ' 个面板有问题：' + details.slice(0, 4).join('；'));
  }

  // ⑧ 记忆结构与红线：一个场景 = 一个 项目信息.md + 一张 身份卡
  {
    const scenes2 = loadScenes();
    const missing2 = [];
    const over = [];
    const warns = [];
    for (const sc of scenes2) {
      const h = mem.health(sc.id);
      h.problems.forEach((p) => missing2.push(sc.id + ' ' + p));
      if (h.sec0 > MEMORY_SOFT_LIMIT) over.push(sc.id + ' §〇 ' + h.sec0 + 'B');
      h.warns.forEach((w) => warns.push(sc.id + ' ' + w));
    }
    check('记忆结构', missing2.length === 0,
      missing2.length ? '缺：' + missing2.join('；') : scenes2.length + ' 个场景都有 项目信息.md + 身份卡.md');
    check('§〇 红线', over.length === 0,
      over.length ? '超 4KB：' + over.join('；') : '所有 §〇 都在 4KB 内' + (warns.length ? '（⚠ ' + warns.join('；') + '）' : ''));
  }

  // ⑧b 宪法与索引在不在
  {
    const ag = mem.sharedPath(mem.AGENTS_FILE);
    const idx = mem.sharedPath(mem.INDEX_FILE);
    const agOk = fs.existsSync(ag) && fs.statSync(ag).size > 200;
    const idxOk = fs.existsSync(idx) && fs.statSync(idx).size > 100;
    check('宪法在位', agOk, agOk ? 'AGENTS.md ' + Math.round(fs.statSync(ag).size / 1024 * 10) / 10 + 'K' : '缺 memory/_共享记忆/AGENTS.md');
    check('索引在位', idxOk, idxOk ? '索引.md ' + Math.round(fs.statSync(idx).size / 1024 * 10) / 10 + 'K' : '缺 memory/_共享记忆/索引.md（AI 就得全量扫目录）');
  }

  // ⑨ 负载闸能不能量
  {
    const g = await loadGate.gate({ samples: 1, intervalMs: 200 });
    check('负载闸可判定', g.verdict !== 'unknown',
      g.verdict === 'unknown'
        ? '⚠ 量不到 ⇒ 按「别派」处理（不是「可派单」）'
        : g.text + '（CPU ' + g.cpu + '% · 内存 ' + g.ram + '% · ' + g.ramMode + '）');
  }

  // ⑩ 派单台账
  {
    const ls = dispatch.lines();
    const mine2 = ls.filter((l) => l.state === '已投递');
    const waiting = ls.filter((l) => l.state === '已投递');
    const unacked = ls.filter((l) => l.state === '未回执');
    check('派单台账', true,
      ls.length + ' 条线 · 待回 ' + mine2.length + ' · 未回执 ' + unacked.length
      + (waiting.length ? ' · 等我回 ' + waiting.length : ''));
  }

  // ⑪ GPU 判据
  {
    const probeG = await gpu.probeGpu();
    const v = gpu.shouldUseGpu('ocr', probeG);
    const v2 = gpu.shouldUseGpu('llm', probeG);
    check('GPU 判据', !!v.why && !!v2.why,
      'OCR → ' + (v.useGpu ? 'GPU' : 'CPU/远端') + '；LLM → ' + (v2.useGpu ? 'GPU' : '远端 API')
      + '（判据只此一处）');
  }

  // ⑫ 机制文件在不在
  {
    const need2 = ['派单机制.md', 'GPU优先.md'];
    const dir = path.join(PATHS.memory, '_共享记忆');
    const missing2 = need2.filter((f) => !fs.existsSync(path.join(dir, f)));
    check('机制文件', !missing2.length,
      missing2.length ? '缺：' + missing2.join('、') + '（AI 读不到就没法按规矩办事）'
        : need2.join('、') + ' 都在');
  }

  // ⑬ 修改权分档
  {
    const t = authority.loadTerritory();
    const terrOk = t && t.ruleOwner && Object.keys(t.scenes || {}).length >= 2 && (t.rules || []).length;
    check('地盘表', !!terrOk,
      terrOk ? t.ruleOwner + ' 是规则负责人 · ' + Object.keys(t.scenes).length + ' 个场景有地盘 · '
        + (t.rules || []).length + ' 份 A 档规矩'
        : 'territory.json 读不到或没填全');

    const ownerId = authority.resolveSceneId(t.ruleOwner || 'command');
    const own = authority.check('backend/memory/' + ownerId + '/定位卡.md', ownerId);
    const other = authority.check('backend/memory/research/场景私有记忆.md', t.ruleOwner || 'command');
    // research 已删：别人的地盘用 reading 代替
    const other2 = authority.check('backend/memory/reading/场景私有记忆.md', t.ruleOwner || 'command');
    const rule = authority.check((t.rules || [])[0] || 'territory.json', 'reading');
    const tool = authority.check('backend/lib/authority.mjs', 'reading');
    void other;
    check('分档判定', own.allowed && !other2.allowed && !rule.allowed && !tool.allowed,
      '自己地盘 ' + own.tier + ' 允许 · 别人的 ' + other2.tier + ' 拒绝 · 规矩 ' + rule.tier
      + ' 拒绝 · 工具 ' + tool.tier + ' 拒绝');

    const sessions = collectHarnessSessions(loadScenes());
    const rep = authority.audit({ sessions });
    // 按场景归个类，方便一眼看出是「历史真越界」还是路径误报
    const byScene = {};
    for (const v of rep.violations) byScene[v.scene] = (byScene[v.scene] || 0) + 1;
    const summary = Object.entries(byScene).map(([id, n]) => id + '×' + n).join('、');
    check('越界审计', rep.violations.length === 0,
      rep.violations.length
        ? rep.violations.length + ' 次越界（' + summary + '）：'
          + rep.violations.slice(0, 3).map((v) => v.scene + '→' + v.path).join('；')
          + ' —— 路径已归一；剩的是会话日志里真写过别人的 C/E 档'
        : '扫了 ' + rep.scanned + ' 个会话 / ' + rep.touches.length + ' 次写入，0 次越界'
          + ((rep.ratified || []).length ? '（另有 ' + rep.ratified.length + ' 次机主已追认的历史写入）' : ''));
  }

  // ⑭ 越界审计自测
  {
    const at = selftest.authoritySelfTest();
    check('越界审计自测', at.ok, at.rows.map((r) => r.detail).join('；'));
  }

  // ⑮ 分诊
  {
    const t = authority.loadTerritory();
    const rules = (t.soleResponsibility || []).length;
    const hit = triage.suggestOwner('清理一下 data/ 里的旧日志');
    const miss = triage.suggestOwner('随便看看');
    const alive = new Set(loadScenes().map((s) => s.id));
    const ok = rules > 0 && hit && alive.has(hit.scene) && !miss;
    check('唯一对口判定', ok,
      rules + ' 条规则 · 「清理…」⇒ ' + (hit ? hit.sceneName + (alive.has(hit.scene) ? '' : '（⚠ 角色不存在）') : '?')
      + ' · 「随便看看」⇒ ' + (miss ? miss.sceneName : '没有对口场景（该问机主）'));

    const rep = triage.scan({ scenes: loadScenes(), sessionIds: [] });
    check('分诊扫描', true,
      '扫出 ' + rep.counts.total + ' 条 · 有主 ' + rep.counts.owned
      + ' · 无主 ' + rep.counts.unowned + '（每条无主都带建议或「问机主」）');
  }

  // ⑯ 写痕自测
  {
    const wt = selftest.writelogSelfTest();
    check('写痕自测', wt.ok, wt.rows.map((r) => r.detail).join('；'));
  }

  // ⑰ 当前有没有真撞车
  {
    const sessions = collectHarnessSessions(loadScenes());
    const hist = writelog.buildHistory({ sessions });
    const lost = hist.collisions.filter((c) => c.lostCount > 0);
    check('写痕与撞车', lost.length === 0,
      hist.collisions.length === 0
        ? hist.writeCount + ' 次写入，没有同路径两个写入者'
        : hist.collisions.length + ' 次撞车（其中 ' + lost.length + ' 次真的丢了行）'
          + '：' + hist.collisions.slice(0, 2).map((c) => c.byName + '→' + c.overName).join('；'));
  }

  const fail = rows.filter((r) => !r.ok).length;
  return { rows, fail, ok: fail === 0 };
}

/**
 * @param {object} [opts]
 * @param {string} [opts.scene] 场景 id；有则只跑场景级体检
 */
export async function doctor(opts = {}) {
  const scene = opts.scene ? String(opts.scene).trim() : '';
  if (scene) return doctorScene(scene);
  return doctorGlobal();
}

/** 人读的输出（脚本入口用）。 */
export function format(report) {
  const lines = [''];
  if (report.scene) lines.push('场景：' + (report.sceneName || report.scene));
  for (const r of report.rows) {
    lines.push((r.ok ? '✓ ' : '✗ ') + r.name + (r.detail ? ' — ' + r.detail : ''));
  }
  lines.push('');
  lines.push(report.ok ? '✅ 全部通过' : '⛔ ' + report.fail + ' 项未通过');
  lines.push('');
  return lines.join('\n');
}
