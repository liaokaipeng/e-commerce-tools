'use strict';
// 竞价导出编排：逐店抓取后合并写入单个 Excel（单 sheet），SSE 流式播报进度。
const path = require('path');
const { sendJson, sse } = require('../lib/http-utils');
const {
  DEFAULT_REGION, loadCookieHeader, loadStoreNames, storeNameOf, fetchShopRegion,
} = require('../lib/shopee-session');
const { ensureDir, timestampText } = require('../lib/export-utils');
const { fetchWinningData } = require('./api');
const { writeExcel } = require('./excel');

/** 抓取单个店铺的获胜竞价行（行首补店铺ID），不落盘 */
async function fetchShopRows(shopId) {
  const cookieHeader = loadCookieHeader();

  // 1. 获取店铺市场（cbsc_shop_region），取不到按 DEFAULT_REGION 继续导出
  const region = (await fetchShopRegion(cookieHeader, shopId)) || DEFAULT_REGION;

  // 2. 拉取【获胜】数据
  const { rows, total } = await fetchWinningData(cookieHeader, shopId, region);
  return { rows: rows.map((r) => ({ 店铺ID: String(shopId), ...r })), total };
}

/** 合并后的文件名：单店带店铺ID，多店带店铺数 */
function outputFileName(shopIds) {
  const ts = timestampText();
  if (shopIds.length === 1) return `竞价获胜_店铺${shopIds[0]}_${ts}.xlsx`;
  return `竞价获胜_${shopIds.length}个店铺_${ts}.xlsx`;
}

// ============ 导出接口（SSE 流式事件） ============
function handleExport(body, res) {
  const shopIds = (Array.isArray(body.shopIds) ? body.shopIds : []).map(String);
  const saveDir = String(body.dir || '').trim();
  if (shopIds.length === 0) {
    sendJson(res, 400, { ok: false, msg: '请先选择至少一个店铺' });
    return;
  }
  const emit = sse(res);

  (async () => {
    const results = [];
    const allRows = [];
    const storeNames = loadStoreNames();
    for (const id of shopIds) {
      const name = storeNameOf(id, storeNames);
      emit({ type: 'start', shopId: id, name });
      try {
        const r = await fetchShopRows(id);
        allRows.push(...r.rows);
        emit({ type: 'done', shopId: id, name, ok: true, rows: r.rows.length, total: r.total });
        results.push({ shopId: id, name, ok: true, rows: r.rows.length });
      } catch (e) {
        emit({ type: 'done', shopId: id, name, ok: false, msg: e.message });
        results.push({ shopId: id, name, ok: false, msg: e.message });
      }
    }

    const success = results.filter(r => r.ok).length;
    const failed = results.length - success;
    let file = '';
    if (success > 0) {
      // 全部店铺抓取完成后，合并写入同一个 Excel（单 sheet）
      const outDir = ensureDir(saveDir);
      file = outputFileName(shopIds);
      await writeExcel(allRows, path.join(outDir, file));
    }
    emit({
      type: 'summary',
      success,
      failed,
      total: results.length,
      rows: allRows.length,
      file,
      msg: success === 0 ? '所有店铺均导出失败，未生成文件' : '',
    });
    try { res.end(); } catch { /* ignore */ }
  })().catch((e) => {
    try { emit({ type: 'fatal', msg: `导出失败：${e.message}` }); res.end(); } catch { /* ignore */ }
  });
}

module.exports = { handleExport };
