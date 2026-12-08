<script setup>
// 运行日志抽屉：按日期 / 关键词查看 server/data/logs 下的操作日志，支持自动刷新与打开日志目录。
import { ref, watch, onUnmounted } from 'vue';
import { ElMessage } from 'element-plus';
import { getJsonResult, postJsonResult } from '../composables/api.js';

const open = defineModel('open', { type: Boolean });

const dates = ref([]);
const date = ref('');
const keyword = ref('');
const lines = ref([]);
const total = ref(0);
const dir = ref('');
const auto = ref(true);
const loading = ref(false);
const expanded = ref(new Set());
let timer = null;

async function loadDates() {
  try {
    const r = await getJsonResult('/api/logs/dates');
    dir.value = r.dir || dir.value;
    dates.value = Array.isArray(r.dates) ? r.dates : [];
    if (!date.value || !dates.value.includes(date.value)) date.value = dates.value[0] || '';
  } catch { /* 列表失败不阻断读取 */ }
}

async function load() {
  if (!date.value) {
    lines.value = [];
    total.value = 0;
    return;
  }
  loading.value = true;
  try {
    const q = new URLSearchParams({ date: date.value, tail: '500' });
    if (keyword.value.trim()) q.set('keyword', keyword.value.trim());
    const r = await getJsonResult('/api/logs?' + q.toString());
    lines.value = Array.isArray(r.lines) ? r.lines : [];
    total.value = r.total || 0;
    dir.value = r.dir || dir.value;
    expanded.value = new Set();
  } catch (e) {
    ElMessage.warning('读取日志失败：' + (e && e.message ? e.message : '连接服务失败'));
  } finally {
    loading.value = false;
  }
}

function openDir() {
  if (!dir.value) return;
  postJsonResult('/api/open-dir', { dir: dir.value }).catch(() => {});
}

function toggle(i) {
  const next = new Set(expanded.value);
  if (next.has(i)) next.delete(i);
  else next.add(i);
  expanded.value = next;
}

function startTimer() {
  stopTimer();
  timer = setInterval(() => { if (auto.value) load(); }, 3000);
}

function stopTimer() {
  if (timer) { clearInterval(timer); timer = null; }
}

watch(open, (v) => {
  if (v) {
    loadDates().then(() => { load(); startTimer(); });
  } else {
    stopTimer();
  }
});
onUnmounted(stopTimer);

function fmtTime(ts) {
  // 本地 ISO：2026-12-08T10:21:33.123+08:00 → 10:21:33.123
  return ts ? String(ts).slice(11, 23) : '';
}

const KIND_LABELS = { api: '接口', ui: '操作', page: '页面', error: '错误', server: '服务', raw: '原始' };

function summary(e) {
  if (!e || typeof e !== 'object') return String(e || '');
  if (e.kind === 'api') {
    const q = e.query && Object.keys(e.query).length ? ' ' + JSON.stringify(e.query) : '';
    const ms = typeof e.ms === 'number' ? ' · ' + (e.ms / 1000).toFixed(e.ms < 1000 ? 2 : 1) + 's' : '';
    return `${e.method || ''} ${e.path || ''}${q} → ${e.status}${ms}${e.err ? ' · ' + e.err : ''}`;
  }
  if (e.kind === 'ui') {
    const detail = e.detail === undefined ? '' : ' · ' + String(e.detail);
    return `${e.page || ''} · ${e.action || ''}${e.target ? '「' + e.target + '」' : ''}${detail}`;
  }
  if (e.kind === 'page') return `打开 ${e.path || ''}${e.referer ? ' ← ' + e.referer : ''}`;
  if (e.kind === 'error') return `${e.scope || ''} ${e.method || ''} ${e.path || ''} ${e.message || ''}`;
  if (e.kind === 'server') return `服务启动 v${e.version || ''} · pid ${e.pid || ''} · 端口 ${e.port || ''}`;
  if (e.kind === 'raw') return e.text || '';
  return JSON.stringify(e);
}

function rawText(e) {
  return JSON.stringify(e, null, 2);
}
</script>

<template>
  <el-drawer v-model="open" title="运行日志" size="min(760px, 94vw)">
    <div class="runlog">
      <div class="toolbar">
        <el-select v-model="date" size="small" class="date-sel" @change="load">
          <el-option v-for="d in dates" :key="d" :label="d" :value="d" />
        </el-select>
        <el-input
          v-model="keyword"
          size="small"
          class="kw"
          placeholder="关键词过滤（接口 / 页面 / 操作文案）"
          clearable
          @keyup.enter="load"
          @clear="load"
        />
        <el-button size="small" :loading="loading" @click="load">查询</el-button>
        <el-switch v-model="auto" size="small" active-text="自动刷新" />
        <el-button size="small" link @click="openDir">打开日志目录</el-button>
      </div>

      <div class="meta">
        共 {{ total }} 条匹配，显示最近 {{ lines.length }} 条；日志目录：{{ dir || '（未创建）' }}
      </div>

      <div class="list">
        <div v-for="(e, i) in lines" :key="i" class="line-wrap">
          <div class="line" :class="'k-' + (e.kind || 'raw')" @click="toggle(i)">
            <span class="t">{{ fmtTime(e.ts) }}</span>
            <span class="kind">{{ KIND_LABELS[e.kind] || e.kind || '其他' }}</span>
            <span class="s">{{ summary(e) }}</span>
          </div>
          <pre v-if="expanded.has(i)" class="raw">{{ rawText(e) }}</pre>
        </div>
        <div v-if="!lines.length" class="empty">{{ loading ? '加载中…' : '暂无日志' }}</div>
      </div>
    </div>
  </el-drawer>
</template>

<style scoped>
.runlog { display: flex; flex-direction: column; height: calc(100vh - 110px); gap: var(--sp-3); }
.toolbar { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; }
.date-sel { width: 150px; }
.kw { width: 240px; }
.meta { font-size: var(--fs-sm); color: var(--text-3); word-break: break-all; }
.list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
.line-wrap { border-bottom: 1px solid var(--el-border-color-lighter); }
.line-wrap:last-child { border-bottom: none; }
.line {
  display: flex;
  align-items: baseline;
  gap: var(--sp-2);
  padding: 6px 10px;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
}
.line:hover { background: var(--el-fill-color-light); }
.t { flex: none; color: var(--text-4); font-variant-numeric: tabular-nums; }
.kind {
  flex: none;
  min-width: 34px;
  text-align: center;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--text-2);
  background: var(--el-fill-color);
}
.s { flex: 1; min-width: 0; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-api .kind { color: var(--info); background: var(--info-soft); }
.k-ui .kind { color: var(--success); background: var(--success-soft); }
.k-error .kind { color: var(--danger); background: var(--danger-soft); }
.k-server .kind { color: var(--brand); background: var(--el-fill-color); }
.raw {
  margin: 0;
  padding: 8px 12px 10px;
  background: var(--el-fill-color-lighter);
  color: var(--text-2);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}
.empty { padding: 24px; text-align: center; color: var(--text-4); font-size: var(--fs-sm); }
</style>
