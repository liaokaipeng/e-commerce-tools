'use strict';
// 运行日志路由：前端操作上报 + 日志查看（日期列表 / 按日读取）。
// POST /api/oplog            前端交互事件上报 { events: [{ page, action, target, detail, ts? }] }，单次最多 100 条
// GET  /api/logs/dates       已有日志日期（倒序）
// GET  /api/logs?date=&keyword=&tail=  读取某天日志末尾若干条（关键词过滤）
// 落盘、脱敏与保留策略统一在 lib/oplog.js；本文件只做参数校验与响应。
const { sendJson, readJsonBodySoft } = require('../lib/http-utils');
const { ymd } = require('../lib/date-utils');
const oplog = require('../lib/oplog');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 只保留前端事件的白名单字段（其余字段一律丢弃） */
function pickEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  return {
    page: ev.page,
    action: ev.action,
    target: ev.target,
    detail: ev.detail,
    ts: ev.ts,
  };
}

function register({ get, post }) {
  post('/api/oplog', async (req, res) => {
    const parsed = await readJsonBodySoft(req, '/api/oplog');
    const raw = Array.isArray(parsed.events) ? parsed.events : [];
    const events = raw.slice(0, 100).map(pickEvent).filter(Boolean);
    oplog.ui(events);
    sendJson(res, 200, { ok: true, accepted: events.length });
  });

  get('/api/logs/dates', (req, res) => {
    sendJson(res, 200, { ok: true, dir: oplog.logDir(), dates: oplog.listDates().slice(0, 30) });
  });

  get('/api/logs', (req, res, url) => {
    const date = (url.searchParams.get('date') || ymd()).trim();
    const keyword = (url.searchParams.get('keyword') || '').trim();
    if (!DATE_RE.test(date)) {
      sendJson(res, 400, { ok: false, message: '日期格式应为 YYYY-MM-DD' });
      return;
    }
    try {
      const r = oplog.readLog(date, { keyword, tail: url.searchParams.get('tail') || 500 });
      sendJson(res, 200, { ok: true, dir: oplog.logDir(), date, total: r.total, lines: r.lines });
    } catch (e) {
      sendJson(res, 400, { ok: false, message: e.message });
    }
  });
}

module.exports = { register };
