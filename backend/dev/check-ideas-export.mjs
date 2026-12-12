#!/usr/bin/env node
// dev/check-ideas-export.mjs —— 验想法库 Markdown 导出
//
// 跑法：node dev/check-ideas-export.mjs
//
// 验：
//   ① toMarkdown：空库 / 有行 / 筛选 / 单元格转义（| 与换行）
//   ② list ?format=md 接口
//   ③ POST /api/ideas/export 落盘
// 用假场景 _ideas_export_test，跑完清干净。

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

const SCENE = '_ideas_export_test';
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
  try {
    fs.rmSync(path.join(BACKEND, 'memory', SCENE), { recursive: true, force: true });
  } catch (e) { /* ignore */ }
}

cleanup();

console.log('\n① 底座：toMarkdown 空库 / 有行 / 筛选 / 转义');
let md = ideas.toMarkdown(SCENE, {});
ok(md.includes('| （空） |'), '空库有空行占位');
ok(md.includes('# 想法库 · ' + SCENE), '标题带场景 id');

ideas.add(SCENE, '第一条想法：加导出按钮', '工作台,想法库');
ideas.add(SCENE, '含|竖线\n和换行的想法', '转义');
ideas.add(SCENE, '另一条放弃候选', '杂项');
ideas.update(SCENE, 3, { status: '放弃' });
ideas.setAdvice(SCENE, 1, '值得跟进：先做 format=md');

md = ideas.toMarkdown(SCENE, {});
ok(md.includes('| #1 |'), '含 #1');
ok(md.includes('| #2 |'), '含 #2');
ok(md.includes('| #3 |'), '含 #3');
ok(md.includes('含\\|竖线<br>和换行的想法'), '竖线与换行被转义', md.slice(0, 400));
ok(md.includes('值得跟进'), '建议列有内容');
ok(md.includes('共 3 条'), '头注释条数对');

const mdQ = ideas.toMarkdown(SCENE, { q: '导出' });
ok(mdQ.includes('| #1 |') && !mdQ.includes('| #2 |'), '关键词筛选只剩 #1');
ok(mdQ.includes('关键词「导出」'), '头注释带关键词');

const mdSt = ideas.toMarkdown(SCENE, { status: '放弃' });
ok(mdSt.includes('| #3 |') && !mdSt.includes('| #1 |'), '状态筛选只剩 #3');
ok(mdSt.includes('状态「放弃」'), '头注释带状态');

console.log('\n② 接口：GET /api/ideas/list?format=md');
// list 不校验场景是否存在（读库即可），export 才校验 —— 所以 format=md 可直接测
{
  const r = await call('GET', '/api/ideas/list?scene=' + SCENE + '&format=md');
  ok(r.code === 200 && r.json && r.json.ok, 'format=md 返回 ok', 'code=' + r.code);
  ok(r.json && r.json.format === 'md', 'format 字段 = md');
  ok(r.json && typeof r.json.markdown === 'string' && r.json.markdown.includes('| #1 |'), 'markdown 正文在');
  ok(r.json && r.json.count === 3, 'count=3', '实际 ' + (r.json && r.json.count));
}
{
  const r = await call('GET', '/api/ideas/list?scene=' + SCENE + '&format=md&q=' + encodeURIComponent('导出'));
  ok(r.json && r.json.count === 1 && r.json.markdown.includes('| #1 |'), 'format=md 带 q 筛选');
}
{
  // 普通 list 不受 format 影响
  const r = await call('GET', '/api/ideas/list?scene=' + SCENE + '&page=1&size=10');
  ok(r.json && r.json.ok && Array.isArray(r.json.rows) && r.json.total === 3, '普通 list 仍分页 JSON');
}

console.log('\n③ 接口：POST /api/ideas/export（场景必须登记过 —— 这里只验底座 exportMarkdown）');
{
  const r = ideas.exportMarkdown(SCENE, { q: '导出' });
  ok(r.count === 1, 'exportMarkdown count=1');
  ok(fs.existsSync(r.path), '文件写出来了：' + r.path);
  const disk = fs.readFileSync(r.path, 'utf8');
  ok(disk === r.markdown && disk.includes('| #1 |'), '磁盘内容 = 返回的 markdown');
  ok(r.rel && r.rel.endsWith('想法库导出.md'), 'rel 路径以 想法库导出.md 结尾');
}

cleanup();
console.log(failed ? '\n❌ 失败 ' + failed + ' 项\n' : '\n✅ 全部通过\n');
process.exit(failed ? 1 : 0);
