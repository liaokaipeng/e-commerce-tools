// 控制台日志组合式函数：返回统一结构的 logLines 与 log 函数（配合 components/LogPanel.vue）。
// 每条页面日志同时透传到运行日志（/api/oplog），便于事后还原任务执行过程。
import { ref } from 'vue';
import { recordUi } from './useActionLog.js';

/** 控制台日志：返回统一结构的 logLines 与 log 函数（配合 components/LogPanel.vue 使用）
 *  @returns {{ logLines: Ref<Array>, log: (msg: string, cls?: string, title?: string) => void,
 *               clear: () => void }} */
export function useLog() {
  const logLines = ref([]);

  function log(msg, cls = 'info', title = '') {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    logLines.value.push({ time, msg, cls, title });
    // 页面日志同样写入运行日志文件（截断与脱敏由埋点模块负责）
    recordUi('page-log', { msg, cls, title });
  }

  function clear() {
    logLines.value = [];
  }

  return { logLines, log, clear };
}
