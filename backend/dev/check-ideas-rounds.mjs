#!/usr/bin/env node
// dev/check-ideas-rounds.mjs —— 验想法库「接着聊」对话轮次
//
// 跑法：node dev/check-ideas-rounds.mjs
//
// 验：
//   ① 底座 appendRound：记两轮 / 返回轮号 / 空轮与超长被拒 / 没这条想法被拒
//   ② 接口 POST /api/ideas/round：真路由 happy path（建临时场景）、假场景 404、空轮 400
//   ③ list 把 rounds 全量带给前端（详情弹层靠它）
// 用临时场景 ideas-rounds-test，跑完连场景一起删干净。
// ⚠ 场景名不能带 _ 前缀 —— loadScenes() 把 _ 开头的当模板跳过，getScene 永远认不到。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// config.mjs 的 ROOT = workbench 根（backend/ 与 frontend/ 的上一级）
const WB = path.join(HERE, '..', '..');
const BACKEND = path.join(HERE, '..');
process.env.WB_ROOT = WB;

const ideas = await import(pathToFileURL(path.join(BACKEND, 'lib', 'ideas.mjs')).href);
const { handleRequest } = await import(pathToFileURL(path.join(BACKEND, 'server.mjs')).href);

// ① 段直调底座、不走场景校验 —— 用 _ 前缀目录即可；② 段走真路由、场景要被 getScene 认到，不能用 _
const SCENE = '_ideas_rounds_lib';
const ROUTE_SCENE = 'ideas-rounds-test';
let failed = 0;
function ok(cond, label, extra) {
  if (cond) { console.log('  ✅ ' + label); return; }
  failed += 1;
  console.log('  ❌ ' + label + (extra ? '　⇒ ' + extra : ''));
}

function fakeReq(method, url, bodyObj) {
  const body = bodyObj == null ? '' : JSON.stringify(bodyObj);
  const req = {
    method, url, headers: { host: '127.0.0.1:3081' },
    on(ev, cb) {
      if (ev === 'data' && body) cb(Buffer.from(body));
      if (ev === 'end') setTimeout(cb, 0);
      return req;
    },
    destroy() {},
  };
  return req;
}
function fakeRes() {
  const res = {
    code: 0, body: '', headers: {},
    writeHead(code, headers) { res.code = code; res.headers = headers || {}; return res; },
    end(buf) { res.body = buf == null ? '' : String(buf); return res; },
  };
  return res;
}
async function call(method, url, body) {
  const res = fakeRes();
  await handleRequest(fakeReq(method, url, body), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch (e) { /* 不是 JSON */ }
  return { code: res.code, json, text: res.body };
}

function cleanup() {
  for (const s of [SCENE, ROUTE_SCENE]) {
    try { fs.rmSync(path.join(BACKEND, 'memory', s), { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}
cleanup();

console.log('\n① 底座：appendRound 记轮 / 轮号 / 拒空 / 拒超长 / 拒没这条');
{
  const added = ideas.add(SCENE, '测试想法：接着聊要记轮次');
  ok(added.ok && added.row.id === 1, '先记一条 #1');
  ok(Array.isArray(added.row.rounds) && added.row.rounds.length === 0, '新想法 rounds 初始化为空数组');

  const r1 = ideas.appendRound(SCENE, 1, { user: '这条想法我想再聊聊', ai: '好，说说你的顾虑' });
  ok(r1.ok && r1.n === 1, '第一轮记上，n=1');
  ok(r1.round && r1.round.user === '这条想法我想再聊聊' && typeof r1.round.at === 'number', '轮内容与时间戳在');

  const r2 = ideas.appendRound(SCENE, 1, { user: '主要是成本问题', ai: '那先算一笔账' });
  ok(r2.ok && r2.n === 2, '第二轮记上，n=2（只追加）');

  const row = ideas.get(SCENE, 1);
  ok(row.rounds.length === 2 && row.rounds[0].user === '这条想法我想再聊聊', 'get 能读回 2 轮，旧轮没被改');

  const empty = ideas.appendRound(SCENE, 1, {});
  ok(!empty.ok, '空轮被拒');
  const noRow = ideas.appendRound(SCENE, 99, { user: '没有这条' });
  ok(!noRow.ok && /没有这条想法/.test(noRow.error), '#99 不存在被拒');
  const tooLong = ideas.appendRound(SCENE, 1, { user: 'x'.repeat(2001) });
  ok(!tooLong.ok && /太长/.test(tooLong.error), '主人的话超 2000 字被拒');
}

console.log('\n② 接口：POST /api/ideas/round（真路由，临时场景）');
{
  // 上次跑挂了可能残留场景 json —— 先补删一道再建（自愈），跑完删掉（独立目录，不跟 ① 段串编号）
  const preDel = await call('POST', '/api/scenes/delete', { id: ROUTE_SCENE });
  if (preDel.json && preDel.json.ok) console.log('  ⚙ 清掉上次残留的场景 ' + ROUTE_SCENE);
  const made = await call('POST', '/api/scenes/create', { id: ROUTE_SCENE, name: '想法轮次自测', category: '测试', duty: '自测用', skills: [] });
  ok(made.json && made.json.ok, '建临时场景 ' + ROUTE_SCENE, made.text.slice(0, 120));

  const noScene = await call('POST', '/api/ideas/round', { scene: '_no_such_scene_', id: 1, user: 'x' });
  ok(noScene.code === 404 && noScene.json && /没有这个场景/.test(noScene.json.error), '假场景 404');

  const add = await call('POST', '/api/ideas/add', { scene: ROUTE_SCENE, text: '路由测试想法' });
  ok(add.json && add.json.ok && add.json.row.id === 1, '路由记想法 #1');

  const bad = await call('POST', '/api/ideas/round', { scene: ROUTE_SCENE, id: 1, user: '', ai: '' });
  ok(bad.code === 400 && bad.json && !bad.json.ok, '空轮 400');

  const p1 = await call('POST', '/api/ideas/round', { scene: ROUTE_SCENE, id: 1, user: '主人这轮说的话', ai: 'AI 这轮的回复要点' });
  ok(p1.code === 200 && p1.json && p1.json.ok && p1.json.n === 1, '第一轮 POST 成，n=1', p1.text.slice(0, 120));
  const p2 = await call('POST', '/api/ideas/round', { scene: ROUTE_SCENE, id: 1, user: '第二轮主人', ai: '第二轮回复' });
  ok(p2.json && p2.json.n === 2, '第二轮 POST 成，n=2');

  const missing = await call('POST', '/api/ideas/round', { scene: ROUTE_SCENE, id: 5, user: 'x' });
  ok(missing.code === 400 && missing.json && /没有这条想法/.test(missing.json.error), '不存在的编号 400');

  // list 全量带 rounds —— 详情弹层靠它渲染
  const list = await call('GET', '/api/ideas/list?scene=' + ROUTE_SCENE + '&page=1&size=10');
  const row = list.json && list.json.rows && list.json.rows[0];
  ok(row && Array.isArray(row.rounds) && row.rounds.length === 2, 'list 带 rounds，2 轮都在');
  ok(row && row.rounds[1].user === '第二轮主人' && row.rounds[1].ai === '第二轮回复', '第二轮内容原样在');
  ok(row && row.rounds.every((r) => typeof r.at === 'number'), '每轮都有时间戳');

  const del = await call('POST', '/api/scenes/delete', { id: ROUTE_SCENE });
  ok(del.json && del.json.ok, '临时场景删掉（进回收站）', del.text.slice(0, 120));
}

cleanup();
console.log(failed ? '\n❌ 失败 ' + failed + ' 项\n' : '\n✅ 全部通过\n');
process.exit(failed ? 1 : 0);
