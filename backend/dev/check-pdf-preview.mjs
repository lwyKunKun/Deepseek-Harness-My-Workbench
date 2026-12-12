#!/usr/bin/env node
// dev/check-pdf-preview.mjs —— 验 PDF 预览链路（物业费场景需要）
//
// 跑法：node backend/dev/check-pdf-preview.mjs
// 判据：
//   ① /api/fs/read 对 .pdf 返回 { pdf:true }，不塞乱码文本
//   ② /api/fs/raw 以 application/pdf + inline 吐出真 PDF 字节
//   ③ 中文文件名 PDF 同样可读
//   ④ 图片预览（dataUrl）不被这次改动弄坏
//   ⑤ 允许范围外的路径被拒

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Writable } from 'node:stream';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WB = path.join(HERE, '..', '..');
const BACKEND = path.join(HERE, '..');
process.env.WB_ROOT = WB;

const { handleRequest } = await import(pathToFileURL(path.join(BACKEND, 'server.mjs')).href);

const PDF = '/Users/leiwanyue/Desktop/物业费/2026/8-12.pdf';
const PDF_CN = '/Users/leiwanyue/Desktop/物业费/2026/7.21-12.07水费.pdf';
const PNG = '/Users/leiwanyue/Desktop/物业费/2026/1-4.png';

let failed = 0;
function ok(cond, label, extra) {
  if (cond) { console.log('  ✅ ' + label); return; }
  failed += 1;
  console.log('  ❌ ' + label + (extra ? '　⇒ ' + extra : ''));
}

function fakeReq(method, url) {
  const req = {
    method, url, headers: { host: '127.0.0.1:3081' },
    on(ev, cb) { if (ev === 'end') setTimeout(cb, 0); return req; },
    destroy() {},
  };
  return req;
}

function makeRes() {
  const chunks = [];
  let code = 0;
  let headers = {};
  let ended = false;
  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  res.writeHead = (c, h) => { code = c; headers = h || {}; return res; };
  const _end = res.end.bind(res);
  res.end = (buf, enc, cb) => {
    if (buf != null && typeof buf !== 'function') {
      chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
    }
    ended = true;
    return _end(typeof buf === 'function' ? buf : cb);
  };
  res.__get = () => ({
    code,
    headers,
    body: Buffer.concat(chunks),
    ended,
  });
  return res;
}

async function call(method, url) {
  const res = makeRes();
  await handleRequest(fakeReq(method, url), res);
  // pipe 可能异步
  for (let i = 0; i < 30 && !res.__get().ended && res.__get().body.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  // 再等一小会儿让 stream 收尾
  await new Promise((r) => setTimeout(r, 30));
  const g = res.__get();
  let json = null;
  try { json = JSON.parse(g.body.toString('utf8')); } catch (e) { /* binary */ }
  return { ...g, json };
}

if (!fs.existsSync(PDF)) {
  console.error('找不到测试 PDF：' + PDF);
  process.exit(2);
}

console.log('\n① /api/fs/read · PDF 标记');
{
  const r = await call('GET', '/api/fs/read?path=' + encodeURIComponent(PDF));
  ok(r.json && r.json.ok === true, 'read ok');
  ok(r.json && r.json.pdf === true, 'pdf=true');
  ok(r.json && r.json.binary === true, 'binary=true');
  ok(r.json && !r.json.text, '不塞 text 乱码');
  ok(r.json && r.json.size === fs.statSync(PDF).size, 'size 对得上');
}

console.log('\n② /api/fs/raw · 真 PDF 字节');
{
  const r = await call('GET', '/api/fs/raw?path=' + encodeURIComponent(PDF));
  ok(r.code === 200, 'HTTP 200', 'code=' + r.code);
  ok(String(r.headers['content-type'] || '').includes('application/pdf'), 'content-type pdf');
  ok(String(r.headers['content-disposition'] || '').includes('inline'), 'disposition inline');
  ok(r.body.slice(0, 5).toString() === '%PDF-', '魔数 %PDF-');
  ok(r.body.length === fs.statSync(PDF).size, '字节数完整', r.body.length + ' vs ' + fs.statSync(PDF).size);
}

console.log('\n③ 中文文件名 PDF');
{
  if (!fs.existsSync(PDF_CN)) {
    console.log('  ⚠ 跳过（文件不在）：' + PDF_CN);
  } else {
    const r = await call('GET', '/api/fs/raw?path=' + encodeURIComponent(PDF_CN));
    ok(r.code === 200 && r.body.slice(0, 5).toString() === '%PDF-', '中文名 raw ok');
    ok(String(r.headers['content-disposition'] || '').includes('UTF-8'), 'filename* UTF-8');
  }
}

console.log('\n④ 图片预览没坏');
{
  const r = await call('GET', '/api/fs/read?path=' + encodeURIComponent(PNG));
  ok(r.json && r.json.image === true && String(r.json.dataUrl || '').startsWith('data:image/'), 'png dataUrl');
}

console.log('\n⑤ 越界拒绝');
{
  const r = await call('GET', '/api/fs/raw?path=' + encodeURIComponent('/etc/passwd'));
  ok(r.json && r.json.ok === false, '拒 /etc/passwd');
}

console.log(failed ? '\n❌ 失败 ' + failed + ' 项\n' : '\n✅ 全部通过\n');
process.exit(failed ? 1 : 0);
