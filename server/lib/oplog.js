'use strict';
/**
 * 操作日志（CommonJS）：记录「用户做了什么、服务收到了什么」，用于事后排查问题。
 *
 * 落盘：server/data/logs/op-YYYY-MM-DD.jsonl（一行一个 JSON，gitignored），按天滚动、保留 7 天。
 * 来源：
 *   - main.js 对 /api/* 请求调用 traceRequest，结束时写一条 kind='api'；
 *   - main.js 对页面入口写 kind='page'，启动时写 kind='server'；
 *   - 前端经 POST /api/oplog 上报交互 / 页面日志（kind='ui'）；
 *   - 路由未捕获异常与前端 JS 异常写 kind='error'。
 *
 * 红线：Cookie / Authorization / token / partner_key / 密码等一律打码；
 *      /api/cookie、/api/creds 两个凭证接口整体省略请求体。
 * 约定：任何写日志失败都必须静默吞掉，绝不能影响业务请求。
 */
const fs = require('fs');
const path = require('path');
const { pad2, ymd } = require('./date-utils');

// 日志保留天数（按文件名日期清理）
const RETENTION_DAYS = 7;
// 单个请求体最多捕获字节数
const MAX_BODY_BYTES = 32 * 1024;
// 普通字符串字段截断长度
const MAX_TEXT = 2000;
// 前端交互 detail 截断长度（保证一行日志不至于过大）
const MAX_UI_DETAIL = 500;

// 敏感键名：命中即整体打码（大小写不敏感）
const SENSITIVE_KEY_RE = /cookie|authorization|auth|token|secret|password|passwd|partner_?key|sign/i;
// 凭证接口：不记录请求体（双保险）
const NO_BODY_PATHS = new Set(['/api/cookie', '/api/creds']);
// 日志查看器自身的请求不记录，避免轮询自我放大
const IGNORED_PATHS = new Set(['/api/oplog', '/api/logs', '/api/logs/dates']);
// 文件名格式：op-YYYY-MM-DD.jsonl
const FILE_RE = /^op-(\d{4}-\d{2}-\d{2})\.jsonl$/;

// 记住上次清理的日期，跨天时再清理一次（避免每次写都扫目录）
let lastCleanupDay = '';

/** 日志目录（懒读环境变量，便于测试用 KP_LOG_DIR 隔离） */
function logDir() {
  return process.env.KP_LOG_DIR || path.join(__dirname, '..', 'data', 'logs');
}

/** 建目录（失败忽略，写日志本身也会兜底） */
function ensureDir() {
  try { fs.mkdirSync(logDir(), { recursive: true }); } catch { /* ignore */ }
}

/** 字符串截断，超长时附带原长度提示 */
function truncate(text, limit = MAX_TEXT) {
  const s = String(text == null ? '' : text);
  return s.length > limit ? `${s.slice(0, limit)}…(已截断，原长 ${s.length})` : s;
}

/** 本地 ISO 时间（含毫秒与 +08:00 时区偏移） */
function localIso(ms = Date.now()) {
  const d = new Date(ms);
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    + `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
    + `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/**
 * 递归脱敏：敏感键名整体替换；字符串截断；数组与对象限深限量，防止日志爆量。
 * @param {any} value 任意值
 * @param {number} [depth] 当前深度（内部递归用）
 */
function maskDeep(value, depth = 0) {
  if (depth > 6) return '[层级过深已省略]';
  if (typeof value === 'string') return truncate(value);
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) {
    const arr = value.slice(0, 200).map((v) => maskDeep(v, depth + 1));
    if (value.length > 200) arr.push(`[另有 ${value.length - 200} 项已省略]`);
    return arr;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? '***已隐藏***' : maskDeep(value[key], depth + 1);
  }
  return out;
}

/** 对非 JSON 原始文本做兜底脱敏（形如 cookie=xxx / token: xxx 的片段） */
function maskText(text) {
  return String(text == null ? '' : text).replace(
    /(cookie|authorization|token|access_token|refresh_token|partner_?key|secret|password|passwd)\s*[:=]\s*("[^"]*"|[^,;\s&}]+)/gi,
    (m, key) => `${key}=***已隐藏***`
  );
}

/** 解析请求体：JSON 走递归脱敏，非 JSON 走文本脱敏 */
function parseBody(raw) {
  if (!raw) return undefined;
  try {
    return maskDeep(JSON.parse(raw));
  } catch {
    return maskText(truncate(raw));
  }
}

/**
 * 清理超过保留期的日志文件（只删日志目录内匹配命名的文件）。
 * @param {number} [now] 当前时间戳（测试可注入）
 * @returns {number} 删除的文件数
 */
function cleanup(now = Date.now()) {
  let removed = 0;
  try {
    const cutoff = ymd(now - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const dir = logDir();
    for (const name of fs.readdirSync(dir)) {
      const m = FILE_RE.exec(name);
      // 日期字符串可直接比较大小（YYYY-MM-DD 定长）
      if (!m || m[1] >= cutoff) continue;
      try { fs.unlinkSync(path.join(dir, name)); removed += 1; } catch { /* 忽略单个失败 */ }
    }
  } catch { /* 目录不存在等忽略 */ }
  return removed;
}

/**
 * 写入一条日志（内部唯一出口）。
 * @param {string} kind 类型：server / page / api / ui / error
 * @param {object} data 结构化字段
 */
function write(kind, data) {
  try {
    const now = Date.now();
    const day = ymd(now);
    ensureDir();
    if (lastCleanupDay !== day) {
      cleanup(now);
      lastCleanupDay = day;
    }
    const entry = Object.assign({ ts: localIso(now), kind }, data);
    fs.appendFileSync(path.join(logDir(), `op-${day}.jsonl`), JSON.stringify(entry) + '\n', 'utf8');
  } catch { /* 日志失败绝不影响业务 */ }
}

/** 接口日志：query/body 脱敏后落盘 */
function api(fields) {
  const f = Object.assign({}, fields);
  if (f.query) f.query = maskDeep(f.query);
  if (NO_BODY_PATHS.has(f.path)) f.body = '[凭证接口，已省略请求体]';
  else if (f.body !== undefined) f.body = maskDeep(f.body);
  if (f.err) f.err = truncate(f.err);
  write('api', f);
}

/** 页面打开日志 */
function page(fields) {
  write('page', {
    path: truncate(fields.path || '', 300),
    query: maskDeep(fields.query || {}),
    referer: truncate(fields.referer || '', 500),
  });
}

/** 前端交互 / 页面日志（events 最多 100 条，detail 统一压成截断字符串） */
function ui(events) {
  const list = Array.isArray(events) ? events.slice(0, 100) : [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    let detail;
    if (ev.detail !== undefined) {
      const masked = maskDeep(ev.detail);
      detail = truncate(typeof masked === 'string' ? masked : JSON.stringify(masked), MAX_UI_DETAIL);
    }
    write('ui', {
      page: truncate(ev.page || '', 300),
      action: truncate(ev.action || 'unknown', 60),
      target: ev.target === undefined ? undefined : truncate(ev.target, 120),
      detail,
    });
  }
}

/** 错误日志（路由异常 / 前端 JS 异常） */
function error(fields) {
  write('error', {
    scope: fields.scope || 'route',
    method: fields.method,
    path: truncate(fields.path || '', 300) || undefined,
    message: truncate(fields.message || ''),
    stack: fields.stack ? truncate(fields.stack, 1500) : undefined,
  });
}

/** 服务生命周期日志 */
function server(fields) {
  write('server', Object.assign({}, fields));
}

/** 是否为日志查看器自身的请求（不记录，避免自我放大） */
function isIgnoredPath(pathname) {
  return IGNORED_PATHS.has(pathname);
}

/**
 * 接口埋点：在路由分发前同步挂载。
 * 捕获请求体（上限 32KB）、响应状态码与耗时，在 finish / close 时只落一条日志。
 * @param {object} req http.IncomingMessage
 * @param {object} res http.ServerResponse
 * @param {URL} url 已解析的请求 URL
 */
function traceRequest(req, res, url) {
  try {
    const startedAt = Date.now();
    const method = req.method || 'GET';
    const pathname = url.pathname;
    let status = 0;

    // 包装 writeHead 记录真实状态码（后续 finish 时仍有兜底）
    const originWriteHead = res.writeHead;
    res.writeHead = function writeHeadWrapped(...args) {
      if (typeof args[0] === 'number') status = args[0];
      return originWriteHead.apply(this, args);
    };

    let logged = false;
    const finalize = (aborted) => {
      if (logged) return;
      logged = true;
      const payload = {
        method,
        path: pathname,
        query: Object.fromEntries(url.searchParams || []),
        status: status || res.statusCode || 0,
        ms: Date.now() - startedAt,
      };
      if (aborted) payload.aborted = true;
      // 请求体副本由 readBody 在读取时顺带暂存（oplog 不自行监听 data，避免抢走请求体）
      const preview = req._bodyPreview;
      if (NO_BODY_PATHS.has(pathname)) {
        payload.body = '[凭证接口，已省略请求体]';
      } else if (req._bodyPreviewTruncated) {
        payload.body = `[body 过大已截断，仅记录前 ${MAX_BODY_BYTES} 字节]`;
      } else if (preview && preview.length) {
        payload.body = parseBody(preview.toString('utf8'));
      }
      api(payload);
    };

    if (typeof res.on === 'function') {
      res.on('finish', () => finalize(false));
      res.on('close', () => finalize(!res.writableFinished));
    }
  } catch { /* 埋点失败不影响请求 */ }
}

/** 列出已有日志日期（倒序） */
function listDates() {
  try {
    return fs.readdirSync(logDir())
      .map((name) => FILE_RE.exec(name))
      .filter(Boolean)
      .map((m) => m[1])
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/**
 * 读取某天的日志。
 * @param {string} date YYYY-MM-DD
 * @param {{keyword?: string, tail?: number}} [opts]
 * @returns {{total: number, lines: Array<object>}}
 */
function readLog(date, opts = {}) {
  const day = String(date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('日期格式应为 YYYY-MM-DD');
  const file = path.join(logDir(), `op-${day}.jsonl`);
  // 防目录穿越（date 已限格式，这里再兜一层）
  const rel = path.relative(logDir(), file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('非法日志路径');

  const keyword = String(opts.keyword || '').trim().slice(0, 100).toLowerCase();
  const tail = Math.min(Math.max(parseInt(opts.tail, 10) || 500, 1), 2000);

  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { total: 0, lines: [] }; }

  const matched = text.split('\n').filter((line) => {
    const s = line.trim();
    if (!s) return false;
    return !keyword || s.toLowerCase().includes(keyword);
  });

  const lines = matched.slice(-tail).map((line) => {
    try { return JSON.parse(line); } catch { return { kind: 'raw', text: truncate(line, 1000) }; }
  });
  return { total: matched.length, lines };
}

module.exports = {
  RETENTION_DAYS,
  logDir,
  ensureDir,
  maskDeep,
  maskText,
  truncate,
  cleanup,
  write,
  api,
  page,
  ui,
  error,
  server,
  isIgnoredPath,
  traceRequest,
  listDates,
  readLog,
  _test: { maskDeep, maskText, truncate, cleanup, readLog, listDates, localIso },
};
