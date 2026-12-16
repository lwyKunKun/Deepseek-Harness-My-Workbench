#!/usr/bin/env node
// 工作台服务端 —— 一台机器，三个角色
//
//   ① 界面服务器：给浏览器发前端（场景标签栏 + 网格面板）
//   ② 引擎代理：把 /engine/* 原样转给 DSH 引擎（带 Cookie），让 AI 面板能内嵌引擎界面
//   ③ 工作台 API：场景、记忆、会话（建/改名/归档/列）
//
// 为什么要有代理这一层（关键设计）：
//   引擎的 cookie 里绑定了「audience」= 请求的 Host:Port。
//   所以代理时 Host 必须改成引擎自己的 127.0.0.1:3080，
//   否则换出来的 cookie 对不上，引擎永远 401。
//
//   代理之后，AI 面板的 iframe 和工作台页面**同源**（同协议同主机同端口），
//   于是注入进去的 pin.js 能直接读写 iframe 里的 localStorage ——
//   这就是「写键直达 + 点行兜底」能落地的前提。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PATHS, SERVER, ENGINE, PANEL_PORT, ensureDirs, readJson, writeJson, MEMORY_SOFT_LIMIT } from './lib/config.mjs';
import { allCategories, saveCategories } from './lib/categories.mjs';
import { proxyHttp, proxyUpgrade, probe, exchangeToken, rpc } from './lib/engine.mjs';
import * as dispatch from './lib/dispatch.mjs';
import * as loadGate from './lib/loadgate.mjs';
import * as gpu from './lib/gpu.mjs';
import * as triage from './lib/triage.mjs';
import * as dashboard from './lib/dashboard.mjs';
import * as panelPorts from './lib/panelports.mjs';
import { findWorkspace, getCookie, rpc as dshRpc, flattenSessions } from './lib/dsh-cli.mjs';

/* ── actlog：操作留痕的底座 ────────────────────────────────────────
 *
 * ⚠ 这里为什么不用一句 import 就完事：
 *   插件模式里 server.mjs 是带 ?wb=… **每次请求重新** import 的，
 *   但 ESM 按 URL 缓存模块 ⇒ 相对 import 的 ./lib/*.mjs 仍是**第一次那份** ——
 *   改了 lib/actlog.mjs 也不生效（界面报「actlog.xxx is not a function」）。
 *   借 server.mjs 自己的那个时间戳 import 它 ⇒ 每次请求都拿到最新代码。
 */
const STAMP = import.meta.url.includes('?') ? '?' + import.meta.url.split('?')[1] : '';
const actlog = await import('./lib/actlog.mjs' + STAMP);
// 记忆读写同理（改了 lib/memory.mjs 也要立刻生效）
const mem = await import('./lib/memory.mjs' + STAMP);
// 仓库读写同理（改了 lib/vault.mjs 也要立刻生效）
const vault = await import('./lib/vault.mjs' + STAMP);
// 派生器（项目信息的自动区）同理：改了 lib/derive.mjs 也要立刻生效
const derive = await import('./lib/derive.mjs' + STAMP);
// 场景表同理：normalizeScene 认场景 json 的新字段（hideProjectPanel / extraPanels）
//   不然改了 scenes.mjs 要去插件管理器重启引擎才生效
const scenesMod = await import('./lib/scenes.mjs' + STAMP);
const { loadScenes, getScene, resolveScene } = scenesMod;
// 想法库（零散想法那张分页表）同理
const ideas = await import('./lib/ideas.mjs' + STAMP);
// 评分卡（找对象标准场景）同理
const scores = await import('./lib/scores.mjs' + STAMP);
// 体检 / 修改权 / 写痕：路径归一与场景级体检也要跟戳，不然改完仍报旧的 web/、调研 锁
const authority = await import('./lib/authority.mjs' + STAMP);
const writelog = await import('./lib/writelog.mjs' + STAMP);
const writeapi = await import('./lib/writeapi.mjs' + STAMP);
const doctor = await import('./lib/doctor.mjs' + STAMP);

const HERE = path.dirname(fileURLToPath(import.meta.url));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.woff2': 'font/woff2',
};

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  res.writeHead(code, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(buf);
}

function sendJson(res, code, obj) {
  send(res, code, JSON.stringify(obj, null, 2), { 'content-type': 'application/json; charset=utf-8' });
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 读原始字节（上传文件用 —— 不能转字符串，二进制会坏）。 */
function readBodyBuf(req, limit = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('文件太大（上限 256MB）')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveStatic(res, file, { inject = false } = {}) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    send(res, 404, '找不到：' + path.basename(file));
    return;
  }
  const ext = path.extname(file).toLowerCase();
  let body = fs.readFileSync(file);
  if (inject) {
    const html = body.toString('utf8');
    const tag = '<script src="/__wb/pin.js" data-wb-pin="1"></script>';
    body = Buffer.from(html.includes('</head>') ? html.replace('</head>', tag + '</head>') : tag + html, 'utf8');
  }
  send(res, 200, body, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
}

/** 从请求里取浏览器手上的引擎 cookie（浏览器对 127.0.0.1 的 cookie 端口无关，能直接用）。 */
function cookieOf(req) {
  const c = req.headers.cookie || '';
  if (c) { rememberCookie(c); return c; }
  // 浏览器没带（比如命令行调本工作台的 API）⇒ 用服务端自己存的那份
  try {
    const j = readJson(cookieFile, null);
    return (j && j.cookie) || '';
  } catch (e) {
    return '';
  }
}

/**
 * 记住浏览器带来的引擎 cookie。
 * 用途：浏览器在 127.0.0.1:3080 登录过 GUI 之后，cookie 对同主机的所有端口都有效，
 * 工作台代理直接转发它即可；而命令行脚本没有浏览器 ⇒ 把这份 cookie 落盘给它们用。
 */
let cookieFile = path.join(PATHS.data, 'engine-cookie.json');
function rememberCookie(cookie) {
  try {
    const prev = readJson(cookieFile, null);
    if (prev && prev.cookie === cookie) return;
    writeJson(cookieFile, { cookie, at: Date.now() });
  } catch (e) { /* ignore */ }
}
function storedCookie() {
  try {
    const j = readJson(cookieFile, null);
    return (j && j.cookie) || '';
  } catch (e) {
    return '';
  }
}
/**
 * 代理请求前保证带着引擎 cookie：
 *   浏览器有 ⇒ 用浏览器的（它可能是更新的那份）
 *   浏览器没有 ⇒ 用服务端存的那份（命令行、开新浏览器都能用）
 */
function ensureEngineCookie(req) {
  if (req.headers.cookie) { rememberCookie(req.headers.cookie); return; }
  const c = storedCookie();
  if (c) req.headers.cookie = c;
}

/** 把工作台自己的 RPC 转给引擎。 */
async function engineRpc(res, method, args, cookie) {
  const out = await rpc(method, args, cookie);
  if (out.status === 401) {
    sendJson(res, 401, {
      ok: false,
      error: '引擎未认证：请在「引擎连接」里粘贴 dsh web 启动时打印的 token',
    });
    return;
  }
  const value = out.json && out.json.result && out.json.result.ok === true
    ? out.json.result.value
    : (out.json && out.json.result && out.json.result.error) || null;
  sendJson(res, out.status === 200 ? 200 : (out.status >= 400 ? out.status : 502), {
    ok: out.status === 200,
    value,
    raw: out.json,
  });
}

/** 归一化 session/list 的返回，挑出我们要的字段。 */
function normalizeSessions(payload) {
  const items = (payload && payload.items) || [];
  return items.map((it) => {
    const v = (it.projections && it.projections.values) || {};
    return {
      sessionId: it.sessionId,
      title: v.title || '',
      cwd: v.cwd || it.cwd || '',
      updatedAt: it.updatedAt || null,
      blank: !!it.blank,
      running: !!it.running,
      workingDirectory: v.workingDirectory || '',
      contextPressure: v.contextPressure || null,
    };
  });
}

/* ── 服务端自己掌握的引擎 token（可选） ─────────────────────────── */
async function serverToken() {
  if (process.env.DSH_TOKEN) return process.env.DSH_TOKEN.trim();
  const f = path.join(PATHS.data, 'token.txt');
  try {
    const t = fs.readFileSync(f, 'utf8').trim();
    if (t) return t;
  } catch (e) { /* 没有就算了 */ }
  return '';
}

/* ── 文件访问：工作台目录 + 当前工作区 + 各角色绑定的项目目录 ──────
 * ⚠ 项目目录是**角色自己的地盘**（在真实磁盘上）。这里只是允许**浏览**；
 *   能不能写，由权限判定（lib/authority.mjs）按「谁的地盘」说了算。
 */
function fsRoots() {
  const roots = [path.resolve(PATHS.root), path.resolve(process.cwd())];
  for (const r of authority.projectRoots()) {
    if (!roots.includes(r)) roots.push(r);
  }
  return roots;
}

function fsAllowed(p) {
  try {
    const real = fs.realpathSync(p);
    return fsRoots().some((root) => {
      // ⚠ 根也要 realpath：macOS 上 /tmp 是 /private/tmp 的软链，
      //   只对候选路径 realpath 的话两边对不上 ⇒ 明明在允许范围内却说不在。
      let realRoot = root;
      try { realRoot = fs.realpathSync(root); } catch (e) { /* 根不在了就按原样比 */ }
      return real === realRoot || real.startsWith(realRoot + path.sep);
    });
  } catch (e) {
    return false;
  }
}

function fsResolve(p) {
  const abs = path.resolve(fsRoots()[0], p);
  if (!fsAllowed(abs)) return null;
  return abs;
}

function handleFsList(res, dir) {
  const abs = fsResolve(dir || '.');
  if (!abs) { sendJson(res, 403, { ok: false, error: '这个目录不在允许范围内' }); return; }
  let names;
  try { names = fs.readdirSync(abs); } catch (e) {
    sendJson(res, 400, { ok: false, error: '读不了目录：' + e.message }); return;
  }
  const rows = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const full = path.join(abs, name);
    let st;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (st.isDirectory() && !fsAllowed(full)) continue;
    rows.push({ name, path: full, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs });
  }
  rows.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh'));
  sendJson(res, 200, { ok: true, dir: abs, rows });
}

/* 图片扩展名 ⇒ 预览成真图（base64 给前端）；
 * PDF ⇒ 标记 pdf，前端用 /api/fs/raw 嵌浏览器自带阅读器（物业费发票就是这种）；
 * 常见二进制 ⇒ 明确不读文本；
 * 没认识的扩展名再探头 8KB 看 NUL 字节，防得住不带扩展名的二进制。
 * （以前一律 utf8 硬解，点开照片下面就是一屏乱码。） */
const FS_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif']);
const FS_BINARY_EXTS = new Set([
  'zip', 'gz', 'tar', 'rar', '7z', 'dmg', 'iso',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'mp3', 'mp4', 'mov', 'wav', 'flac', 'avi', 'mkv',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'wasm', 'bin', 'exe', 'dll', 'so', 'dylib', 'class', 'o', 'a',
  'db', 'sqlite', 'sqlite3', 'pyc', 'jar',
]);
const FS_READ_MAX = 2 * 1024 * 1024;       // 图片 / 文本预览上限
const FS_PDF_MAX = 12 * 1024 * 1024;       // PDF 预览上限（发票偶有多页）
const FS_RAW_MAX = 20 * 1024 * 1024;       // raw 直出上限

function handleFsRead(res, p) {
  const abs = fsResolve(p || '');
  if (!abs) { sendJson(res, 403, { ok: false, error: '这个文件不在允许范围内' }); return; }
  let st;
  try { st = fs.statSync(abs); } catch (e) {
    sendJson(res, 404, { ok: false, error: '文件不存在' }); return;
  }

  const ext = path.extname(abs).slice(1).toLowerCase();

  // PDF ⇒ 不塞 base64（iframe 用 raw 更稳，浏览器自带翻页/缩放）
  if (ext === 'pdf') {
    if (st.size > FS_PDF_MAX) {
      sendJson(res, 413, { ok: false, error: 'PDF 太大（>' + Math.round(FS_PDF_MAX / 1024 / 1024) + 'MB），请用本地软件打开' });
      return;
    }
    sendJson(res, 200, {
      ok: true, path: abs, size: st.size,
      binary: true, pdf: true,
      // 前端拼 wbBase() + '/api/fs/raw?path=' + encodeURIComponent(path)
    });
    return;
  }

  if (st.size > FS_READ_MAX) { sendJson(res, 413, { ok: false, error: '文件太大（>2MB）' }); return; }

  // 图片 ⇒ base64 给前端画真图
  if (FS_IMAGE_EXTS.has(ext)) {
    const b64 = fs.readFileSync(abs).toString('base64');
    const mime = MIME['.' + ext] || ('image/' + ext);
    sendJson(res, 200, { ok: true, path: abs, size: st.size, binary: true, image: true, dataUrl: 'data:' + mime + ';base64,' + b64 });
    return;
  }
  // 其他已知二进制 ⇒ 干脆不读，免得 utf8 硬解出一屏乱码
  if (FS_BINARY_EXTS.has(ext)) {
    sendJson(res, 200, { ok: true, path: abs, size: st.size, binary: true });
    return;
  }
  // 没认识的扩展名 ⇒ 探头 8KB，有 NUL 字节就当二进制
  const probeLen = Math.min(8192, st.size);
  const probe = Buffer.alloc(probeLen);
  const fd = fs.openSync(abs, 'r');
  try { fs.readSync(fd, probe, 0, probeLen, 0); } finally { fs.closeSync(fd); }
  if (probe.includes(0)) {
    sendJson(res, 200, { ok: true, path: abs, size: st.size, binary: true });
    return;
  }
  sendJson(res, 200, { ok: true, path: abs, size: st.size, text: fs.readFileSync(abs, 'utf8') });
}

/**
 * 原样吐文件字节（PDF / 图片 iframe·新窗口预览用）。
 * Content-Disposition: inline —— 浏览器尽量内嵌，不要直接下载。
 * 权限口径与 handleFsRead 完全一致（fsResolve + fsAllowed）。
 */
function handleFsRaw(res, p) {
  const abs = fsResolve(p || '');
  if (!abs) { sendJson(res, 403, { ok: false, error: '这个文件不在允许范围内' }); return; }
  let st;
  try { st = fs.statSync(abs); } catch (e) {
    sendJson(res, 404, { ok: false, error: '文件不存在' }); return;
  }
  if (!st.isFile()) { sendJson(res, 400, { ok: false, error: '不是文件' }); return; }
  if (st.size > FS_RAW_MAX) {
    sendJson(res, 413, { ok: false, error: '文件太大（>' + Math.round(FS_RAW_MAX / 1024 / 1024) + 'MB）' });
    return;
  }
  const ext = path.extname(abs).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  // filename* 兼容中文名（物业费发票全是中文路径）
  const name = path.basename(abs);
  const disp = "inline; filename*=UTF-8''" + encodeURIComponent(name);
  res.writeHead(200, {
    'content-type': mime,
    'content-length': st.size,
    'content-disposition': disp,
    'cache-control': 'private, max-age=120',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(abs).pipe(res);
}

/* ── 树：一次列出一棵子树（VS Code 那种文件夹树） ─────────────────
 *  · 深度上限 + 节点上限 —— 免得一个 node_modules 把面板撑爆
 *  · 软链不进树（防环，也防顺着软链跑到别人的地盘）
 *  · . 开头的跳过（和 handleFsList 一个口径）
 */
const FS_TREE_MAX_DEPTH = 6;
const FS_TREE_MAX_NODES = 3000;

function fsTreeChildren(abs, depth, budget) {
  let names;
  try { names = fs.readdirSync(abs); } catch (e) { return []; }
  const out = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    if (budget.n <= 0) { budget.cut = true; break; }
    const full = path.join(abs, name);
    let st;
    try { st = fs.lstatSync(full); } catch (e) { continue; }
    if (st.isSymbolicLink()) continue;              // 软链不进树
    const isDir = st.isDirectory();
    if (isDir && !fsAllowed(full)) continue;        // 不在允许范围内的目录不进树
    const node = { name, path: full, isDir, size: st.size, mtime: st.mtimeMs };
    budget.n--;
    if (isDir) {
      if (depth > 0) {
        node.children = fsTreeChildren(full, depth - 1, budget);
      } else {
        node.children = [];                         // 到深度上限：点开时前端再拉一层
        node.lazy = true;
      }
    }
    out.push(node);
  }
  out.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh'));
  return out;
}

function handleFsTree(res, dir, depth) {
  const abs = fsResolve(dir || '.');
  if (!abs) { sendJson(res, 403, { ok: false, error: '这个目录不在允许范围内' }); return; }
  let st;
  try { st = fs.statSync(abs); } catch (e) {
    sendJson(res, 404, { ok: false, error: '目录不存在' }); return;
  }
  if (!st.isDirectory()) { sendJson(res, 400, { ok: false, error: '那不是一个目录' }); return; }
  const d = Math.max(1, Math.min(Number(depth) || 1, FS_TREE_MAX_DEPTH));
  const budget = { n: FS_TREE_MAX_NODES, cut: false };
  const rows = fsTreeChildren(abs, d, budget);
  sendJson(res, 200, { ok: true, dir: abs, depth: d, truncated: budget.cut, rows });
}

/* ── 搜索：在某个目录里按文件名找（深目录一层层点太费劲 ⇒ 加这个） ──
 * · 递归往下找，深度和条数都有上限（免得一个 node_modules 拖死）
 * · .git / node_modules 这类目录**不进去**（那儿全是噪声）
 * · 软链不进（跟树一个口径，防环）
 * · 只读 —— 走的是同一套 fsResolve / fsAllowed 白名单
 */
const FS_SEARCH_MAX_DEPTH = 8;
const FS_SEARCH_MAX_ROWS = 120;
const FS_SEARCH_SKIP = new Set([
  '.git', 'node_modules', '.next', '.nuxt', 'dist', 'build',
  '.cache', 'coverage', '.venv', '__pycache__',
]);

function handleFsSearch(res, dir, q, max) {
  const abs = fsResolve(dir || '.');
  if (!abs) { sendJson(res, 403, { ok: false, error: '这个目录不在允许范围内' }); return; }
  const kw = String(q || '').trim().toLowerCase();
  if (!kw) { sendJson(res, 200, { ok: true, dir: abs, q: '', rows: [] }); return; }
  const limit = Math.max(1, Math.min(Number(max) || FS_SEARCH_MAX_ROWS, FS_SEARCH_MAX_ROWS));
  const rows = [];
  let cut = false;

  const walk = (cur, depth) => {
    if (rows.length >= limit) { cut = true; return; }
    let names;
    try { names = fs.readdirSync(cur); } catch (e) { return; }
    for (const name of names) {
      if (rows.length >= limit) { cut = true; return; }
      if (name.startsWith('.')) continue;
      const full = path.join(cur, name);
      let st;
      try { st = fs.lstatSync(full); } catch (e) { continue; }
      if (st.isSymbolicLink()) continue;              // 软链不进
      const isDir = st.isDirectory();
      if (isDir && !fsAllowed(full)) continue;        // 不在允许范围内的目录不进
      if (name.toLowerCase().includes(kw)) {
        rows.push({
          path: full, name, isDir, size: st.size, mtime: st.mtimeMs,
          rel: path.relative(abs, full),
        });
      }
      if (!isDir) continue;
      if (FS_SEARCH_SKIP.has(name)) continue;         // 噪声目录：不进去
      if (depth >= FS_SEARCH_MAX_DEPTH) continue;
      walk(full, depth + 1);
    }
  };
  walk(abs, 1);

  // 目录在前、同层按名字排 —— 找目录和找文件的顺序不一样
  rows.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh'));
  sendJson(res, 200, { ok: true, dir: abs, q: kw, truncated: cut, rows });
}

/**
 * 这个角色能往哪两个根里写东西：
 *   ① 它绑的**项目目录**（真实磁盘上的地盘）
 *   ② 它的**项目记忆目录**（工作台内，没绑项目目录时的默认落点）
 */
function sceneWriteRoots(sc) {
  const out = [];
  const pr = String(sc.projectRoot || '').trim();
  if (pr) out.push(path.resolve(pr));
  out.push(path.resolve(PATHS.memory, sc.id, '项目记忆'));
  return out;
}

/**
 * 新建文件夹 / 新建文件。
 * 权限和「上传文件」同一套分档判定（自己的地盘才能建，别人的地盘 = 越界）。
 */

/**
 * 写回已有文本文件（Markdown 编辑器「保存」用）。
 * 权限：必须在 fsAllowed 内；若带了 scene，还得在该场景的可写根（项目目录 / 项目记忆）里。
 */
function handleFsWrite(res, body) {
  const rawPath = String(body.path || '').trim();
  const text = body.text == null ? '' : String(body.text);
  const scene = String(body.scene || '').trim();
  if (!rawPath) { sendJson(res, 400, { ok: false, error: '要写哪个文件？' }); return; }

  const abs = fsResolve(rawPath);
  if (!abs) { sendJson(res, 403, { ok: false, error: '这个文件不在允许范围内' }); return; }

  let st;
  try { st = fs.statSync(abs); } catch (e) {
    sendJson(res, 404, { ok: false, error: '文件不存在' }); return;
  }
  if (!st.isFile()) { sendJson(res, 400, { ok: false, error: '不是文件' }); return; }

  // 只许写文本类（防误写二进制）
  const ext = path.extname(abs).slice(1).toLowerCase();
  const TEXT_OK = new Set(['md', 'markdown', 'txt', 'json', 'yml', 'yaml', 'csv', 'tsv', 'html', 'css', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'sh', 'toml', 'ini', 'log', '']);
  if (ext && !TEXT_OK.has(ext)) {
    sendJson(res, 400, { ok: false, error: '这类文件不让在线改（.' + ext + '）' }); return;
  }
  if (st.size > FS_READ_MAX && text.length > FS_READ_MAX) {
    sendJson(res, 413, { ok: false, error: '内容太大' }); return;
  }

  let sc = null;
  if (scene) {
    sc = getScene(scene);
    if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
    const roots = sceneWriteRoots(sc);
    const inRoot = roots.some((r) => abs === r || abs.startsWith(r + path.sep));
    if (!inRoot) {
      sendJson(res, 403, { ok: false, error: '只能写这个角色自己的目录里的文件' }); return;
    }
    const rel = (abs === PATHS.root || abs.startsWith(PATHS.root + path.sep))
      ? path.relative(PATHS.root, abs).split(path.sep).join('/')
      : abs;
    const v = authority.check(rel, scene);
    if (!v.allowed) {
      sendJson(res, 403, { ok: false, error: v.why, verdict: v }); return;
    }
  }

  try {
    fs.writeFileSync(abs, text, 'utf8');
  } catch (e) {
    sendJson(res, 500, { ok: false, error: '写不进去：' + (e && e.message || e) }); return;
  }

  const relLog = (abs === PATHS.root || abs.startsWith(PATHS.root + path.sep))
    ? path.relative(PATHS.root, abs).split(path.sep).join('/')
    : abs;
  try {
    writelog.appendApiWrite({
      path: relLog, scene: scene || '', sceneName: (sc && sc.name) || '',
      at: Date.now(), time: Date.now(),
      op: 'write', content: text.length > 4000 ? text.slice(0, 4000) + '…' : text,
    });
    if (scene) {
      actlog.append({
        scene, actor: 'user', action: '保存文件', target: relLog,
        detail: { 字节: Buffer.byteLength(text, 'utf8') },
      });
    }
  } catch (e) { /* 留痕失败不挡保存 */ }

  sendJson(res, 200, { ok: true, path: abs, size: Buffer.byteLength(text, 'utf8') });
}

function handleFsCreate(res, body) {
  const scene = String(body.scene || '').trim();
  const kind = body.kind === 'file' ? 'file' : 'dir';
  const name = String(body.name || '').trim();
  const parent = String(body.dir || '').trim();
  if (!scene) { sendJson(res, 400, { ok: false, error: '要建在哪个场景下？' }); return; }
  const sc = getScene(scene);
  if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
  if (!name) { sendJson(res, 400, { ok: false, error: '名字不能空' }); return; }
  if (name === '.' || name === '..' || /[/\\]/.test(name) || name.startsWith('.')) {
    sendJson(res, 400, { ok: false, error: '名字不对（不能带 / 或反斜杠，也不能以 . 开头）' }); return;
  }
  if (!parent) { sendJson(res, 400, { ok: false, error: '要建在哪个目录里？' }); return; }

  const abs = path.resolve(parent);
  const roots = sceneWriteRoots(sc);
  const inRoot = roots.some((r) => abs === r || abs.startsWith(r + path.sep));
  if (!inRoot) {
    sendJson(res, 403, { ok: false, error: '只能建在这个角色自己的目录里（项目目录 / 项目记忆）' });
    return;
  }
  if (!fsAllowed(abs)) { sendJson(res, 403, { ok: false, error: '这个目录不在允许范围内' }); return; }
  let st;
  try { st = fs.statSync(abs); } catch (e) {
    sendJson(res, 404, { ok: false, error: '目录不存在：' + abs }); return;
  }
  if (!st.isDirectory()) { sendJson(res, 400, { ok: false, error: '那不是一个目录' }); return; }

  const target = path.join(abs, name);
  if (fs.existsSync(target)) {
    sendJson(res, 409, { ok: false, error: '已经有同名的东西了：' + name }); return;
  }

  // 分档判定：工作台内的用相对路径，工作台外的用绝对路径（跟上传同一口径）
  const rel = (abs === PATHS.root || abs.startsWith(PATHS.root + path.sep))
    ? path.relative(PATHS.root, abs).split(path.sep).join('/')
    : abs;
  const v = authority.check(rel + '/' + name, scene);
  if (!v.allowed) {
    sendJson(res, 403, { ok: false, error: v.why, verdict: v });
    return;
  }

  try {
    if (kind === 'dir') fs.mkdirSync(target);
    else fs.writeFileSync(target, '', 'utf8');
  } catch (e) {
    sendJson(res, 500, { ok: false, error: '建不出来：' + (e && e.message || e) });
    return;
  }

  // 留痕：人在这儿动了一下手 ⇒ 记一笔（和上传同一口径）
  const relTarget = rel + '/' + name;
  writelog.appendApiWrite({
    path: relTarget, scene, sceneName: sc.name,
    at: Date.now(), time: Date.now(),
    op: kind === 'dir' ? 'mkdir' : 'newfile',
    content: kind === 'file' ? '' : null,
  });
  actlog.append({
    scene, actor: 'user',
    action: kind === 'dir' ? '新建文件夹' : '新建文件',
    target: relTarget,
    detail: { 位置: rel },
  });

  sendJson(res, 200, { ok: true, kind, name, path: target, dir: abs, verdict: v });
}

/**
 * 删除一个文件 / 文件夹（文件树行尾 🗑 或右键「删除」）。
 *
 * 不是真删 —— 跟「删除场景」同一口径：**移到回收站** data/trash/fs-<时间戳>-<名字>/，
 * 手动拷回去就能还原。票据这类东西，手一抖真删了就找不回来。
 */
function handleFsDelete(res, body) {
  const scene = String(body.scene || '').trim();
  const rawPath = String(body.path || '').trim();
  if (!scene) { sendJson(res, 400, { ok: false, error: '要删哪个场景下的东西？' }); return; }
  const sc = getScene(scene);
  if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
  if (!rawPath) { sendJson(res, 400, { ok: false, error: '要删什么？' }); return; }

  // 只许删「角色自己的地盘」里的东西；目录本身（项目目录 / 项目记忆）不能删
  const abs = path.resolve(rawPath);
  const homeRoot = sceneWriteRoots(sc).find((r) => abs === r || abs.startsWith(r + path.sep));
  if (!homeRoot) {
    sendJson(res, 403, { ok: false, error: '只能删这个角色自己目录里的东西（项目目录 / 项目记忆）' });
    return;
  }
  if (abs === homeRoot) { sendJson(res, 400, { ok: false, error: '这个目录本身不能删（只能删它里面的东西）' }); return; }
  if (!fsAllowed(abs)) { sendJson(res, 403, { ok: false, error: '这个路径不在允许范围内' }); return; }
  let st;
  try { st = fs.lstatSync(abs); } catch (e) {
    sendJson(res, 404, { ok: false, error: '没有这个东西：' + abs }); return;
  }

  // 分档判定（跟新建同一口径：工作台内用相对路径，外面用绝对路径）
  const rel = (abs === PATHS.root || abs.startsWith(PATHS.root + path.sep))
    ? path.relative(PATHS.root, abs).split(path.sep).join('/')
    : abs;
  const v = authority.check(rel, scene);
  if (!v.allowed) { sendJson(res, 403, { ok: false, error: v.why, verdict: v }); return; }

  // 移到回收站：data/trash/fs-<时间戳>-<名字>/，撞名就再补个序号
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const trashDir = path.join(PATHS.data, 'trash');
  fs.mkdirSync(trashDir, { recursive: true });
  let trash = path.join(trashDir, 'fs-' + stamp + '-' + path.basename(abs));
  for (let i = 1; fs.existsSync(trash); i++) {
    trash = path.join(trashDir, 'fs-' + stamp + '-' + path.basename(abs) + '-' + i);
  }
  try {
    fs.renameSync(abs, trash);
  } catch (e) {
    // 跨盘 rename 会失败（EXDEV）⇒ 拷过去再删原件
    if (e && e.code === 'EXDEV') {
      try {
        fs.cpSync(abs, trash, { recursive: true });
        fs.rmSync(abs, { recursive: true, force: true });
      } catch (e2) {
        sendJson(res, 500, { ok: false, error: '移不动：' + (e2 && e2.message || e2) });
        return;
      }
    } else {
      sendJson(res, 500, { ok: false, error: '移不进回收站：' + (e && e.message || e) });
      return;
    }
  }

  const relTrash = path.relative(PATHS.root, trash).split(path.sep).join('/');
  writelog.appendApiWrite({
    path: rel, scene, sceneName: sc.name,
    at: Date.now(), time: Date.now(),
    op: 'delete',
    content: null,
  });
  actlog.append({
    scene, actor: 'user',
    action: st.isDirectory() ? '删除文件夹' : '删除文件',
    target: rel,
    detail: { 回收站: relTrash },
  });

  sendJson(res, 200, { ok: true, name: path.basename(abs), path: rel, trash: relTrash });
}

/* ── 面板代理端口池：每个 AI 面板一个独立 origin = 独立 localStorage ── */
function panelHandler(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__wb/pin.js') {
    serveStatic(res, path.join(PATHS.web, 'pin.js'));
    return;
  }
  // ⚠ 面板端口要代理**引擎的全部路径**，不能只代理 /engine/*：
  //   引擎界面里的 API 调用是绝对路径（/api/session/…），懒加载的 chunk 也是。
  //   只代理 /engine/* 的话，GUI 会加载出壳却发不出任何请求。
  if (url.pathname === '/engine' || url.pathname.startsWith('/engine/')) {
    const rest = url.pathname.slice('/engine'.length) || '/';
    const pinCfg = url.searchParams.get('__wbpin') || '';
    req.url = rest + (url.search || '');
    ensureEngineCookie(req);
    proxyHttp(req, res, { injectPin: true, pinCfg });
    return;
  }
  req.url = url.pathname + url.search;
  ensureEngineCookie(req);
  proxyHttp(req, res, { injectPin: false });
}

/** 读场景自己的便签。 */
function readScratch(scene, dir, file) {
  const abs = path.join(PATHS.memory, scene, dir, file);
  if (!abs.startsWith(path.join(PATHS.memory, scene))) return '';
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
}

/** 读共享层的一份文档（宪法/索引）。 */
function readShared(name) {
  const f = mem.sharedPath(name);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
}

/** 把索引落盘（自动生成，不靠人手维护）。 */
function writeIndexFile(rows) {
  const lines = [
    '# 索引',
    '',
    '> 自动生成。文件多了以后 AI 只看这张表，不用全量扫目录。',
    '> 场景索引 = 有哪些场景；资产索引 = 每个文件在哪、多大。',
    '',
    '## 场景索引',
    '',
    '| 场景 | 在哪 | 职责 | 大小 |',
    '|---|---|---|---|',
  ];
  for (const r of rows.filter((x) => x.kind === '场景')) {
    lines.push('| ' + r.name + ' | ' + r.where + ' | ' + (r.note || '').replace(/\|/g, '／') + ' | ' + r.size + ' |');
  }
  lines.push('');
  lines.push('## 资产索引');
  lines.push('');
  lines.push('| 归属 | 文件 | 在哪 | 大小 |');
  lines.push('|---|---|---|---|');
  for (const r of rows.filter((x) => x.kind !== '场景')) {
    lines.push('| ' + r.kind + ' | ' + r.name + ' | ' + r.where + ' | ' + r.size + ' |');
  }
  lines.push('');
  fs.mkdirSync(mem.sharedPath(), { recursive: true });
  fs.writeFileSync(mem.sharedPath(mem.INDEX_FILE), lines.join('\n'), 'utf8');
}

/** 索引表：每个场景一行（场景索引）+ 每个资产文件一行（资产索引）。 */
function buildIndexRows() {
  const rows = [];
  for (const sc of loadScenes()) {
    const h = mem.health(sc.id);
    rows.push({
      kind: '场景',
      key: sc.id,
      name: sc.name,
      where: 'backend/memory/' + sc.id + '/',
      size: h.bytes,
      note: (sc.duty || sc.description || '') + (h.problems.length ? '　⚠ ' + h.problems.join('；') : ''),
    });
  }
  if (fs.existsSync(PATHS.memory)) {
    for (const scene of fs.readdirSync(PATHS.memory)) {
      const dir = path.join(PATHS.memory, scene);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        const full = path.join(dir, f);
        if (!fs.statSync(full).isFile()) continue;
        rows.push({
          kind: scene.startsWith('_') ? '共享' : '资产',
          key: scene + '/' + f,
          name: f,
          where: 'backend/memory/' + scene + '/' + f,
          size: fs.statSync(full).size,
          note: '',
        });
      }
    }
  }
  return rows;
}

/* ── 派单投递：★ 必须真唤醒（发进对方会话），不是「我写进文件了」 ── */
async function deliverDispatch(rec, cookie) {
  const scene = resolveScene(rec.to);
  if (!scene) return { error: '没有这个场景：' + rec.to + '（按 id 和名字都找过了）' };
  const panel = (scene.panels || []).find((p) => p.type === 'harness' && p.sessionId);
  if (!panel) {
    return { error: '场景「' + rec.to + '」没有绑定会话的 AI 面板 —— 先给它建一条会话并钉上（backend/scenarios/' + rec.to + '.json）' };
  }
  const ackFile = dispatch.ackPath(rec.hash);
  const prompt = [
    '【派单 · 来自「' + rec.from + '」】主题：' + rec.topic + '（编号 ' + rec.hash + '）',
    '',
    rec.body,
    '',
    '请按上面四件套干活。干完 / 卡住 / 干不了 都要回执。',
    '回执格式（固定三段，缺证据等于没说）：',
    '  结论：<一句话>',
    '  证据：<跑了什么 / 几个通过 / 差异集合>',
    '  落盘：<你改了哪些文件>',
    '把回执写到下面这个文件（写进文件我才看得见；只在自己窗口说「我做完了」= 没交付）：',
    '  ' + ackFile,
    '末行写【结束】。',
    '',
    '⛔ 地盘（只写下面这几处，别的一律不碰）：',
    '   ① backend/memory/' + rec.to + '/  —— 你自己场景的记忆',
    ...((scene && String(scene.projectRoot || '').trim())
      ? ['   ①′ ' + String(scene.projectRoot).trim() + ' —— 这个场景绑定的项目目录（也是你的地盘，可以在里面整理归档）']
      : []),
    '   ② ' + ackFile,
    '   ③ backend/memory/_共享记忆/_跨场景通知.md（看板）',
    '   别的场景的记忆目录：⛔ 一个字都不许写（那是别人的地盘，写了会污染对方的判断）。',
    '   规矩与工具（backend/memory/_共享记忆/*.md、backend/lib/、backend/dev/）是 A/C 档 ⇒ 只有规则负责人能改。',
    '   要改别人的东西 ⇒ 只能提请求（一次派单），别自己动手。',
    '   改之前可以先判一次（会告诉你能不能动、归谁）：',
    '   curl -s "http://127.0.0.1:3081/api/authority/check?path=<路径>&scene=' + rec.to + '"',
  ].join('\n');

  const out = await rpc('session/prompt', {
    request: {
      requestId: (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()),
      sessionId: panel.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    },
  }, cookie);

  if (!out.ok) {
    const why = (out.error && (out.error.message || out.error.code)) || String(out.text || '').slice(0, 240);
    return { error: '引擎没接受（HTTP ' + out.status + '）：' + why };
  }
  return { delivered: 'RPC-200 · 已唤醒 ' + rec.to + ' 的会话 ' + panel.sessionId, ackFile };
}

/* ── AI 自动总结：工作台收素材，派给场景自己的常驻 AI 重写 §〇 ──────
 * 为什么素材先落成文件：派单正文限 200 字 / 10 行，留痕写痕塞不进去；
 * 落在场景自己的记忆目录里（地盘内），AI 顺手就能读。
 */
/** 场景 → 常驻会话：没有就现建一条并写回场景 json（ai-refresh / ai-tidy 共用）。 */
async function ensureSceneSession(sceneId, sc, cookie) {
  const file = path.join(PATHS.scenarios, sceneId + '.json');
  const raw = readJson(file);
  const panel = raw && (raw.panels || []).find((p2) => p2.type === 'harness');
  if (!panel) return { ok: false, error: '场景 json 里没有 harness 面板，没法绑常驻会话' };
  if (panel.sessionId) return { ok: true, panel, sessionCreated: false };

  const ws = findWorkspace(PATHS.root);
  const created = await rpc('session/create', { request: ws ? { workspaceId: ws.workspaceId } : { cwd: PATHS.root } }, cookie);
  if (!created.ok || !created.value || !created.value.sessionId) {
    return { ok: false, error: '建会话失败：' + (created.error ? created.error.message : created.status) };
  }
  panel.sessionId = created.value.sessionId;
  panel.sessionTitle = (sc.name || sceneId) + '·常驻';
  const targets = Array.isArray(panel.pinTarget) ? panel.pinTarget.slice() : [];
  if (!targets.includes(panel.sessionTitle)) targets.unshift(panel.sessionTitle);
  panel.pinTarget = targets;
  writeJson(file, raw);
  return { ok: true, panel, sessionCreated: true };
}

function lastSec0(text) {
  const lines = String(text || '').split('\n');
  let start = -1;
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s*§〇(?![〇一二三四五六七八九十])/.test(lines[i])) { start = i; out = ''; }
    else if (start >= 0) {
      if (/^##\s/.test(lines[i])) break;      // 撞到下一节 ⇒ 收工
      out += lines[i] + '\n';
    }
  }
  return out.trim() || '（还没写）';
}

function kbText(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + 'B';
  return (n / 1024).toFixed(1) + 'K';
}

/** 资产两层概览（目录名 + 项数 / 文件名 + 大小），给 AI 一个「现在有什么」。 */
function assetOverview(baseAbs) {
  let kids;
  try { kids = fsTreeChildren(baseAbs, 1, { n: 400, cut: false }); } catch (e) { return ['（读不了：' + (e && e.message || e) + '）']; }
  if (!kids.length) return ['（空）'];
  const out = [];
  for (const k of kids.slice(0, 30)) {
    if (k.isDir) {
      const n = (k.children || []).length;
      out.push('- ' + k.name + '/（' + n + ' 项）');
      for (const c of (k.children || []).slice(0, 8)) {
        out.push('  - ' + c.name + (c.isDir ? '/' : '（' + kbText(c.size) + '）'));
      }
      if (n > 8) out.push('  - …还有 ' + (n - 8) + ' 项');
    } else {
      out.push('- ' + k.name + '（' + kbText(k.size) + '）');
    }
  }
  if (kids.length > 30) out.push('- …还有 ' + (kids.length - 30) + ' 项');
  return out;
}

/**
 * 场景 §〇 自动总结的核心：建绑会话 → 收素材（含场景 AI 的工具调用，bash 也在内）
 * → 落素材文件 → 派单。手动按钮和「自动」触发共用这一份。
 * 不直接碰 res —— 返回结果对象，由 HTTP 层 / 自动触发各自处理。
 */
async function sceneAiRefreshCore(sceneId, sc, cookie, source) {
  // ① 常驻会话：没有就现建一条并绑上（派单的前提）
  const sess = await ensureSceneSession(sceneId, sc, cookie);
  if (!sess.ok) return { ok: false, error: sess.error };
  const panel = sess.panel;
  const sessionCreated = sess.sessionCreated;

  // ② 素材：留痕 + 写痕 + 场景 AI 的工具调用 + 资产两层 + 现在的 §〇
  const memDir = path.join(PATHS.memory, sceneId);
  const infoFile = path.join(memDir, '项目信息.md');
  let infoText = '';
  try { infoText = fs.readFileSync(infoFile, 'utf8'); } catch (e) { /* 还没有就算了 */ }

  const actsRaw = actlog.read(sceneId, { limit: 40 })
    .map((e) => {
      const l = actlog.lineOf(e) || (e.action + ' ' + (e.target || ''));
      return '- ' + l.replace(/^-\s*/, '');      // lineOf 自带「- 」⇒ 别叠成「- -」
    })
    // 服务端 + 前端各记一笔 ⇒ 相邻的重复行只留一条（同一动作同一目标）
    .filter((l, i, arr) => i === 0 || arr[i - 1] !== l);
  const writes20 = writelog.writesFromApi()
    .filter((w) => w.scene === sceneId)
    .slice(-20)
    .map((w) => '- ' + (w.tool || '写') + ' ' + w.path);
  // 场景 AI 在常驻会话里的动作（来自引擎会话日志，bash 命令也看得见）
  // ⇒ AI 用 CLI 干的活，总结时也在视野里。扫日志不便宜 ⇒ 只取最后 15 条。
  let aiActs = [];
  try {
    aiActs = (actlog.aiActions(sceneId) || [])
      .slice(-15)
      .map((e) => {
        const l = actlog.lineOf(e) || (e.action + ' ' + (e.target || ''));
        return '- ' + l.replace(/^-\s*/, '');
      })
      .filter((l, i, arr) => i === 0 || arr[i - 1] !== l);
  } catch (e) { /* 会话日志读不了就先没有这一节 */ }

  const projectRoot = String(sc.projectRoot || '').trim();
  const assetBase = projectRoot ? path.resolve(projectRoot) : path.join(memDir, '项目记忆');
  const now0 = new Date();
  const stamp = String(now0.getMonth() + 1).padStart(2, '0') + '-' + String(now0.getDate()).padStart(2, '0')
    + ' ' + String(now0.getHours()).padStart(2, '0') + ':' + String(now0.getMinutes()).padStart(2, '0');

  const material = [
    '# 项目信息 · §〇 刷新素材（工作台 ' + stamp + (source === 'auto' ? ' · 自动触发' : '') + '）',
    '',
    '（写作规矩：日期一律写 年/月/日，如 2026/12/12 —— 别写「12月12日」「昨天」这类）',
    '',
    '## 最近操作（操作留痕 · 最新 ' + actsRaw.length + ' 条）',
    ...(actsRaw.length ? actsRaw : ['（还没有）']),
    '',
    '## 场景 AI 最近动作（常驻会话 · 最新 ' + aiActs.length + ' 条，bash 命令在内）',
    ...(aiActs.length ? aiActs : ['（还没有）']),
    '',
    '## 最近文件变动（写痕 · 最新 ' + writes20.length + ' 条）',
    ...(writes20.length ? writes20 : ['（还没有）']),
    '',
    '## 现在的资产（' + assetBase + '，两层）',
    ...assetOverview(assetBase),
    '',
    '## 项目信息.md 里现在的 §〇',
    lastSec0(infoText),
    '',
  ].join('\n');

  const relMaterial = 'backend/memory/' + sceneId + '/_交接素材.md';
  const v = authority.check(relMaterial, sceneId);
  if (!v.allowed) return { ok: false, error: '素材文件写不进去（地盘判定没过）：' + v.why };
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, '_交接素材.md'), material, 'utf8');

  // ③ 派单（负载闸与 /api/dispatch 同口径；正文 ≤200 字，细节都在素材文件里）
  const gate = await loadGate.gate();
  if (gate.verdict !== 'ok') {
    return { ok: false, error: '负载闸：' + gate.text + ' —— 现在派不了，等机器缓过来再点', gate };
  }
  const result = await dispatch.dispatch({
    from: '工作台',
    to: sceneId,
    topic: '刷新项目信息 §〇 ' + stamp,
    symptom: '§〇 过期了。素材在 ' + relMaterial,
    how: '读素材，只改 backend/memory/' + sceneId + '/项目信息.md 的 §〇：干到哪儿（按 1、2、3 分点、一事实一行，写清为准）/下一步/卡点；其他节与自动区标记不动',
    verify: '回执附新 §〇 全文；其余零改动',
    reply: '写完回执文件，等你的回执',
  }, { deliver: (rec) => deliverDispatch(rec, cookie) });

  actlog.append({
    scene: sceneId, actor: 'user',
    action: source === 'auto' ? 'AI 总结派单（自动）' : 'AI 总结派单',
    target: 'backend/memory/' + sceneId + '/项目信息.md',
    detail: { 素材: relMaterial, 派单: result.hash || '' },
  });

  // 手动派的单也计入「自动」节流 —— 刚手动刷过就别让巡检再自动刷一遍
  if (result.ok) aiAutoMem().lastRun[sceneId] = Date.now();

  if (!result.ok) {
    return { ok: false, error: (result.errors || []).join('；') || '派单没成', warnings: result.warnings };
  }
  return {
    ok: true, hash: result.hash, kind: result.kind, delivered: result.delivered,
    sessionId: panel.sessionId, sessionCreated, material: relMaterial,
  };
}

async function handleSceneAiRefresh(req, res, b) {
  const sceneId = String(b.scene || '').trim();
  const sc = getScene(sceneId);
  if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + sceneId }); return; }
  const cookie = cookieOf(req);
  if (!cookie) { sendJson(res, 401, { ok: false, error: '引擎未认证' }); return; }
  const result = await sceneAiRefreshCore(sceneId, sc, cookie, 'manual');
  sendJson(res, result.ok ? 200 : (result.gate ? 409 : 400), result);
}

/* ── 每周复盘：收全场景一周留痕/写痕/派单 → 派给「自我复盘」常驻 AI 写周报 ──
 * 定时入口在工作台外面：~/Library/LaunchAgents/com.leiwanyue.workbench.weekly-review.plist
 * 每周日 23:50 调 POST /api/review/weekly（launchd 错过会开机补跑）。
 * 与 ai-refresh 同款套路：素材落 review 场景自己的记忆目录（地盘内），派单正文只给指针。
 */
async function weeklyReviewCore(cookie, source) {
  const sceneId = 'review';
  const sc = getScene(sceneId);
  if (!sc) return { ok: false, error: '没有「自我复盘」场景，周报没法派' };

  const sess = await ensureSceneSession(sceneId, sc, cookie);
  if (!sess.ok) return { ok: false, error: sess.error };

  // 窗口：本周周一 00:00（本地）→ 现在
  const now0 = new Date();
  const monday = new Date(now0.getFullYear(), now0.getMonth(), now0.getDate() - ((now0.getDay() + 6) % 7));
  const from = monday.getTime();
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (d) => d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate());
  const weekLabel = fmt(monday) + ' – ' + fmt(now0);
  const stamp = pad(now0.getMonth() + 1) + '-' + pad(now0.getDate()) + ' ' + pad(now0.getHours()) + ':' + pad(now0.getMinutes());

  // ① 留痕：全场景本周，按场景汇总 + 明细
  const acts = actlog.readAll().filter((e) => (e.at || 0) >= from);
  const byScene = new Map();
  for (const e of acts) {
    if (!byScene.has(e.scene)) byScene.set(e.scene, []);
    byScene.get(e.scene).push(e);
  }
  const sceneSum = [...byScene.entries()].map(([sid, list]) => {
    const byAction = {};
    for (const e of list) byAction[e.action] = (byAction[e.action] || 0) + 1;
    const top = Object.entries(byAction).sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([a, n]) => a + '×' + n).join(' / ');
    const sc2 = getScene(sid) || {};
    return '- ' + (sc2.name || sid) + '（' + sid + '）：' + list.length + ' 条 —— ' + (top || '无');
  });
  const actLines = acts
    .map((e) => '- ' + actlog.lineOf(e).replace(/^-\s*/, ''))
    .filter((l, i, arr) => i === 0 || arr[i - 1] !== l)
    .slice(-160);   // 明细封顶 160 条：特别忙的周也不至于把素材文件撑爆

  // ② 写痕 —— 两个数据源都得采，只看任何一个都会漏：
  //    · 会话日志：场景 AI 用 write/edit 工具写的（本周的文件改动多半在这）
  //    · writes.jsonl：人在界面上经受闸写接口写的
  const writes = [
    ...writelog.writesFromSessions({ sessions: sceneSessions() }),
    ...writelog.writesFromApi(),
  ]
    .filter((w) => (w.time || 0) >= from)
    .sort((a, b) => (a.time || 0) - (b.time || 0))
    .slice(-40);

  // ③ 派单台账（AI 这边干了哪些活也从这看）
  const disp = dispatch.lines().filter((r) => {
    const t = Date.parse(String(r.at || '').replace(' ', 'T'));
    return Number.isFinite(t) && t >= from;
  }).slice(-20);

  // ④ 以前的周报（写之前先对照：上周的「下周方向」这周做到了吗）
  const reportDir = path.join(PATHS.memory, sceneId, '周报');
  let oldReports = [];
  try { oldReports = fs.readdirSync(reportDir).filter((f) => f.endsWith('.md')).sort().slice(-4); } catch (e) { /* 第一次还没有目录 */ }

  const material = [
    '# 每周复盘 · 素材（工作台 ' + stamp + ' · ' + source + ' 触发）',
    '',
    '（写作规矩：日期一律写 年/月/日，如 2026/12/13 —— 别写「12月13日」「昨天」这类）',
    '',
    '## 本周窗口',
    weekLabel + '（周一 00:00 至现在）。来源：全场景操作留痕 / 写痕 / 派单台账。',
    '',
    '## 按场景汇总（本周共 ' + acts.length + ' 条留痕）',
    ...(sceneSum.length ? sceneSum : ['（本周没有操作）']),
    '',
    '## 操作明细（最新 ' + actLines.length + ' 条，相邻重复已去）',
    ...(actLines.length ? actLines : ['（本周没有操作）']),
    '',
    '## 本周文件变动（写痕 · 最新 ' + writes.length + ' 条，会话写 + 接口写都算）',
    ...(writes.length
      ? writes.map((w) => '- ' + (w.sceneName || w.scene || '') + ' ' + (w.tool || '写') + ' ' + w.path)
      : ['（无）']),
    '',
    '## 本周派单与回执（' + disp.length + ' 条）',
    ...(disp.length ? disp.map((r) => '- 【' + r.kind + '】' + r.topic + ' → ' + r.to + (r.ack ? ' · 已回执' : ' · 未回执')) : ['（无）']),
    '',
    '## 以前的周报（backend/memory/review/周报/）',
    ...(oldReports.length ? oldReports.map((f) => '- ' + f) : ['（这是第一篇）']),
    '写之前先看最新一篇：它定的「下周方向」这周做到了没有，要在「进展与卡点」里说清楚。',
    '',
    '## 怎么交卷',
    '- 把周报写到 backend/memory/review/周报/' + fmt(now0).replace(/\//g, '-') + '.md',
    '- 结构四节：一、本周做了什么（按场景/主题归纳，说事实带次数）；二、进展与卡点（含上周方向完成情况）；三、给你的建议（基于本周实际做的事提，别空话）；四、下周方向（只写最重要的一件）',
    '- 顺手更新 backend/memory/review/项目信息.md 的 §〇（本周做了什么/下周重点/下一步/卡点，三五条事实）',
    '- 回执按固定三段（结论/证据/落盘）',
    '',
  ].join('\n');

  const relMaterial = 'backend/memory/review/_周报素材.md';
  const v = authority.check(relMaterial, sceneId);
  if (!v.allowed) return { ok: false, error: '素材文件写不进去（地盘判定没过）：' + v.why };
  fs.mkdirSync(path.join(PATHS.memory, sceneId), { recursive: true });
  fs.writeFileSync(path.join(PATHS.memory, sceneId, '_周报素材.md'), material, 'utf8');

  // 派单（负载闸与 /api/dispatch 同口径；正文只给指针，细节都在素材里）
  const gate = await loadGate.gate();
  if (gate.verdict !== 'ok') return { ok: false, error: '负载闸：' + gate.text + ' —— 现在派不了', gate };
  const result = await dispatch.dispatch({
    from: '工作台',
    to: sceneId,
    topic: '写本周复盘周报 ' + stamp,
    symptom: '本周(' + weekLabel + ')全场景 ' + acts.length + ' 条留痕 + ' + writes.length + ' 条写痕，已汇总到 ' + relMaterial,
    how: '请你读素材，按「怎么交卷」写周报，并更新 项目信息.md §〇',
    verify: '回执附周报全文 + 文件路径',
    reply: '写完回执文件，我在等你的回执',
  }, { deliver: (rec) => deliverDispatch(rec, cookie) });

  actlog.append({
    scene: sceneId, actor: 'system',
    action: '周报定时触发',
    target: '周报',
    detail: { 来源: source, 派单: result.ok ? (result.hash || '') : '失败' },
  });

  if (!result.ok) {
    return { ok: false, error: (result.errors || []).join('；') || '派单没成', warnings: result.warnings };
  }
  return {
    ok: true, hash: result.hash, delivered: (result.rec && result.rec.delivered) || '',
    material: relMaterial, week: weekLabel, reports: oldReports,
  };
}

async function handleWeeklyReview(req, res, b) {
  const cookie = cookieOf(req);
  if (!cookie) { sendJson(res, 401, { ok: false, error: '引擎未认证' }); return; }
  const result = await weeklyReviewCore(cookie, String((b && b.source) || 'launchd'));
  sendJson(res, result.ok ? 200 : (result.gate ? 409 : 400), result);
}

/* 周报列表（「周报日历」面板用）：列 review 场景 周报/ 目录下的 md，按日期倒序。
 * 标题取文件第一个 `# ` 行；读不了标题就空着，面板自己兜底显示日期。 */
function weeklyReportRows() {
  const dir = path.join(PATHS.memory, 'review', '周报');
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return []; }   // 目录还没有 ⇒ 还没有周报
  const rows = [];
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const abs = path.join(dir, name);
    let st;
    try { st = fs.statSync(abs); } catch (e) { continue; }
    let title = '';
    try {
      const m = fs.readFileSync(abs, 'utf8').match(/^#\s+(.+)$/m);
      if (m) title = m[1].trim();
    } catch (e) { /* 标题读不了就空着 */ }
    rows.push({ file: name, date: name.replace(/\.md$/, ''), title, size: st.size, mtime: st.mtimeMs });
  }
  rows.sort((a, b) => b.date.localeCompare(a.date));
  return rows;
}

/* ── AI 自动整理目录：把目录清单 + 场景职责落成素材，派给场景 AI 归类归档 ──
 * 安全边界：只许在场景自己的基准目录（项目目录 / 项目记忆）内移动，
 * 一个文件都不许删；实际落盘仍走受闸写接口 + 地盘判定。
 */
async function handleSceneAiTidy(req, res, b) {
  const sceneId = String(b.scene || '').trim();
  const sc = getScene(sceneId);
  if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + sceneId }); return; }
  const cookie = cookieOf(req);
  if (!cookie) { sendJson(res, 401, { ok: false, error: '引擎未认证' }); return; }

  const sess = await ensureSceneSession(sceneId, sc, cookie);
  if (!sess.ok) { sendJson(res, 400, { ok: false, error: sess.error }); return; }
  const panel = sess.panel;
  const sessionCreated = sess.sessionCreated;

  // 素材：基准目录两层清单 + 场景职责/技能 + 最近写痕（新东西多半还没归位）
  const memDir = path.join(PATHS.memory, sceneId);
  const projectRoot = String(sc.projectRoot || '').trim();
  const assetBase = projectRoot ? path.resolve(projectRoot) : path.join(memDir, '项目记忆');
  const now0 = new Date();
  const stamp = String(now0.getMonth() + 1).padStart(2, '0') + '-' + String(now0.getDate()).padStart(2, '0')
    + ' ' + String(now0.getHours()).padStart(2, '0') + ':' + String(now0.getMinutes()).padStart(2, '0');

  const writes10 = writelog.writesFromApi()
    .filter((w) => w.scene === sceneId)
    .slice(-10)
    .map((w) => '- ' + (w.tool || '写') + ' ' + w.path);

  const material = [
    '# 项目目录 · 整理素材（工作台 ' + stamp + ' 自动收集）',
    '',
    '## 场景职责（分类要贴合它）',
    '- 职责：' + (sc.duty || sc.description || sceneId),
    ...(sc.skills && sc.skills.length ? ['- 技能：' + sc.skills.join(' / ')] : []),
    '',
    '## 基准目录（只能在这里面整理，外面的东西一律不碰）',
    assetBase,
    '',
    '## 当前两层清单',
    ...assetOverview(assetBase),
    '',
    '## 最近文件变动（写痕 · 最新 ' + writes10.length + ' 条，新东西多半还没归位）',
    ...(writes10.length ? writes10 : ['（还没有）']),
    '',
  ].join('\n');

  const relMaterial = 'backend/memory/' + sceneId + '/_整理素材.md';
  const v = authority.check(relMaterial, sceneId);
  if (!v.allowed) { sendJson(res, 403, { ok: false, error: '素材文件写不进去（地盘判定没过）：' + v.why }); return; }
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, '_整理素材.md'), material, 'utf8');

  const gate = await loadGate.gate();
  if (gate.verdict !== 'ok') {
    sendJson(res, 409, { ok: false, error: '负载闸：' + gate.text + ' —— 现在派不了，等机器缓过来再点', gate });
    return;
  }
  const result = await dispatch.dispatch({
    from: '工作台',
    to: sceneId,
    topic: '整理项目目录 ' + stamp,
    symptom: '项目目录需归类归档：两层清单+职责+写痕已写入 ' + relMaterial,
    how: '请你读素材，按职责整理基准目录：可建子目录、移动文件（只许在素材标注的基准目录内移动）；一个文件都不许删；同步更新 _文件索引.md',
    verify: '回执列清单：新建目录、移动文件 原路径→新路径、索引改动',
    reply: '写完回执文件，等你的回执',
  }, { deliver: (rec) => deliverDispatch(rec, cookie) });

  actlog.append({
    scene: sceneId, actor: 'user',
    action: 'AI 整理派单',
    target: assetBase,
    detail: { 素材: relMaterial, 派单: result.hash || '' },
  });

  if (!result.ok) {
    sendJson(res, 400, { ok: false, error: (result.errors || []).join('；') || '派单没成', warnings: result.warnings });
    return;
  }
  sendJson(res, 200, {
    ok: true, hash: result.hash, kind: result.kind, delivered: result.delivered,
    sessionId: panel.sessionId, sessionCreated, material: relMaterial, base: assetBase,
  });
}

/* ── 想法库 · AI建议：收一条想法 → 派给场景 AI → 它把建议写回接口 ──
 * 与 ai-refresh 同款套路：素材落场景自己的记忆目录（地盘内），
 * 派单正文只给指针（≤200 字）；建议由 AI 调 /api/ideas/advice 写回，不碰别的文件。
 */
async function ideaAskAdviceCore(sceneId, ideaId, cookie, source = 'manual') {
  const sc = getScene(sceneId);
  if (!sc) return { ok: false, error: '没有这个场景：' + sceneId };
  const row = ideas.get(sceneId, ideaId);
  if (!row) return { ok: false, error: '没有这条想法：#' + ideaId };

  // 素材：这条想法原文 + 最近的几条（上下文），落场景记忆目录
  const memDir = path.join(PATHS.memory, sceneId);
  const recent = ideas.list(sceneId, { size: 6 }).rows
    .filter((r) => r.id !== row.id)
    .map((r) => '- #' + r.id + ' ' + r.date + ' [' + r.status + '] ' + String(r.text).replace(/\n+/g, ' ').slice(0, 60));
  const now0 = new Date();
  const stamp = String(now0.getMonth() + 1).padStart(2, '0') + '-' + String(now0.getDate()).padStart(2, '0')
    + ' ' + String(now0.getHours()).padStart(2, '0') + ':' + String(now0.getMinutes()).padStart(2, '0');
  const material = [
    '# 想法建议素材（工作台 ' + stamp + '）',
    '',
    '## 要给建议的想法',
    '- 编号：#' + row.id + '（' + row.date + ' · ' + row.status + '）',
    '- 标签：' + ((row.tags || []).join('、') || '（无）'),
    '- 正文：',
    String(row.text),
    '',
    '## 最近的其它想法（上下文，别越俎代庖）',
    ...(recent.length ? recent : ['（就这一条）']),
    '',
    '## 怎么交卷',
    '- 把建议写进工作台接口（只许改这一条，别动别处）。⛔ 接口要带引擎 cookie：',
    '  先读 backend/data/engine-cookie.json 的 .cookie 字段，加成请求头 -H "cookie: <内容>"。',
    '  curl -s -X POST http://127.0.0.1:3080/workbench/api/ideas/advice \\',
    "    -H 'content-type: application/json' \\",
    '    -d \'{"scene":"' + sceneId + '","id":' + row.id + ',"advice":"<你的建议>"}\'',
    '- 建议写「怎么处理这条想法」：值得跟进吗 / 归哪个场景 / 下一步的一小步。',
    '  ≤120 字，说事实不写诗；觉得不值得跟进就直说。',
  ].join('\n');
  const relMaterial = 'backend/memory/' + sceneId + '/_建议素材.md';
  const v = authority.check(relMaterial, sceneId);
  if (!v.allowed) return { ok: false, error: '素材文件写不进去（地盘判定没过）：' + v.why };
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, '_建议素材.md'), material, 'utf8');

  // 派单（负载闸与 /api/dispatch 同口径；正文只给指针）
  const gate = await loadGate.gate();
  if (gate.verdict !== 'ok') {
    return { ok: false, error: '负载闸：' + gate.text + ' —— 现在派不了，等机器缓过来再点', gate };
  }
  const result = await dispatch.dispatch({
    from: '工作台',
    to: sceneId,
    topic: '补想法#' + row.id + '的建议 ' + stamp,
    symptom: '想法 #' + row.id + ' 还没有建议。素材（原文+上下文+交卷命令）在 ' + relMaterial,
    how: '请你读素材，按「怎么交卷」把建议 POST 到 /api/ideas/advice（只改这一条）',
    verify: '接口返回 ok:true；回执附你提交的建议原文',
    reply: '交完卷写回执，我在等你的回执',
  }, { deliver: (rec) => deliverDispatch(rec, cookie) });
  if (!result.ok) {
    return { ok: false, error: (result.errors || []).join('；') || '派单没成', warnings: result.warnings };
  }

  ideas.markPending(sceneId, row.id, true);
  actlog.append({
    scene: sceneId, actor: 'user',
    action: source === 'auto' ? '要建议（自动）' : '要建议',
    target: '#' + row.id,
    detail: { 派单: result.hash },
  });
  return { ok: true, hash: result.hash, row: ideas.get(sceneId, row.id) };
}

async function handleIdeaAsk(req, res, body) {
  const sceneId = String(body.scene || 'ideas').trim();
  if (!getScene(sceneId)) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + sceneId }); return; }
  const cookie = cookieOf(req);
  if (!cookie) { sendJson(res, 401, { ok: false, error: '引擎未认证' }); return; }
  const r = await ideaAskAdviceCore(sceneId, body.id, cookie, body.source === 'auto' ? 'auto' : 'manual');
  sendJson(res, r.ok ? 200 : (r.gate ? 409 : 400), r);
}

/* ── AI 自动总结（真·自动）：常驻会话每跑完一轮 ⇒ 自动派单刷新 §〇 ──
 * 节流：同一场景 ≥10 分钟才自动派一次（不然「派单这轮」结束又触发下一轮 ⇒ 死循环）。
 * 状态挂 globalThis：插件模式里 server.mjs 每次请求都是新实例，模块变量不算数。
 * 开关：data/ai-auto.json（界面上的「自动」按钮读写它）；默认开。
 */
const AI_AUTO_MIN_GAP_MS = 10 * 60 * 1000;

function aiAutoState() {
  const r = readJson(path.join(PATHS.data, 'ai-auto.json'));
  return r && typeof r.enabled === 'boolean' ? r.enabled : true;
}

function aiAutoSetEnabled(enabled) {
  writeJson(path.join(PATHS.data, 'ai-auto.json'), { enabled: !!enabled });
  return !!enabled;
}

function aiAutoMem() {
  return globalThis.__WB_AI_AUTO || (globalThis.__WB_AI_AUTO = { seen: {}, lastRun: {} });
}

/** 一轮巡检：比对每个场景会话的 running 跳变，一轮收尾就自动派一次总结。 */
async function aiAutoTick() {
  const mem = aiAutoMem();
  if (!aiAutoState()) return { ok: true, enabled: false, dispatched: [] };
  const cookie = (readJson(path.join(PATHS.data, 'engine-cookie.json')) || {}).cookie || '';
  if (!cookie) return { ok: true, skipped: '还没有引擎 cookie' };

  const out = await rpc('session/list', { _request: {} }, cookie);
  if (!out.ok) return { ok: true, skipped: '引擎没应答（可能未认证）' };
  const sessions = normalizeSessions(out.json && out.json.result && out.json.result.value);

  const dispatched = [];
  for (const sc of loadScenes()) {
    const panel = (sc.panels || []).find((p2) => p2.type === 'harness' && p2.sessionId);
    if (!panel) continue;
    const s = sessions.find((x) => x.sessionId === panel.sessionId);
    if (!s) continue;
    const seen = mem.seen[panel.sessionId];
    mem.seen[panel.sessionId] = s.running;
    if (seen === undefined) continue;              // 首次见到只记状态（避免启动时派单雨）
    if (!(seen === true && s.running === false)) continue;   // 只认「一轮收尾」这个跳变
    const last = mem.lastRun[sc.id] || 0;
    if (Date.now() - last < AI_AUTO_MIN_GAP_MS) continue;
    mem.lastRun[sc.id] = Date.now();
    try {
      const r = await sceneAiRefreshCore(sc.id, sc, cookie, 'auto');
      if (r.ok) dispatched.push({ scene: sc.id, hash: r.hash });
    } catch (e) { /* 单个场景失败不影响整体巡检 */ }
  }
  return { ok: true, enabled: true, dispatched };
}

/** 供 index.js 的巡检定时器调用（长生命周期的那一份模块实例）。 */
export { aiAutoTick };

/** 借请求节流巡检：20s 最多一次，fire-and-forget，不阻塞请求。 */
function aiAutoTickSoon() {
  const mem = aiAutoMem();
  const now = Date.now();
  if (now - (mem.lastTick || 0) < 20000) return;
  mem.lastTick = now;
  Promise.resolve(aiAutoTick()).catch(() => { /* 引擎没应答就算了 */ });
}

/* ── 待办板写入（分诊用） ─────────────────────────────────────── */
function todoWrite(body) {
  const action = String(body.action || 'add');
  fs.mkdirSync(path.dirname(dispatch.TODO_FILE), { recursive: true });
  let lines = [];
  if (fs.existsSync(dispatch.TODO_FILE)) {
    lines = fs.readFileSync(dispatch.TODO_FILE, 'utf8').split('\n');
  }
  const text = String(body.text || '').trim();
  if (!text) return { ok: false, error: '没内容' };

  const render = (t) => '- [' + (t.done ? 'x' : ' ') + '] ' + t.text + (t.owner ? ' @' + t.owner : '');

  if (action === 'add') {
    lines.push(render({ done: false, text, owner: String(body.owner || '').trim() }));
    lines.push('');
  } else {
    const idx = lines.findIndex((l) => l.includes(text));
    if (idx < 0) return { ok: false, error: '待办板上没有这一条：' + text };
    if (action === 'toggle') {
      // ⚠ 别写成 .replace(a,b).replace(b,a) —— 两次替换会把自己抵消回去
      lines[idx] = lines[idx].startsWith('- [x]')
        ? lines[idx].replace('- [x]', '- [ ]')
        : lines[idx].replace('- [ ]', '- [x]');
    } else if (action === 'remove') {
      lines.splice(idx, 1);
    } else if (action === 'owner') {
      const t = dispatch.readTodos().find((x) => x.text === text);
      if (t) lines[idx] = render({ done: t.done, text: t.text, owner: String(body.owner || '').trim() });
    } else {
      return { ok: false, error: '未知动作：' + action };
    }
  }
  fs.writeFileSync(dispatch.TODO_FILE, lines.join('\n'), 'utf8');
  return { ok: true, todos: dispatch.readTodos() };
}

/** 场景 → 会话 的清单（审计/写痕都要用）。 */
function sceneSessions() {
  const sessions = [];
  for (const sc of loadScenes()) {
    for (const p of sc.panels || []) {
      if (p.type === 'harness' && p.sessionId) {
        sessions.push({ sessionId: p.sessionId, scene: sc.id, sceneName: sc.name });
      }
    }
  }
  return sessions;
}

/**
 * 工作台的请求处理（界面 + API + 引擎代理）。
 *
 * 它**不自带监听**：被 DSH 插件装载时，由引擎的 webServer 转发过来（见 index.js）；
 * 单独跑 `node server.mjs` 时才自己 listen。
 */
export async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = url.pathname;

  // 浏览器手上的引擎 cookie 是最新的（引擎重启过就会换）⇒ 先把它记下来。
  // 后面的体检/派单等要直连引擎的接口就靠这份（存的 cookie 可能是旧的 ⇒ 401）。
  cookieOf(req);

  // 「AI 自动总结」巡检：借每个请求的机会节流跑一次（20s 一次，不阻塞请求）。
  //   index.js 的定时器要等插件重载才生效；这个让它在**当前进程**里立刻就能跑。
  //   两边共用同一份 globalThis 去抖 ⇒ 不会重复派。
  aiAutoTickSoon();

  try {
    // ── 引擎代理：AI 面板内嵌引擎界面 ─────────────────────────────
    if (p === '/engine' || p.startsWith('/engine/')) {
      const rest = p.slice('/engine'.length) || '/';
      const pinCfg = url.searchParams.get('__wbpin') || '';
      req.url = rest + (url.search || '');
      ensureEngineCookie(req);
      proxyHttp(req, res, { injectPin: true, pinCfg });
      return;
    }

    // ── 文件浏览 ─────────────────────────────────────────────────
    if (p === '/api/fs/list') { handleFsList(res, url.searchParams.get('dir') || '.'); return; }
    if (p === '/api/fs/read') { handleFsRead(res, url.searchParams.get('path') || ''); return; }
    // PDF / 图片原样直出（iframe 预览、新窗口打开）；权限同 fs/read
    if (p === '/api/fs/raw') { handleFsRaw(res, url.searchParams.get('path') || ''); return; }
    // ── 文件树（VS Code 那种文件夹树）───────────────────────────
    if (p === '/api/fs/tree') {
      handleFsTree(res, url.searchParams.get('dir') || '.', url.searchParams.get('depth') || 1);
      return;
    }
    // ── 按文件名搜（深目录翻文件用）─────────────────────────────
    if (p === '/api/fs/search') {
      handleFsSearch(res, url.searchParams.get('dir') || '.',
        url.searchParams.get('q') || '', url.searchParams.get('max') || '');
      return;
    }
    // ── 新建文件夹 / 新建文件（在角色自己的目录里）────────────────
    if (p === '/api/fs/create' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { body = {}; }
      handleFsCreate(res, body);
      return;
    }
    if (p === '/api/fs/write' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { body = {}; }
      handleFsWrite(res, body);
      return;
    }

    // ── 删除文件 / 文件夹（移回收站，不真删）────────────────────
    if (p === '/api/fs/delete' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { body = {}; }
      handleFsDelete(res, body);
      return;
    }

    // ── 场景顺序（标签栏拖拽换位后持久化） ───────────────────────
    if (p === '/api/scene/order' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      writeJson(path.join(PATHS.data, 'scene-order.json'), { ids });
      sendJson(res, 200, { ok: true, ids });
      return;
    }

    // ── 改一个场景的名字（右键菜单「改名」） ──────────────────────
    if (p === '/api/scene/rename' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = String(body.id || '').trim();
      const name = String(body.name || '').trim();
      if (!id) { sendJson(res, 400, { ok: false, error: '要改哪个场景？' }); return; }
      if (!name) { sendJson(res, 400, { ok: false, error: '名字不能空' }); return; }
      const file = path.join(PATHS.scenarios, id + '.json');
      const raw = readJson(file);
      if (!raw) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + id }); return; }
      const old = raw.name || id;
      raw.name = name;
      // description 是「一句话职责」，名字变了但职责没变 ⇒ 只更新 name
      writeJson(file, raw);
      // 地盘表里的名字也跟着改（否则面板上显示的还是旧名）
      const terr = authority.loadTerritory();
      if (terr.scenes && terr.scenes[id]) {
        terr.scenes[id].name = name;
        authority.saveTerritory(terr);
      }
      sendJson(res, 200, { ok: true, id, name, old });
      return;
    }

    // ── 改一个场景的分类（树上把它拖到别的分类下时用） ──────────────
    if (p === '/api/scene/category' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = String(body.id || '').trim();
      const cat = String(body.category || '').trim() || '未分类';
      const file = path.join(PATHS.scenarios, id + '.json');
      const raw = readJson(file);
      if (!raw) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + id }); return; }
      raw.category = cat;
      writeJson(file, raw);
      sendJson(res, 200, { ok: true, id, category: cat });
      return;
    }

    // ── 分类注册表：新建 / 改名 / 删 / 换顺序 ──────────────────────
    //    分类的「定义 + 顺序」在 scenarios/_categories.json；
    //    改名和删分类要连带改场景的 category 字段，否则场景会指向不存在的分类。
    if (p === '/api/categories' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const op = String(body.op || '').trim();
      const scenes = loadScenes();
      let names = allCategories(scenes);        // 注册表 + 场景里出现过的
      /** 把某个分类下的场景改成另一个分类。 */
      const moveScenes = (from, to) => {
        scenes.filter((s) => (s.category || '未分类') === from).forEach((s) => {
          const file = path.join(PATHS.scenarios, s.id + '.json');
          const raw = readJson(file);
          if (!raw) return;
          raw.category = to;
          writeJson(file, raw);
        });
      };

      if (op === 'create') {
        const name = String(body.name || '').trim();
        if (!name) { sendJson(res, 400, { ok: false, error: '分类名不能空' }); return; }
        if (names.indexOf(name) >= 0) { sendJson(res, 400, { ok: false, error: '已经有这个分类了：' + name }); return; }
        const after = String(body.after || '').trim();
        const at = after ? names.indexOf(after) : -1;
        names.splice(at < 0 ? names.length : at + 1, 0, name);
        saveCategories(names);
        sendJson(res, 200, { ok: true, categories: names, created: name });
        return;
      }

      if (op === 'rename') {
        const name = String(body.name || '').trim();
        const next = String(body.newName || '').trim();
        if (!name || !next) { sendJson(res, 400, { ok: false, error: '分类名不能空' }); return; }
        if (name === next) { sendJson(res, 200, { ok: true, categories: names }); return; }
        if (names.indexOf(next) >= 0) { sendJson(res, 400, { ok: false, error: '已经有这个分类了：' + next }); return; }
        names = names.map((c) => (c === name ? next : c));
        saveCategories(names);
        moveScenes(name, next);
        sendJson(res, 200, { ok: true, categories: names, renamed: name, newName: next });
        return;
      }

      if (op === 'delete') {
        const name = String(body.name || '').trim();
        if (!name) { sendJson(res, 400, { ok: false, error: '删哪个分类？' }); return; }
        const moved = scenes.filter((s) => (s.category || '未分类') === name).length;
        if (moved) moveScenes(name, '未分类');
        // ⚠ 移完**再**算名单：注册表要反映**现在**真实存在的分类
        //   （成员去了「未分类」⇒ 它就该进注册表，不能当半幽灵）。
        names = allCategories(loadScenes()).filter((c) => c !== name);
        saveCategories(names);
        sendJson(res, 200, { ok: true, categories: names, deleted: name, moved });
        return;
      }

      if (op === 'reorder') {
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
        const next = [];
        ids.forEach((id) => { if (names.indexOf(id) >= 0 && next.indexOf(id) < 0) next.push(id); });
        names.forEach((c) => { if (next.indexOf(c) < 0) next.push(c); });
        saveCategories(next);
        sendJson(res, 200, { ok: true, categories: next });
        return;
      }

      sendJson(res, 400, { ok: false, error: '不认识的 op：' + op });
      return;
    }

    // ── Obsidian 仓库：读你的真实笔记 ──────────────────────────────
    //    角色绑了项目目录 ⇒ 那个目录就是仓库根（Obsidian 库）。
    if (p.startsWith('/api/vault/')) {
      const action = p.slice('/api/vault/'.length);
      const scene = String(url.searchParams.get('scene') || '').trim();
      const sc = getScene(scene);
      if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      const projectRoot = String(sc.projectRoot || '').trim();
      if (!projectRoot) {
        sendJson(res, 400, { ok: false, error: '「' + sc.name + '」还没绑仓库目录 —— 先在「项目目录」面板里绑定 Obsidian 库的路径' });
        return;
      }
      if (!fs.existsSync(projectRoot)) {
        sendJson(res, 400, { ok: false, error: '仓库目录不存在：' + projectRoot });
        return;
      }
      // ⚠ 仓库根不一定 = projectRoot：场景可能已经绑在库**里面**的子目录上
      //   （阅读角色绑的是 `Obsidian 库/05-Bookshelf`，而书库路径是相对
      //   **库根**写的 `05-Bookshelf/书籍list`）⇒ 拼起来会变成
      //   `05-Bookshelf/05-Bookshelf/书籍list`，读不到书。
      //   resolveVaultRoot：从 projectRoot 往上逐级试，谁能接住这个路径就是谁。
      const vaultRoot = (sub) => vault.resolveVaultRoot(projectRoot, sub);

      // 书架：列出所有 md（按 status 分组）
      if (action === 'books') {
        const sub = String(url.searchParams.get('dir') || '').trim();
        const root = vaultRoot(sub);
        const r = vault.readBooks(root, sub);
        if (!r.ok) { sendJson(res, 400, { ok: false, error: r.error }); return; }
        const groups = { 在读: [], 想读: [], 已读完: [] };
        const other = [];
        for (const b of r.books) {
          if (groups[b.status]) groups[b.status].push(b);
          else other.push(b);
        }
        sendJson(res, 200, {
          ok: true, root, dir: sub,
          groups,
          other,
          counts: {
            total: r.books.length,
            reading: groups['在读'].length,
            want: groups['想读'].length,
            done: groups['已读完'].length,
          },
        });
        return;
      }

      // 通用条目（概念卡 / 运动记录 / 股票池 …）：列一个目录下的所有 md
      if (action === 'notes') {
        const sub = String(url.searchParams.get('dir') || '').trim();
        const limit = Number(url.searchParams.get('limit') || 0);
        const root = vaultRoot(sub);
        const r = vault.readNotes(root, sub, { limit });
        if (!r.ok) { sendJson(res, 400, { ok: false, error: r.error }); return; }
        sendJson(res, 200, { ok: true, root, dir: sub, notes: r.notes, total: r.total });
        return;
      }

      // 读一篇笔记（正文 + frontmatter）
      if (action === 'note') {
        const rel = String(url.searchParams.get('path') || '').trim();
        const root = vaultRoot(path.dirname(rel));
        const r = vault.readNote(root, rel);
        if (!r.ok) { sendJson(res, 404, { ok: false, error: r.error }); return; }
        sendJson(res, 200, { ok: true, root, path: rel, fm: r.fm, body: r.body });
        return;
      }

      // 更新阅读进度（照 Obsidian 的字段：currentPage / status / endDate）
      if (action === 'progress' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const rel = String(body.path || '').trim();
        const page = Number(body.currentPage);
        const root = vaultRoot(path.dirname(rel));
        const note = vault.readNote(root, rel);
        if (!note.ok) { sendJson(res, 404, { ok: false, error: note.error }); return; }
        const total = Number(note.fm.totalPage) || 0;
        if (!Number.isFinite(page) || page < 0 || (total > 0 && page > total)) {
          sendJson(res, 400, { ok: false, error: '页码不对（0 ~ ' + (total || '?') + '）' });
          return;
        }
        const today = new Date().toISOString().slice(0, 10);
        const oldStatus = String(note.fm.status || '想读');
        const oldPage = Number(note.fm.currentPage) || 0;
        vault.writeFrontmatterField(root, rel, 'currentPage', page);
        if (total > 0 && page >= total) {
          vault.writeFrontmatterField(root, rel, 'status', '已读完');
          vault.writeFrontmatterField(root, rel, 'endDate', today);
        } else {
          if (oldStatus === '已读完') {
            vault.writeFrontmatterField(root, rel, 'status', page > 0 ? '在读' : '想读');
            vault.writeFrontmatterField(root, rel, 'endDate', '');
          } else if (oldStatus === '想读' && page > 0) {
            vault.writeFrontmatterField(root, rel, 'status', '在读');
          }
        }
        sendJson(res, 200, { ok: true, path: rel, currentPage: page, totalPage: total });
        // 留痕：进度改了多少、旧状态是什么，事后查得到
        actlog.append({
          scene: sc.id,
          actor: 'user',
          action: '更新阅读进度',
          target: rel,
          detail: { 页码: oldPage + ' → ' + page, 总页数: total || '?', 状态: oldStatus },
        });
        // ★ 项目信息跟着变：书库变了 ⇒ §〇 摘要 / §三 台账 自动重算。
        //   ⚠ 必须在留痕**之后**跑：派生器靠「最近一次『更新阅读进度』动的是哪本」
        //     来判定「正在读」—— 先留痕，派生器才看得到这一条。
        try { derive.deriveScene(sc.id); } catch (e) { /* 派生失败不该让更新进度失败 */ }
        return;
      }

      // 加一本书（按 Obsidian 的书笔记格式新建 md）
      if (action === 'book' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const title = String(body.title || '').trim();
        if (!title) { sendJson(res, 400, { ok: false, error: '要书名' }); return; }
        const dir = String(body.dir || '书籍list').trim();
        const rel = dir + '/' + title.replace(/[/\\]/g, '-') + '.md';
        const root = vaultRoot(dir);
        const r = vault.createBookNote(root, rel, {
          title,
          author: body.author,
          totalPage: body.totalPage,
          status: body.status,
          cover: body.cover,
        });
        if (!r.ok) { sendJson(res, 400, { ok: false, error: r.error }); return; }
        sendJson(res, 200, { ok: true, path: rel });
        actlog.append({
          scene: sc.id,
          actor: 'user',
          action: '加一本书',
          target: rel,
          detail: { 书名: title, 作者: body.author || '—', 总页数: body.totalPage || '?' },
        });
        // 书库多了一本 ⇒ §〇 摘要 / §三 台账 跟着重算
        try { derive.deriveScene(sc.id); } catch (e) { /* 派生失败不该让加书失败 */ }
        return;
      }

      sendJson(res, 404, { ok: false, error: '没有这个仓库接口：' + action });
      return;
    }

    // ── 操作留痕：这个场景里发生的每一次操作都记一笔 ────────────────
    //    人的界面操作走 POST（前端埋点）；
    //    服务端自己改的东西（进度·加书·上传·写记忆）就地留痕 ——
    //    那样记下来的才是**事实**，不靠前端自觉。
    if (p === '/api/actlog') {
      if (req.method === 'GET') {
        const scene = String(url.searchParams.get('scene') || '').trim();
        if (!scene) { sendJson(res, 400, { ok: false, error: '要哪个场景的留痕？' }); return; }
        const limit = Number(url.searchParams.get('limit') || 300);
        const entries = actlog.read(scene, { limit });
        const all = url.searchParams.get('ai') === '1'
          ? entries.concat(actlog.sessionActions(scene)).sort((a, b) => (a.at || 0) - (b.at || 0))
          : entries;
        sendJson(res, 200, {
          ok: true, scene, entries: all,
          summary: actlog.summarize(all),
          file: actlog.ledgerFile(scene),
        });
        return;
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const scene = String(body.scene || '').trim();
        if (!scene) { sendJson(res, 400, { ok: false, error: '留痕要指明场景' }); return; }
        const entry = actlog.append({
          scene,
          actor: body.actor || 'user',
          action: body.action,
          target: body.target,
          detail: body.detail,
          result: body.result,
        });
        sendJson(res, 200, { ok: true, entry });
        return;
      }
    }
    if (p === '/api/actlog/export' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || '').trim();
      if (!scene) { sendJson(res, 400, { ok: false, error: '要导出哪个场景？' }); return; }
      const r = actlog.exportMarkdown(scene);
      sendJson(res, 200, { ok: true, path: r.path, count: r.count });
      return;
    }

    // ── 上传文件：把文件传进某个角色的目录 ──────────────────────────
    //    目标：角色绑了项目目录 ⇒ 传进项目目录；没绑 ⇒ 传进它的记忆目录。
    //    权限：走同一套分档判定（它自己的地盘才能写，别的角色写就是越界）。
    if (p === '/api/upload' && req.method === 'POST') {
      const scene = String(url.searchParams.get('scene') || '').trim();
      const rawName = String(url.searchParams.get('name') || '').trim();
      const sub = String(url.searchParams.get('dir') || '').trim();
      if (!scene) { sendJson(res, 400, { ok: false, error: '要传到哪个场景？' }); return; }
      const sc = getScene(scene);
      if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      if (!rawName) { sendJson(res, 400, { ok: false, error: '要传哪个文件？' }); return; }

      const name = path.basename(rawName);            // 文件名只取最后一段（不许带路径）
      if (!name || name === '.' || name === '..') { sendJson(res, 400, { ok: false, error: '文件名不对' }); return; }
      // 子目录：只许相对路径，不许往上爬
      let subRel = '';
      if (sub) {
        const norm = path.normalize(sub).replace(/^([/\\.]+)/, '');
        if (norm.split(/[/\\]/).includes('..')) { sendJson(res, 400, { ok: false, error: '子目录不对' }); return; }
        subRel = norm;
      }

      // 目标根：项目目录优先，否则角色的记忆目录
      const projectRoot = String(sc.projectRoot || '').trim();
      const base = projectRoot
        ? path.resolve(projectRoot)
        : path.resolve(PATHS.memory, sc.id, '项目记忆');
      const dir = subRel ? path.join(base, subRel) : base;
      if (!dir.startsWith(base)) { sendJson(res, 400, { ok: false, error: '子目录不对' }); return; }

      // 权限：这个路径归不归它
      const rel = dir.startsWith(PATHS.root + path.sep) || dir === PATHS.root
        ? path.relative(PATHS.root, dir).split(path.sep).join('/')
        : dir;                                    // 工作台之外 ⇒ 用绝对路径
      const target = rel + '/' + name;
      const v = authority.check(target, scene);
      if (!v.allowed) {
        sendJson(res, 403, { ok: false, error: v.why, verdict: v });
        return;
      }

      let buf;
      try { buf = await readBodyBuf(req); } catch (e) {
        sendJson(res, 400, { ok: false, error: String(e && e.message || e) });
        return;
      }
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), buf);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: '写不进去：' + (e && e.message || e) });
        return;
      }

      // 写痕留一笔（内容只记摘要，二进制不整份进日志）
      writelog.appendApiWrite({
        path: target,
        scene,
        sceneName: sc.name,
        time: Date.now(),
        tool: 'upload',
        content: '«上传 ' + buf.length + ' 字节»',
      });

      sendJson(res, 200, {
        ok: true,
        scene,
        path: target,
        abs: path.join(dir, name),
        bytes: buf.length,
        where: projectRoot ? '项目目录' : '场景记忆目录',
      });
      actlog.append({
        scene,
        actor: 'user',
        action: '上传文件',
        target: name,
        detail: { 字节: buf.length, 去处: projectRoot ? '项目目录' : '场景记忆目录' },
      });
      return;
    }

    // ── 项目目录：把一个**真实磁盘上的文件夹**挂到这个角色上 ─────────
    //    绑了之后：
    //      · 这个角色的 AI 会话可以以它为工作目录（cwd）⇒ 让 AI 直接写代码
    //      · 文件面板能浏览它
    //      · 它登记成这个角色的地盘 ⇒ 别的角色碰它就是越界（E 档）
    if (p === '/api/scene/project') {
      if (req.method === 'GET') {
        const id = String(url.searchParams.get('id') || '').trim();
        const sc = getScene(id);
        if (!sc) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + id }); return; }
        const root = sc.projectRoot || '';
        let exists = false;
        let isDir = false;
        if (root) {
          try { isDir = fs.statSync(root).isDirectory(); exists = isDir; } catch (e) { exists = false; }
        }
        // base = 这个角色的「工作根」：绑了项目目录就是它，没绑就是它的项目记忆目录
        //   （前端用它算相对路径：上传 / 新建都落在 base 底下）
        const base = root
          ? path.resolve(root)
          : path.resolve(PATHS.memory, sc.id, '项目记忆');
        // 没绑项目目录时，base 可能还没建出来 ⇒ 先把它建上（树才有根可看）
        if (!root) { try { fs.mkdirSync(base, { recursive: true }); } catch (e) { /* 建不出来就算了 */ } }
        sendJson(res, 200, { ok: true, id, projectRoot: root, base, exists, cwd: process.cwd() });
        return;
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const id = String(body.id || '').trim();
        const file = path.join(PATHS.scenarios, id + '.json');
        const raw = readJson(file);
        if (!raw) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + id }); return; }

        const want = String(body.root || '').trim();
        if (!want) {
          // 解绑
          raw.projectRoot = '';
          writeJson(file, raw);
          authority.registerScene(id, { name: raw.name, duty: raw.duty, projectRoot: '' });
          sendJson(res, 200, { ok: true, id, projectRoot: '' });
          actlog.append({ scene: id, actor: 'user', action: '解绑项目目录', target: id });
          return;
        }
        const abs = path.resolve(want.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
        try {
          if (!fs.statSync(abs).isDirectory()) {
            sendJson(res, 400, { ok: false, error: '那不是一个目录：' + abs });
            return;
          }
        } catch (e) {
          sendJson(res, 400, { ok: false, error: '目录不存在：' + abs });
          return;
        }
        raw.projectRoot = abs;
        writeJson(file, raw);
        const reg = authority.registerScene(id, { name: raw.name, duty: raw.duty, projectRoot: abs });
        sendJson(res, 200, { ok: true, id, projectRoot: abs, territory: reg.ok });
        actlog.append({ scene: id, actor: 'user', action: '绑定项目目录', target: abs });
        return;
      }
    }

    // ── 把一条真实会话钉到场景里的某个面板 ───────────────────────
    if (p === '/api/scene/bind' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const sceneId = String(body.scene || '');
      const file = path.join(PATHS.scenarios, sceneId + '.json');
      const raw = readJson(file);
      if (!raw) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + sceneId }); return; }
      let hit = null;
      for (const p2 of raw.panels || []) {
        if (String(p2.id) === String(body.panelId)) { hit = p2; break; }
      }
      if (!hit) { sendJson(res, 404, { ok: false, error: '这个场景里没有面板：' + body.panelId }); return; }
      hit.sessionId = String(body.sessionId || '').trim();
      hit.sessionTitle = String(body.title || '').trim();
      const targets = Array.isArray(hit.pinTarget) ? hit.pinTarget.slice() : [];
      if (hit.sessionTitle && !targets.includes(hit.sessionTitle)) targets.unshift(hit.sessionTitle);
      hit.pinTarget = targets;
      writeJson(file, raw);
      sendJson(res, 200, { ok: true, panel: hit });
      return;
    }


    // ── 注入脚本本体（从 iframe 里加载） ──────────────────────────
    if (p === '/__wb/pin.js') {
      serveStatic(res, path.join(PATHS.web, 'pin.js'));
      return;
    }

    // ── 前端静态资源 ────────────────────────────────────────────
    if (p === '/' || p === '/index.html') {
      serveStatic(res, path.join(PATHS.web, 'index.html'));
      return;
    }
    if (/^\/[A-Za-z0-9_.-]+\.(js|css|svg|png|ico|woff2?)$/.test(p)) {
      const file = path.join(PATHS.web, path.basename(p));
      if (fs.existsSync(file)) { serveStatic(res, file); return; }
    }

    // ── 工作台 API ──────────────────────────────────────────────
    if (p === '/api/state') {
      const status = await probe();
      sendJson(res, 200, {
        ok: true,
        server: { host: SERVER.host, port: SERVER.port, url: `http://${SERVER.host}:${SERVER.port}` },
        engine: { base: ENGINE.base, up: status.up, status: status.status },
        panelPorts: PANEL_PORTS,
        scenes: loadScenes(),
        categories: allCategories(loadScenes()),
      });
      return;
    }

    if (p === '/api/scenes') {
      sendJson(res, 200, { ok: true, scenes: loadScenes() });
      return;
    }

    // ── 花名册状态：台账 + 留痕 + §〇 + 会话绑定，折成每个角色一行 ──
    //    注册页的「已登记」名单拿它把静态通讯录画成驾驶舱：
    //    在岗 / 上次活跃 / 未回执 / 等我回 / §〇 现状 —— 全是读现有数据，零 token 成本。
    //    引擎没认证 ⇒ 在岗一栏不判定（onDuty=null），其余照给，不让它拖垮整张名单。
    if (p === '/api/roster') {
      const scenes = loadScenes();
      const ls = dispatch.lines();
      const todos = dispatch.readTodos();

      let authed = false;
      const liveIds = new Set();
      const sessionAt = new Map();
      try {
        const ck = await getCookie();
        if (ck) {
          const listRes = await dshRpc('session/list', { _request: {} }, ck);
          if (listRes && listRes.ok) {
            authed = true;
            for (const s of flattenSessions(listRes.value)) {
              liveIds.add(s.sessionId);
              const u = Number(s.updatedAt) || Date.parse(s.updatedAt) || 0;
              if (u) sessionAt.set(s.sessionId, u);
            }
          }
        }
      } catch (e) { /* 引擎不在 / 没认证 ⇒ 在岗不判定 */ }

      const roles = scenes.map((sc) => {
        const harness = (sc.panels || []).filter((x) => x.type === 'harness');
        let onDuty = null;
        let lastSessionAt = 0;
        if (harness.length && authed) {
          const bound = harness.filter((x) => x.sessionId && liveIds.has(x.sessionId));
          onDuty = bound.length > 0;
          for (const x of bound) {
            const u = sessionAt.get(x.sessionId) || 0;
            if (u > lastSessionAt) lastSessionAt = u;
          }
        }

        // 台账的 from/to 记的是名字或 id（派单界面传名字），两个都认
        const isMine = (id) => id === sc.id || id === sc.name;
        const mineUnacked = ls.filter((l) => isMine(l.from) && l.state === '未回执');
        const waitingMe = ls.filter((l) => isMine(l.to) && l.state === '已投递');

        // 最近一次活动：留痕（人/AI 的操作）优先，会话更新时间兜底
        let lastAt = lastSessionAt;
        let lastAct = '';
        const acts = actlog.read(sc.id, { limit: 1 });
        if (acts.length) {
          const e = acts[acts.length - 1];
          lastAct = e.action + (e.target ? '：' + e.target : '');
          if (e.at > lastAt) lastAt = e.at;
        }

        // §〇 第一行有内容的（自动区永远排在最上 ⇒ 拿到的就是算出来的现状）
        let sec0Line = '';
        let sec0Over = false;
        {
          sec0Over = mem.health(sc.id).sec0 > MEMORY_SOFT_LIMIT;
          const s0 = mem.splitSections(mem.readMain(sc.id))['§〇'];
          if (s0) {
            for (const ln of s0.body.split('\n')) {
              const t = ln.trim();
              if (!t || t.startsWith('<!--')) continue;
              sec0Line = t.replace(/^[-•*]\s*/, '').slice(0, 80);
              break;
            }
          }
        }

        const myTodos = todos.filter((t) => !t.done && (t.owner === sc.id || t.owner === sc.name));

        return {
          id: sc.id, name: sc.name, icon: sc.icon, category: sc.category,
          hasPanel: harness.length > 0, onDuty,
          lastAt, lastAct,
          unacked: mineUnacked.length,
          unackedTopics: mineUnacked.slice(0, 3).map((l) => l.topic + ' → ' + l.to),
          waitingMe: waitingMe.length,
          todo: myTodos.length,
          sec0Line, sec0Over,
        };
      });

      const withPanel = roles.filter((r) => r.hasPanel);
      sendJson(res, 200, {
        ok: true, at: Date.now(), authed,
        summary: {
          total: roles.length,
          panels: withPanel.length,
          onDuty: authed ? withPanel.filter((r) => r.onDuty).length : -1,
          unacked: roles.reduce((n, r) => n + r.unacked, 0),
          waitingMe: roles.reduce((n, r) => n + r.waitingMe, 0),
        },
        roles,
      });
      return;
    }

    if (p === '/api/scene') {
      const id = url.searchParams.get('id') || '';
      const scene = getScene(id);
      if (!scene) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + id }); return; }
      sendJson(res, 200, { ok: true, scene });
      return;
    }

    if (p === '/api/engine/status') {
      const status = await probe();
      sendJson(res, 200, { ok: true, engine: { base: ENGINE.base, up: status.up, status: status.status } });
      return;
    }

    // 打开本机路径 / 本机 URL / .app（embed 面板「桌面启动」用）
    // 安全边界：只允许 http(s)://127.0.0.1|localhost，或磁盘上真实存在的绝对路径。
    if (p === '/api/open' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { body = {}; }
      const target = String(body.target || '').trim();
      if (!target) {
        sendJson(res, 400, { ok: false, error: '缺 target' });
        return;
      }
      const isLocalUrl = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?([/?#].*)?$/i.test(target);
      const isAbsPath = path.isAbsolute(target);
      if (!isLocalUrl && !isAbsPath) {
        sendJson(res, 400, { ok: false, error: '只允许本机 http(s) 地址或绝对路径' });
        return;
      }
      if (isAbsPath) {
        let st = null;
        try { st = fs.statSync(target); } catch (e) { st = null; }
        if (!st) {
          sendJson(res, 404, { ok: false, error: '路径不存在：' + target });
          return;
        }
      }
      try {
        const { promisify } = await import('node:util');
        const cp = await import('node:child_process');
        const run = promisify(cp.execFile);
        // macOS `open`：URL 直接开浏览器；.app / 文件交给 LaunchServices
        await run('open', [target], { timeout: 15000 });
        sendJson(res, 200, { ok: true, target });
      } catch (e) {
        const msg = String((e && e.stderr) || (e && e.message) || e);
        sendJson(res, 500, { ok: false, error: 'open 失败：' + msg.slice(0, 300) });
      }
      return;
    }

    // 引擎连接：把启动 token 换成签名 cookie，塞给浏览器
    if (p === '/api/engine/link') {
      let token = url.searchParams.get('token') || '';
      if (!token) token = await serverToken();
      if (!token) {
        sendJson(res, 400, { ok: false, error: '没有 token。贴一个，或给服务端设 DSH_TOKEN' });
        return;
      }
      const cookies = await exchangeToken(token);
      if (!cookies) {
        sendJson(res, 400, { ok: false, error: 'token 无效或引擎没在跑' });
        return;
      }
      const list = Array.isArray(cookies) ? cookies : [cookies];
      rememberCookie(list.map((c) => c.split(';')[0]).join('; '));
      sendJson(res, 200, { ok: true, linked: true }, {
        'set-cookie': list.map((c) => c.split(';')[0] + '; Path=/; SameSite=Lax'),
      });
      return;
    }

    // ── 自检（界面上的「自检」按钮调它）─────────────────────────
    if (p === '/api/doctor') {
      // ?scene=xxx ⇒ 只查这个场景（场景详情「体检」面板）；不带 = 全局自检
      const sceneQ = (url.searchParams.get('scene') || '').trim();
      const report = await doctor.doctor(sceneQ ? { scene: sceneQ } : {});
      sendJson(res, 200, { ok: report.ok, report });
      return;
    }

    // ── 注册：登记一个新角色（= 建一个场景 + 它的记忆骨架）──────────
    if (p === '/api/scenes/create' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const name = String(body.name || '').trim();
      if (!name) { sendJson(res, 400, { ok: false, error: '要名字' }); return; }
      // id：英文/数字/短横；中文名给个拼音式的兜底（用时间戳）
      let id = String(body.id || name).trim()
        .replace(/[^A-Za-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
      if (!id) {
        // 中文名做不出好 id ⇒ 给个连号的（role1 / role2 …），比时间戳好认
        let n = 1;
        while (fs.existsSync(path.join(PATHS.scenarios, 'role' + n + '.json'))) n++;
        id = 'role' + n;
      }
      if (fs.existsSync(path.join(PATHS.scenarios, id + '.json'))) {
        sendJson(res, 409, { ok: false, error: '已经有叫「' + id + '」的场景了' });
        return;
      }
      const sc = {
        id,
        name,
        icon: String(body.icon || '●'),
        category: String(body.category || '其它'),
        duty: String(body.duty || ''),
        description: String(body.duty || ''),
        skills: Array.isArray(body.skills) ? body.skills.map(String) : [],
        cols: 4,
        panels: [
          { id: id + '-id', title: '身份卡', sub: '每场读的那张卡', type: 'identity', col: 1, row: 1, w: 1, h: 5 },
          { id: id + '-mem', title: '项目信息', sub: '§〇 开场先读', type: 'memory', col: 2, row: 1, w: 1, h: 5 },
          { id: id + '-idx', title: '索引', sub: '场景索引 · 资产索引', type: 'indexmap', col: 3, row: 1, w: 1, h: 3 },
          { id: id + '-health', title: '体检', sub: '这个场景的', type: 'health', col: 3, row: 4, w: 1, h: 2 },
          { id: id + '-chat', title: 'AI·' + name, sub: '常驻会话', type: 'harness', col: 4, row: 1, w: 1, h: 5, expand: true, sessionTitle: '', sessionId: '', pinTarget: [name] },
        ],
      };
      writeJson(path.join(PATHS.scenarios, id + '.json'), sc);
      mem.scaffold(id, { name, duty: sc.duty, skills: sc.skills });
      // ⚠ 同时登记进地盘表 —— 不登记的话，它的记忆目录算「未登记」，
      //   按规矩是 C 档 ⇒ 它连自己的记忆都写不了（闸会拦）。
      const reg = authority.registerScene(id, { name, duty: sc.duty });
      sendJson(res, 200, { ok: true, id, scene: sc, created: true, territory: reg.ok });
      return;
    }

    // ── 删除一个场景（角色） ───────────────────────────────────────
    //    删的东西：场景配置 + 它的记忆目录 + 地盘表里的登记
    //              + 它在待办板上自己的那些行 + 把它的常驻会话归档
    //    不删的：台账/写痕/回执（那是历史，不是它的私产）
    if (p === '/api/scenes/delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = String(body.id || '').trim();
      if (!id) { sendJson(res, 400, { ok: false, error: '要删哪个场景？' }); return; }
      const file = path.join(PATHS.scenarios, id + '.json');
      const raw = readJson(file);
      if (!raw) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + id }); return; }
      const name = raw.name || id;

      // 规则负责人不能删 —— 删了 A/C 档就没人能改了
      const terr = authority.loadTerritory();
      if (terr.ruleOwner === id || terr.ruleOwner === name) {
        sendJson(res, 409, {
          ok: false,
          error: '「' + name + '」是规则负责人（' + terr.ruleOwner + '）—— 删了它，A/C 档（规矩与工具）就没人能改了。要删的话，先把 territory.json 里的 ruleOwner 改成别人。',
        });
        return;
      }

      const report = { ok: true, id, name, files: 0, todoRows: 0, sessions: [], warnings: [] };

      // ① 待办板上归它自己的行（@归属 是它）—— 不删会变成指向空角色的死引用
      const board = path.join(PATHS.memory, '_共享记忆', '_待办.md');
      if (fs.existsSync(board)) {
        const lines = fs.readFileSync(board, 'utf8').split('\n');
        const kept = lines.filter((l) => {
          const at = l.match(/@\s*(\S+)\s*$/);
          if (!at) return true;
          const owner = authority.resolveSceneId(at[1]);
          return !(owner && owner === id);
        });
        const gone = lines.length - kept.length;
        if (gone > 0) {
          fs.writeFileSync(board, kept.join('\n'), 'utf8');
          report.todoRows = gone;
        }
      }

      // ② 它的常驻会话：归档（引擎没有删除接口 ⇒ 归档是最接近的「收起来」）
      const sessions = (raw.panels || []).filter((x) => x.type === 'harness' && x.sessionId).map((x) => x.sessionId);
      const cookie = cookieOf(req);
      for (const sid of sessions) {
        try {
          const r = await rpc('workspace/archiveSession', { request: { sessionId: sid } }, cookie);
          if (r.ok) report.sessions.push(sid);
          else report.warnings.push('会话 ' + sid + ' 没归档成功（可以手动在 DSH 侧栏删）');
        } catch (e) {
          report.warnings.push('会话 ' + sid + ' 没归档成功（可以手动在 DSH 侧栏删）');
        }
      }

      // ③ 记忆目录 + 场景配置 ⇒ **移到回收站**（不是真删）
      //    删角色是有后果的动作（一个角色的记忆可能攒了很久）⇒ 给一条后悔路。
      //    回收站在 data/trash/<id>-<时间戳>/，手动拷回去就能还原。
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const trash = path.join(PATHS.data, 'trash', id + '-' + stamp);
      fs.mkdirSync(path.join(trash, 'scenarios'), { recursive: true });
      fs.mkdirSync(path.join(trash, 'memory'), { recursive: true });

      const memDir = path.join(PATHS.memory, id);
      if (fs.existsSync(memDir)) {
        const count = fs.readdirSync(memDir, { recursive: true }).filter((f) => {
          try { return fs.statSync(path.join(memDir, f)).isFile(); } catch (e) { return false; }
        }).length;
        fs.renameSync(memDir, path.join(trash, 'memory', id));
        report.files = count;
      }
      fs.renameSync(file, path.join(trash, 'scenarios', id + '.json'));
      report.trash = path.relative(PATHS.root, trash);

      // ④ 地盘表里摘掉它
      authority.unregisterScene(id);

      sendJson(res, 200, report);
      return;
    }

    // ── 仪表盘：五套机制的状态汇总 + 现在该做什么 ─────────────────
    if (p === '/api/dashboard') {
      let sessionIds = [];
      try {
        const lr = await rpc('session/list', { _request: {} }, cookieOf(req));
        if (lr.ok && lr.value) sessionIds = (lr.value.items || []).map((i) => i.sessionId);
      } catch (e) { /* 量不到就跳过这项体检 */ }
      const d = await dashboard.collect({ sessionIds });
      sendJson(res, 200, { ok: true, dashboard: d, oneLine: dashboard.oneLine(d) });
      return;
    }

    // ── 受闸的写接口：改任何东西之前先过权限判定 ──────────────────
    //    （核心逻辑在 lib/writeapi.mjs —— 自测也调它，不用绕 HTTP）
    if (p === '/api/write' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const r = writeapi.doWrite(body, { sessions: sceneSessions() });
      sendJson(res, r.status, r.body);
      return;
    }

    // ── 写入权 ────────────────────────────────────────────────────
    if (p === '/api/writes/claim' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const r = writeapi.doClaim(body);
      sendJson(res, r.status, r.body);
      return;
    }

    // ── 写痕与撞车（会话日志 + 受闸写接口，合起来看） ──────────────
    //    ⚠ 界面上的「写痕」面板调的就是这个；缺了它那一段会永远空白。
    if (p === '/api/writes' && req.method === 'GET') {
      const now = Date.now();
      const claims = Object.entries(writelog.loadClaims()).map(([path, c]) => ({
        path,
        scene: c.scene || '',
        at: c.at || 0,
        expires: c.expires || 0,
        expired: !!(c.expires && now > c.expires),
      }));
      sendJson(res, 200, {
        ok: true,
        history: writelog.buildHistory({ sessions: sceneSessions() }),
        claims,
      });
      return;
    }

    // ── 修改权分档：地盘表 / 路径判定 / 越界审计 ──────────────────
    if (p === '/api/authority' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        tiers: authority.TIERS,
        territory: authority.loadTerritory(),
      });
      return;
    }
    // 一行式判定（给 AI 用：改之前先问一句「这个我能动吗」）
    if (p === '/api/authority/check' && req.method === 'GET') {
      const v = authority.check(url.searchParams.get('path') || '', url.searchParams.get('scene') || '');
      const one = (v.allowed ? '✓ 允许' : '✗ 拒绝') + '　[' + v.tier + ' 档]　' + v.path + '　归属：'
        + (v.owner || '—') + '　' + v.why;
      sendJson(res, 200, { ok: true, verdict: v, one });
      return;
    }
    if (p === '/api/authority/check' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const v = authority.check(body.path || '', body.scene || '', {
        content: body.content || '',
        oldString: body.oldString || '',
      });
      sendJson(res, 200, { ok: true, verdict: v });
      return;
    }
    if (p === '/api/authority/audit') {
      const report = authority.audit({ sessions: sceneSessions() });
      sendJson(res, 200, { ok: true, report });
      return;
    }

    // ── 负载闸：★ 判据只写一处，调用方只认 canDispatch ────────────
    if (p === '/api/loadgate') {
      const fast = url.searchParams.get('fast') === '1';
      const g = await loadGate.gate(fast ? { samples: 1, intervalMs: 200 } : {});
      sendJson(res, 200, { ok: true, gate: g });
      return;
    }

    // ── GPU 优先：三类活分流 ──────────────────────────────────────
    if (p === '/api/gpu' && req.method === 'GET') {
      const probe = await gpu.probeGpu(url.searchParams.get('force') === '1');
      sendJson(res, 200, { ok: true, probe, kinds: gpu.ALL_KINDS });
      return;
    }
    if (p === '/api/gpu/verdict' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const probe = await gpu.probeGpu();
      const kind = body.kind || gpu.classifyTask(body.task || '').kind;
      const verdict = gpu.shouldUseGpu(kind, probe);
      sendJson(res, 200, {
        ok: true, verdict,
        probe,
        acceptance: gpu.acceptanceCheck(body.report || {}),
      });
      return;
    }

    // ── 派单机制 ──────────────────────────────────────────────────
    if (p === '/api/dispatch' && req.method === 'GET') {
      const scene = url.searchParams.get('scene') || '';
      // 自动销账在 dispatch.lines() 里统一做（各处口径一致）
      sendJson(res, 200, { ok: true, ...dispatch.openLines(scene), board: dispatch.readBoard() });
      return;
    }

    if (p === '/api/dispatch' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const gate = await loadGate.gate();

      // ★ 负载闸卡住「真唤醒」：机器接不了活就不许叫醒别的会话
      if (gate.verdict !== 'ok' && body.kind !== '公告') {
        sendJson(res, 409, {
          ok: false,
          error: '负载闸：' + gate.text + '（' + gate.reason + '）—— 现在不派活，先等机器缓过来',
          gate,
        });
        return;
      }

      const result = await dispatch.dispatch(body, {
        deliver: (rec) => deliverDispatch(rec, cookieOf(req)),
      });
      sendJson(res, result.ok ? 200 : 400, { ...result, gate });
      return;
    }

    if (p === '/api/dispatch/ack' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const r = dispatch.recordAck(body.hash, body);
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }

    if (p === '/api/dispatch/close' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const r = dispatch.closeLine(body.hash, body.from);
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }

    if (p === '/api/dispatch/triage') {
      const scene = url.searchParams.get('scene') || '';
      // 引擎里真实存在的会话 id（用来查「绑的会话没了」）
      let sessionIds = [];
      try {
        const lr = await rpc('session/list', { _request: {} }, cookieOf(req));
        if (lr.ok && lr.value) sessionIds = (lr.value.items || []).map((i) => i.sessionId);
      } catch (e) { /* 量不到就跳过这项体检 */ }
      const report = triage.scan({ scenes: loadScenes(), sessionIds });
      sendJson(res, 200, { ok: true, triage: report, legacy: dispatch.triage(scene) });
      return;
    }

    // 分诊：「我自己做」⇒ 台账落一行
    if (p === '/api/dispatch/claim' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const rec = triage.claimIt(String(body.scene || ''), String(body.text || ''), body.note || '');
      sendJson(res, 200, { ok: true, rec });
      return;
    }

    // ── 待办板（分诊用） ──────────────────────────────────────────
    if (p === '/api/todo' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, todos: dispatch.readTodos() });
      return;
    }
    if (p === '/api/todo' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const r = todoWrite(body);
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }

    // 建会话（并可顺手绑定到场景的三字段）—— 仪表盘上的「建会话并绑定」
    if (p === '/api/sessions/create' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const title = String(body.title || '').trim();
      const sceneId = String(body.scene || '').trim();
      if (!title) { sendJson(res, 400, { ok: false, error: '要有标题' }); return; }
      const cookie = cookieOf(req);
      if (!cookie) { sendJson(res, 401, { ok: false, error: '引擎未认证' }); return; }

      // 工作目录 = 工作台根目录（否则写回执要提权 ⇒ 闭环会断）
      const cwd = path.resolve(String(body.cwd || PATHS.root));
      const ws = findWorkspace(cwd);
      const created = await rpc('session/create', { request: ws ? { workspaceId: ws.workspaceId } : { cwd } }, cookie);
      if (!created.ok || !created.value || !created.value.sessionId) {
        sendJson(res, 400, { ok: false, error: '建会话失败：' + (created.error ? created.error.message : created.status) });
        return;
      }
      const sessionId = created.value.sessionId;
      await rpc('session/rename', { request: { sessionId, title } }, cookie);

      // 写回场景 json 的三字段
      let bound = null;
      if (sceneId) {
        const file = path.join(PATHS.scenarios, sceneId + '.json');
        const raw = readJson(file);
        if (raw) {
          const panel = (raw.panels || []).find((p2) => p2.type === 'harness'
            && (!body.panel || p2.id === body.panel));
          if (panel) {
            panel.sessionId = sessionId;
            panel.sessionTitle = title;
            const targets = Array.isArray(panel.pinTarget) ? panel.pinTarget.slice() : [];
            if (!targets.includes(title)) targets.unshift(title);
            panel.pinTarget = targets;
            writeJson(file, raw);
            bound = panel.id;
          }
        }
      }
      sendJson(res, 200, { ok: true, sessionId, title, bound, cwd });
      return;
    }

    // ── AI 自动总结：收素材 → 派给场景常驻 AI → 让它重写 §〇 当前交接 ──
    if (p === '/api/scene/ai-refresh' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      await handleSceneAiRefresh(req, res, body);
      return;
    }
    // ── AI 自动整理目录：收素材 → 派给场景常驻 AI → 归类归档 ──────
    if (p === '/api/scene/ai-tidy' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      await handleSceneAiTidy(req, res, body);
      return;
    }
    // ── 每周复盘：收一周留痕 → 派给「自我复盘」AI 写周报（launchd 周日 19:00）──
    if (p === '/api/review/weekly' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      await handleWeeklyReview(req, res, body);
      return;
    }
    // ── 周报列表（「周报日历」面板）：只读，不需要引擎 cookie ──────────
    if (p === '/api/review/reports' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, rows: weeklyReportRows() });
      return;
    }
    // ── AI 自动总结的开关（「自动」按钮读写它） ──────────────────
    if (p === '/api/ai-auto' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, enabled: aiAutoState() });
      return;
    }
    if (p === '/api/ai-auto' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      sendJson(res, 200, { ok: true, enabled: aiAutoSetEnabled(body.enabled) });
      return;
    }

    // 会话列表（走引擎的 session/list，不读磁盘）
    if (p === '/api/sessions') {
      const out = await rpc('session/list', { _request: {} }, cookieOf(req));
      if (out.status === 401) {
        sendJson(res, 401, { ok: false, error: '引擎未认证', needAuth: true });
        return;
      }
      const value = out.json && out.json.result && out.json.result.value;
      sendJson(res, 200, { ok: true, sessions: normalizeSessions(value) });
      return;
    }

    // 通用 RPC 通道：建会话 / 改名 / 归档 / 发消息 …
    if (p === '/api/rpc' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const method = String(body.method || '');
      const args = body.args ?? {};
      if (!method) { sendJson(res, 400, { ok: false, error: '缺 method' }); return; }
      // 建会话必须给工作目录（否则落进「未分组」）；界面上没指定就用工作台自己的工作区
      if (method === 'session/create') {
        const req0 = (args && args.request) || {};
        if (!req0.workspaceId && !req0.cwd) {
          const def = path.join(PATHS.root, '工作区');
          fs.mkdirSync(def, { recursive: true });
          args.request = Object.assign({}, req0, { cwd: def });
        }
      }
      await engineRpc(res, method, args, cookieOf(req));
      return;
    }

    // ── 记忆：项目信息.md（分节）+ 身份卡 ─────────────────────────
    if (p === '/api/memory' && req.method === 'GET') {
      const scene = url.searchParams.get('scene') || '';
      if (url.searchParams.get('all') === '1') {
        sendJson(res, 200, { ok: true, main: mem.readMain(scene), card: mem.readCard(scene), health: mem.health(scene) });
        return;
      }
      sendJson(res, 200, { ok: true, main: mem.readMain(scene), card: mem.readCard(scene), health: mem.health(scene) });
      return;
    }
    if (p === '/api/memory' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (body.section) {
        const r = mem.writeSection(body.scene, body.section, body.text);
        sendJson(res, 200, { ok: true, ...r, health: mem.health(body.scene) });
        actlog.append({ scene: body.scene, actor: 'user', action: '写记忆', target: body.section });
        return;
      }
      if (body.card) {
        fs.mkdirSync(mem.sceneDir(body.scene), { recursive: true });
        fs.writeFileSync(mem.cardPath(body.scene), String(body.text || ''), 'utf8');
        sendJson(res, 200, { ok: true, health: mem.health(body.scene) });
        actlog.append({ scene: body.scene, actor: 'user', action: '写身份卡', target: body.scene });
        return;
      }
      sendJson(res, 400, { ok: false, error: '要写哪一节？（section）或写身份卡（card）' });
      return;
    }
    if (p === '/api/memory/handoff' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const r = mem.writeHandoff(body.scene, body.text);
      sendJson(res, 200, { ok: true, ...r, health: mem.health(body.scene) });
      return;
    }
    if (p === '/api/memory/scaffold' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      sendJson(res, 200, { ok: true, ...mem.scaffold(body.scene, { name: body.name, duty: body.duty }) });
      return;
    }

    // ── 便签（场景自己的 项目记忆/ 下；不是共享层）─────────────────
    if (p === '/api/scratch' && req.method === 'GET') {
      const scene = String(url.searchParams.get('scene') || '');
      const dir = String(url.searchParams.get('dir') || '项目记忆');
      const file = String(url.searchParams.get('file') || '便签.md');
      sendJson(res, 200, { ok: true, text: readScratch(scene, dir, file) });
      return;
    }
    if (p === '/api/scratch' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || '');
      const dir = String(body.dir || '项目记忆');
      const file = String(body.file || '便签.md');
      const abs = path.join(PATHS.memory, scene, dir, file);
      if (!abs.startsWith(path.join(PATHS.memory, scene))) {
        sendJson(res, 403, { ok: false, error: '只能写自己场景的目录' });
        return;
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, String(body.text || ''), 'utf8');
      sendJson(res, 200, { ok: true });
      actlog.append({ scene, actor: 'user', action: '写便签', target: dir + '/' + file });
      return;
    }

    // ── 想法库（零散想法场景的分页表格）──────────────────────────
    if (p === '/api/ideas/list' && req.method === 'GET') {
      const scene = url.searchParams.get('scene') || 'ideas';
      const opts = {
        page: url.searchParams.get('page'),
        size: url.searchParams.get('size'),
        q: url.searchParams.get('q'),
        status: url.searchParams.get('status'),
      };
      // ?format=md ⇒ 当前筛选全量 Markdown 表（贴到别处用）；仍走 JSON，方便前端复制
      if (String(url.searchParams.get('format') || '').toLowerCase() === 'md') {
        const markdown = ideas.toMarkdown(scene, opts);
        const total = ideas.list(scene, { ...opts, page: 1, size: 1 }).total;
        sendJson(res, 200, { ok: true, format: 'md', markdown, total, count: total });
        return;
      }
      sendJson(res, 200, { ok: true, ...ideas.list(scene, opts) });
      return;
    }
    // 写进场景记忆目录的「想法库导出.md」（跟操作留痕导出同口径）
    if (p === '/api/ideas/export' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || 'ideas').trim();
      if (!getScene(scene)) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      const r = ideas.exportMarkdown(scene, { q: body.q, status: body.status });
      actlog.append({
        scene, actor: 'user', action: '导出想法',
        target: r.rel, detail: '共 ' + r.count + ' 条',
      });
      sendJson(res, 200, { ok: true, path: r.path, rel: r.rel, count: r.count, markdown: r.markdown });
      return;
    }
    if (p === '/api/ideas/add' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || 'ideas');
      if (!getScene(scene)) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      const r = ideas.add(scene, body.text, body.tags);
      if (r.ok) {
        actlog.append({ scene, actor: 'user', action: '记想法', target: '#' + r.row.id, detail: String(r.row.text).slice(0, 80) });
      }
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    if (p === '/api/ideas/update' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || 'ideas');
      if (!getScene(scene)) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      const r = ideas.update(scene, body.id, body);
      if (r.ok) actlog.append({ scene, actor: 'user', action: '改想法', target: '#' + r.row.id });
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    // AI 回填建议走这儿（actor = ai）；人手动补写传 actor:'user'
    if (p === '/api/ideas/advice' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || 'ideas');
      if (!getScene(scene)) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      const r = ideas.setAdvice(scene, body.id, body.advice);
      if (r.ok) {
        actlog.append({
          scene, actor: body.actor === 'user' ? 'user' : 'ai',
          action: body.actor === 'user' ? '补建议' : 'AI建议',
          target: '#' + r.row.id, detail: String(r.row.advice).slice(0, 80),
        });
      }
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    // 接着聊的对话轮次：场景 AI 每答完一轮记一条（只追加，不改旧轮次）
    if (p === '/api/ideas/round' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || 'ideas');
      if (!getScene(scene)) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      const r = ideas.appendRound(scene, body.id, { user: body.user, ai: body.ai });
      if (r.ok) {
        actlog.append({
          scene, actor: body.actor === 'user' ? 'user' : 'ai',
          action: '记对话', target: '#' + r.row.id + ' 第' + r.n + '轮',
          detail: String(body.user || body.ai || '').slice(0, 80),
        });
      }
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    if (p === '/api/ideas/ask' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      await handleIdeaAsk(req, res, body);
      return;
    }
    if (p === '/api/ideas/delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const scene = String(body.scene || 'ideas');
      if (!getScene(scene)) { sendJson(res, 404, { ok: false, error: '没有这个场景：' + scene }); return; }
      const r = ideas.remove(scene, body.id);
      if (r.ok) {
        actlog.append({ scene, actor: 'user', action: '删想法', target: '#' + r.removed.id, detail: '进回收站 ' + r.trash });
      }
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }

    // ── 评分卡（找对象标准场景：每相处一个人开一张卡逐条打分）────────
    if (p === '/api/partner/scores' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        rows: scores.list(),
        hard: scores.getHardItems(),
        bonus: scores.BONUS_ITEMS,
        verdicts: scores.VERDICTS,
      });
      return;
    }
    if (p === '/api/partner/scores/add' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!getScene('partner')) { sendJson(res, 404, { ok: false, error: '没有这个场景：partner' }); return; }
      const r = scores.add(body.name);
      if (r.ok) actlog.append({ scene: 'partner', actor: 'user', action: '开评分卡', target: '#' + r.row.id + ' ' + r.row.name });
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    if (p === '/api/partner/scores/update' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!getScene('partner')) { sendJson(res, 404, { ok: false, error: '没有这个场景：partner' }); return; }
      const r = scores.update(body.id, body);
      if (r.ok) {
        const bits = [];
        if (body.verdict != null) bits.push('结论 ' + (body.verdict || '清空'));
        if (body.job != null) bits.push('职业');
        if (body.channel != null) bits.push('渠道');
        if (body.info != null) {
          const ks = Object.keys(body.info).filter((k) => scores.INFO_ITEMS[k] != null);
          bits.push('基本信息(' + ks.map((k) => scores.INFO_ITEMS[k]).join('/') + ')');
        }
        if (body.name != null) bits.push('称呼');
        actlog.append({
          scene: 'partner', actor: 'user', action: '改评分卡',
          target: '#' + r.row.id + ' ' + r.row.name,
          detail: bits.join('·') || '改字段',
        });
      }
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    if (p === '/api/partner/scores/score' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!getScene('partner')) { sendJson(res, 404, { ok: false, error: '没有这个场景：partner' }); return; }
      const r = scores.score(body.id, body.kind, body.key, body.value, body.note);
      if (r.ok) {
        if (body.kind === 'rule') {
          actlog.append({
            scene: 'partner', actor: body.actor === 'ai' ? 'ai' : 'user', action: '改标准',
            target: body.key, detail: String(body.value || '').slice(0, 80),
          });
        } else {
          actlog.append({
            scene: 'partner', actor: body.actor === 'ai' ? 'ai' : 'user', action: '打分',
            target: '#' + r.row.id + ' ' + r.row.name, detail: body.kind + '·' + body.key + '=' + body.value,
          });
        }
      }
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    if (p === '/api/partner/scores/delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!getScene('partner')) { sendJson(res, 404, { ok: false, error: '没有这个场景：partner' }); return; }
      const r = scores.remove(body.id);
      if (r.ok) actlog.append({ scene: 'partner', actor: 'user', action: '删评分卡', target: '#' + r.removed.id + ' ' + r.removed.name, detail: '进回收站 ' + r.trash });
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }

    // ── 在 iTerm2 里打开会话目录（「终端」按钮的真身）──────────────
    // 网页里的 xterm 终端再怎么调也不是 iTerm2 —— 主人要的是自己那套真终端。
    // 浏览器进程起不了本地 GUI 应用 ⇒ 客户端只把 sessionId 递过来，这里替它拉起 iTerm2。
    //
    // cwd 从哪来：session 作用域的客户端快照里没有 cwd 字段（实测 dsh-client-ui-session
    // 里压根没这个词）⇒ 客户端只发 sessionId。两级反查：
    //   ① projcache（~/.dsh/storages/session_projcache/sessions/<sid>.json）的
    //      record.identity.cwd —— 引擎建会话时落的**每会话真值**，优先级最高；
    //      工作台 API 建的场景会话（cwd=projectRoot）只在这里有，workspace 表不登记它们
    //   ② workspace.json 的 workspaces 表反查 —— 只兜界面建的会话（引擎建会话时
    //      cwd = workspace.path，源码为证：const cwd = workspace?.path ?? request.cwd ?? defaultCwd）
    if (p === '/api/terminal/iterm' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const sessionId = String(body.sessionId || '').trim();

      /** sessionId → 该会话的 cwd；查不到（或读不到缓存）给 null。 */
      const cwdOfSession = (sid) => {
        if (!sid || !/^[\w.-]+$/.test(sid)) return null; // sid 进文件路径，先挡一把
        const dsh = process.env.DSH_HOME || path.join(process.env.HOME || '', '.dsh');
        // ① projcache：每会话一份 record，identity.cwd 是引擎记下的真 cwd
        try {
          const rec = JSON.parse(fs.readFileSync(
            path.join(dsh, 'storages', 'session_projcache', 'sessions', sid + '.json'), 'utf8'));
          const cwd = String((rec.record && rec.record.identity && rec.record.identity.cwd) || '').trim();
          if (cwd) return cwd;
        } catch (e) { /* 没这份缓存 ⇒ 落到 workspace 表 */ }
        // ② workspace 表反查（旧链路保留兜底）
        try {
          const tbl = (JSON.parse(fs.readFileSync(path.join(dsh, 'storages', 'workspace.json'), 'utf8')) || {}).tables || {};
          for (const v of Object.values(tbl.workspaces || {})) {
            if (Array.isArray(v.sessionIds) && v.sessionIds.indexOf(sid) >= 0) {
              return String(v.path || '').trim() || null;
            }
          }
        } catch (e) { /* 读不到表 ⇒ 当作查不到 */ }
        return null;
      };

      // 优先级：显式 cwd（兜底/调试用）> sessionId 反查 > 空（只开窗口落在家目录）
      let cwd = String(body.cwd || '').trim() || cwdOfSession(sessionId) || '';
      if (cwd) {
        let st = null;
        try { st = fs.statSync(cwd); } catch (e) { /* 目录不存在 */ }
        if (!st || !st.isDirectory()) {
          sendJson(res, 400, { ok: false, error: '这个目录不存在：' + cwd });
          return;
        }
      }
      // 两层转义：shell 单引号包路径（' → '\''），AppleScript 字符串再转 \ 和 "
      const shellCmd = cwd ? "cd '" + cwd.replace(/'/g, "'\\''") + "'" : '';
      const asText = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = cwd
        ? 'tell application id "com.googlecode.iterm2"\n'
          + '  activate\n'
          + '  set w to create window with default profile\n'
          + '  tell current session of w\n'
          + '    write text "' + asText + '"\n'
          + '  end tell\n'
          + 'end tell'
        : 'tell application id "com.googlecode.iterm2"\n'
          + '  activate\n'
          + '  create window with default profile\n'
          + 'end tell';
      try {
        const { promisify } = await import('node:util');
        const cp = await import('node:child_process');
        const run = promisify(cp.execFile);
        const { stdout } = await run('osascript', ['-e', script], { timeout: 15000 });
        sendJson(res, 200, { ok: true, cwd, stdout: String(stdout || '').trim() });
      } catch (e) {
        const msg = String((e && e.stderr) || (e && e.message) || e);
        sendJson(res, 500, { ok: false, error: 'iTerm2 没拉起来：' + msg.slice(0, 300) });
      }
      return;
    }

    // ── 宪法（AGENTS）与索引 ─────────────────────────────────────
    if (p === '/api/constitution') {
      sendJson(res, 200, { ok: true, text: readShared(mem.AGENTS_FILE), path: mem.sharedPath(mem.AGENTS_FILE) });
      return;
    }
    if (p === '/api/index' && req.method === 'GET') {
      const rows = buildIndexRows();
      writeIndexFile(rows);
      // ?scene= ⇒ 场景详情页的索引面板只要：本场景那行 + 本场景的资产 + 共享资产。
      //   全量表照常落盘（AI 读的索引.md 不受影响），只滤接口返回。
      //   场景 id 不存在 ⇒ 退回全量（别让面板白屏）。
      const sceneQ = (url.searchParams.get('scene') || '').trim();
      const shown = (sceneQ && getScene(sceneQ))
        ? rows.filter((r) => r.kind === '共享' || r.key === sceneQ || r.key.startsWith(sceneQ + '/'))
        : rows;
      sendJson(res, 200, { ok: true, text: readShared(mem.INDEX_FILE), rows: shown });
      return;
    }
    if (p === '/api/index' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      fs.mkdirSync(mem.sharedPath(), { recursive: true });
      fs.writeFileSync(mem.sharedPath(mem.INDEX_FILE), String(body.text || ''), 'utf8');
      sendJson(res, 200, { ok: true });
      return;
    }

    send(res, 404, '没有这个接口：' + p);
  } catch (err) {
    sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
  }
}

ensureDirs();

/* ── 面板端口池：每个 AI 面板一个独立 origin ──────────────────────
 * 为什么：引擎只用一个 localStorage 键记住「上次会话」，不区分面板。
 * 共用 origin ⇒ 两个面板互抢（实感：左右两个窗口变成同一条会话）。
 * 一板一端口 ⇒ 一板一 localStorage ⇒ 天然隔离。
 */
export const PANEL_PORTS = [];
const panelServers = [];
{
  const base = PANEL_PORT.base || (SERVER.port + 1);
  for (let i = 0; i < PANEL_PORT.count; i++) {
    const port = base + i;
    PANEL_PORTS.push(port);
    const ps = http.createServer(panelHandler);
    panelServers.push(ps);
  }
}

let panelsWired = false;
/**
 * 面板端口逐个监听（失败的不影响主服务）。
 * 独立运行时自动调用；被 DSH 插件装载时由插件调用。
 * ⚠ 可以重复调用：端口没在听就再听一次（插件被停用/启用时要用）。
 */
export function startPanelServers() {
  panelServers.forEach((ps, i) => {
    if (!panelsWired) {
      panelsWired = true;
      // 面板端口的 WebSocket 也要代理（引擎的 /api/remote.mux 走这条）
      //
      // ⚠⚠ 这里**必须**像 HTTP 那条路一样把 /engine 前缀摘掉：
      //   面板里的引擎界面，它的 base 是 /engine/，所以 WebSocket 会连
      //   /engine/api/remote.mux。引擎只认 /api/remote.mux ⇒ 不摘前缀就 404
      //   ⇒ 客户端的实时通道连不上（控制台刷「connection lost, retry #N」）
      //   ⇒ 它压根不去拉会话列表 ⇒ 面板里显示的是空白会话，不是我们钉的那条。
      ps.on('upgrade', (req, socket, head) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/__wb/pin.js') { socket.destroy(); return; }
        let p = u.pathname;
        if (p === '/engine' || p.startsWith('/engine/')) p = p.slice('/engine'.length) || '/';
        req.url = p + u.search;
        proxyUpgrade(req, socket, head);
      });
      ps.on('error', (err) => {
        console.warn('  ⚠ 面板端口 ' + PANEL_PORTS[i] + ' 起不来：' + err.message);
      });
    }
    if (ps.listening) return;
    ps.listen(PANEL_PORTS[i], SERVER.host);
    // 记一笔：这些端口是我们自己的（体检要分清「被谁占」）
    panelPorts.markOwned(PANEL_PORTS[i]);
  });
  return PANEL_PORTS.slice();
}

// 启动时把索引生成一份（AI 第一次开场就能看）
try { writeIndexFile(buildIndexRows()); } catch (e) { /* ignore */ }

/* ── 独立运行（node server.mjs）：自己监听 ─────────────────────────
 * 被 DSH 插件装载时**不**监听 —— 那一路走引擎自己的 webServer。
 */
const isMain = Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const server = http.createServer(handleRequest);

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/engine/') || url.pathname.startsWith('/api/')) {
      // ⚠ 同样要摘掉 /engine 前缀（理由见面板端口那段注释）
      const p = url.pathname.startsWith('/engine/') ? url.pathname.slice('/engine'.length) || '/' : url.pathname;
      req.url = p + url.search;
      proxyUpgrade(req, socket, head);
      return;
    }
    socket.destroy();
  });

  startPanelServers();

  server.listen(SERVER.port, SERVER.host, async () => {
    const status = await probe();
    const base = `http://${SERVER.host}:${SERVER.port}`;
    console.log('');
    console.log('  ┌─────────────────────────────────────────────┐');
    console.log('  │  我的工作台                                  │');
    console.log('  └─────────────────────────────────────────────┘');
    console.log('  界面：   ' + base);
    console.log('  引擎：   ' + ENGINE.base + (status.up ? '  ✓ 在跑' : '  ✗ 没连上'));
    if (!status.up) {
      console.log('');
      console.log('  ⚠ 引擎没连上。先起引擎，再回来刷新本页。');
      console.log('    dsh web --no-open --port 3080');
    }
    console.log('  面板端口：' + PANEL_PORTS.join(', ') + '（每个 AI 面板一个，独立 localStorage）');
    console.log('');
    console.log('  场景数： ' + loadScenes().length);
    console.log('');
  });
}
