'use strict';
// 单元测试：操作日志（脱敏 / 落盘 / 保留清理 / 读取 / 接口埋点）。
const os = require('os');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');
const { t } = require('../helpers');
const { ymd } = require('../../server/lib/date-utils');
const oplog = require('../../server/lib/oplog');

function fakeReq(method = 'POST') {
  const req = new EventEmitter();
  req.method = method;
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headersSent = false;
  res.writableFinished = false;
  res.writeHead = (status) => { res.statusCode = status; res.headersSent = true; };
  return res;
}

async function run() {
  const dir = path.join(os.tmpdir(), `kp_unit_oplog_${process.pid}_${Date.now()}`);
  const prev = process.env.KP_LOG_DIR;
  process.env.KP_LOG_DIR = dir;

  try {
    // ===== 脱敏 =====
    {
      const masked = oplog.maskDeep({
        shops: { '100000001': { cookie: 'SPC_F=abc', auth: 'Bearer xyz', name: '店铺A' } },
        partner_key: 'secret-key',
        access_token: 'token-value',
        orderId: '123',
      });
      t('maskDeep 递归隐藏敏感键', masked.shops['100000001'].cookie === '***已隐藏***'
        && masked.shops['100000001'].auth === '***已隐藏***'
        && masked.partner_key === '***已隐藏***'
        && masked.access_token === '***已隐藏***');
      t('maskDeep 保留普通字段', masked.shops['100000001'].name === '店铺A' && masked.orderId === '123');
      t('maskDeep 截断超长字符串', oplog.maskDeep('x'.repeat(3000)).includes('已截断'));
      t('maskText 兜底脱敏原始文本', oplog.maskText('cookie=abc; token: xyz').includes('***已隐藏***')
        && !oplog.maskText('cookie=abc; token: xyz').includes('abc'));
    }

    // ===== 写入 / 日期列表 / 读取 =====
    {
      const today = ymd();
      oplog.ui([
        { page: '/bidding/', action: 'click', target: '开始导出' },
        { page: '/bidding/', action: 'change', target: '店铺', detail: { value: '店铺A' } },
        { page: '/bidding/', action: 'page-log', detail: { msg: '导出完成' } },
      ]);
      t('listDates 含今天', oplog.listDates().includes(today));

      const all = oplog.readLog(today, { tail: 10 });
      t('readLog 读回刚写入的日志', all.total >= 3 && all.lines.some((l) => l.target === '开始导出'));

      const tail = oplog.readLog(today, { tail: 1 });
      t('readLog tail 只取末尾条数', tail.lines.length === 1);

      const filtered = oplog.readLog(today, { keyword: '导出完成', tail: 10 });
      t('readLog 关键词过滤', filtered.total === 1 && filtered.lines[0].action === 'page-log');

      t('readLog 非法日期抛错', (() => {
        try { oplog.readLog('../../etc/passwd'); return false; } catch { return true; }
      })());
    }

    // ===== 接口埋点 =====
    {
      const req = fakeReq('POST');
      const res = fakeRes();
      oplog.traceRequest(req, res, new URL('http://127.0.0.1:8765/api/export?shopId=100000001'));
      // readBody 读取时会把请求体副本暂存到 req._bodyPreview（oplog 据此记录，不自行监听 data）
      req._bodyPreview = Buffer.from(JSON.stringify({ shopId: 100000001, cookie: 'SPC_F=abc', urls: 'x' }));
      res.writeHead(200);
      res.writableFinished = true;
      res.emit('finish');

      const last = oplog.readLog(ymd(), { tail: 1 }).lines[0];
      t('traceRequest 记录 api 类型与状态码', last.kind === 'api' && last.path === '/api/export' && last.status === 200);
      t('traceRequest 记录 query', last.query && last.query.shopId === '100000001');
      t('traceRequest 请求体敏感键打码', last.body && last.body.cookie === '***已隐藏***' && last.body.shopId === 100000001);
    }
    {
      const req = fakeReq('POST');
      const res = fakeRes();
      oplog.traceRequest(req, res, new URL('http://127.0.0.1:8765/api/cookie'));
      req._bodyPreview = Buffer.from(JSON.stringify({ cookies: [{ name: 'SPC_F', value: 'abc' }] }));
      res.writeHead(200);
      res.writableFinished = true;
      res.emit('finish');

      const last = oplog.readLog(ymd(), { tail: 1 }).lines[0];
      t('traceRequest 凭证接口省略请求体', last.body === '[凭证接口，已省略请求体]');
    }

    // ===== 保留清理 =====
    {
      const oldDay = ymd(Date.now() - 8 * 24 * 60 * 60 * 1000);
      const recentDay = ymd(Date.now() - 3 * 24 * 60 * 60 * 1000);
      fs.writeFileSync(path.join(dir, `op-${oldDay}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(dir, `op-${recentDay}.jsonl`), '{}\n');
      const removed = oplog.cleanup();
      t('cleanup 删除 7 天前日志', removed >= 1 && !fs.existsSync(path.join(dir, `op-${oldDay}.jsonl`)));
      t('cleanup 保留 7 天内日志', fs.existsSync(path.join(dir, `op-${recentDay}.jsonl`)));
    }
  } finally {
    if (prev === undefined) delete process.env.KP_LOG_DIR;
    else process.env.KP_LOG_DIR = prev;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

module.exports = { run };
