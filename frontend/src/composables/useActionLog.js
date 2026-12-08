// 前端操作埋点：把用户在页面上的操作批量上报到 POST /api/oplog，最终落到运行日志文件，
// 用于排查「用户做了什么 → 服务收到了什么」。由 bootstrap.js 的 mount() 统一安装，九个页面自动生效。
//
// 采集范围：点击 / 表单与下拉变更 / 提交 / Tab 切换（hashchange）/ 页面打开 / 前端 JS 异常，
// 以及 useLog 输出的页面业务日志（recordUi('page-log', ...)）。
// 红线：密码框、data-log-secret、name/id/placeholder 命中敏感词的输入值一律不落原文。
const FLUSH_INTERVAL_MS = 3000;
const FLUSH_SIZE = 20;
const QUEUE_MAX = 200;
const MAX_TEXT = 60;
const MAX_DETAIL = 200;
const SENSITIVE_RE = /cookie|authorization|auth|token|secret|password|passwd|partner_?key|sign/i;

let installed = false;
let queue = [];
let timer = null;

/** 当前页面标识（含查询串与门户 hash，便于区分 Tab） */
function pagePath() {
  return location.pathname + location.search + location.hash;
}

/** 元素可见文本（压缩空白并截断） */
function textOf(el) {
  const t = String((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim();
  return t.slice(0, MAX_TEXT);
}

/** 生成元素的可读描述：data-log > aria-label/title > 文本 > 标签名 */
function describe(el) {
  if (!el || el.nodeType !== 1) return 'unknown';
  // 点在空白处时事件目标会冒泡到 html/body，只记标签名，避免把整页文字当操作文案
  if (el === document.documentElement || el === document.body) return el.tagName.toLowerCase();
  const explicit = el.getAttribute('data-log');
  if (explicit) return explicit.slice(0, 120);
  const label = el.getAttribute('aria-label') || el.getAttribute('title');
  if (label) return `${el.tagName.toLowerCase()}:${label}`.slice(0, 120);
  const text = textOf(el);
  if (text) return text;
  const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
  return el.tagName.toLowerCase() + (cls ? '.' + cls : '');
}

/** 输入是否敏感（密码 / 显式标记 / 名称暗示凭证） */
function isSensitive(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.getAttribute('data-log-secret') !== null) return true;
  if (String(el.type || '').toLowerCase() === 'password') return true;
  const hint = [el.name, el.id, el.placeholder, el.getAttribute('aria-label')].join(' ');
  return SENSITIVE_RE.test(hint);
}

/** change 事件的最终值：下拉取选中文本、勾选取状态、文件取文件名、文本按敏感规则打码 */
function valueDetail(el) {
  if (!el || el.nodeType !== 1) return undefined;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'SELECT') {
    const opt = el.options && el.options[el.selectedIndex];
    return { value: opt ? String(opt.text || opt.value || '').slice(0, MAX_DETAIL) : '' };
  }
  const type = String(el.type || '').toLowerCase();
  if (type === 'checkbox' || type === 'radio') return { checked: !!el.checked };
  if (type === 'file') {
    const files = Array.from(el.files || []).slice(0, 20).map((f) => `${f.name}(${f.size}B)`);
    return { files };
  }
  const value = el.value === undefined ? '' : String(el.value);
  if (isSensitive(el)) return { value: `<已隐藏:长度${value.length}>` };
  return { value: value.slice(0, MAX_DETAIL) };
}

/** 入队一条事件（超限丢最旧；达到批量阈值立即上报） */
function push(action, target, detail) {
  queue.push({ page: pagePath(), action, target, detail, ts: Date.now() });
  if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
  if (queue.length >= FLUSH_SIZE) flush();
}

/** 上报队列；pagehide 时优先 sendBeacon，其余场景 fetch keepalive。失败静默丢弃。 */
function flush(useBeacon = false) {
  if (!queue.length) return;
  const events = queue;
  queue = [];
  const body = JSON.stringify({ events });
  try {
    if (useBeacon && navigator.sendBeacon) {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon('/api/oplog', blob)) return;
    }
    fetch('/api/oplog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => { /* 日志失败不影响页面 */ });
  } catch { /* 日志失败不影响页面 */ }
}

function onClick(e) {
  const raw = e.target;
  if (!raw || raw.nodeType !== 1) return;
  // 表格行 / 图标点击都归到最近的可交互容器，目标文案更可读
  const el = raw.closest('button,a,[role="button"],label') || raw;
  push('click', describe(el));
}

function onChange(e) {
  const el = e.target;
  if (!el || el.nodeType !== 1) return;
  push('change', describe(el), valueDetail(el));
}

function onSubmit(e) {
  const el = e.target;
  push('submit', describe(el));
}

function onHashChange() {
  push('navigate', pagePath());
}

function onError(e) {
  push('js-error', e.filename ? `${e.filename}:${e.lineno}` : 'window.error', {
    message: String(e.message || '').slice(0, MAX_DETAIL),
  });
  flush();
}

function onRejection(e) {
  const reason = e && e.reason;
  const message = reason && reason.message ? reason.message : String(reason || '');
  push('js-error', 'unhandledrejection', { message: message.slice(0, MAX_DETAIL) });
  flush();
}

/** 安装全局监听（幂等；重复调用直接返回） */
export function installActionLog() {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('click', onClick, true);
  document.addEventListener('change', onChange, true);
  document.addEventListener('submit', onSubmit, true);
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('pagehide', () => flush(true));
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  timer = setInterval(() => flush(), FLUSH_INTERVAL_MS);
  if (timer && timer.unref) timer.unref();
  push('page-open', location.pathname + location.search);
}

/** 供页面日志（useLog）透传一条业务日志 */
export function recordUi(action, detail) {
  push(action, '', detail);
}
