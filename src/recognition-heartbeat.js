'use strict';

const { recognizeConfirmed, cancellableDelay } = require('./macro-runner');

const DEFAULTS = Object.freeze({
  enabled: false, afterStepId: '', expectedTexts: '添加频繁', maxAttempts: 3,
  confirmations: 1, intervalMs: 600, initialWaitMinutes: 5, minWaitMinutes: 1
});

function numberIn(value, fallback, min, max, name, integer = false) {
  const number = value == null ? fallback : Number(value);
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    throw new Error(`${name}必须在 ${min}–${max} 之间${integer ? '，且为整数' : ''}`);
  }
  return number;
}

function textList(value) {
  const entries = Array.isArray(value) ? value : String(value ?? DEFAULTS.expectedTexts).split(/[\r\n,，;；]+/);
  return [...new Set(entries.map(text => String(text).trim()).filter(Boolean))];
}

function validateHeartbeat(input = {}, steps = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('识别心跳设置无效');
  const enabled = input.enabled === true;
  const readNumber = enabled ? numberIn : (value, fallback, min, max, _name, integer = false) => {
    const number = value == null ? fallback : Number(value);
    return Number.isFinite(number) && number >= min && number <= max && (!integer || Number.isInteger(number)) ? number : fallback;
  };
  const maxAttempts = readNumber(input.maxAttempts, DEFAULTS.maxAttempts, 1, 50, '心跳识别次数', true);
  const confirmations = readNumber(input.confirmations, DEFAULTS.confirmations, 1, maxAttempts, '心跳连续命中次数', true);
  const intervalMs = readNumber(input.intervalMs, DEFAULTS.intervalMs, 100, 10000, '心跳识别间隔（毫秒）', true);
  const initialWaitMinutes = readNumber(input.initialWaitMinutes, DEFAULTS.initialWaitMinutes, .1, 1440, '首次等待时间（分钟）');
  let minWaitMinutes = readNumber(input.minWaitMinutes, DEFAULTS.minWaitMinutes, .1, 1440, '最低等待时间（分钟）');
  if (enabled && minWaitMinutes > initialWaitMinutes) throw new Error('最低等待时间不能大于首次等待时间');
  if (!enabled) minWaitMinutes = Math.min(minWaitMinutes, initialWaitMinutes);
  let expectedTexts = textList(input.expectedTexts);
  if (enabled && !expectedTexts.length) throw new Error('请填写识别心跳需要检测的文字');
  if (enabled && (expectedTexts.length > 20 || expectedTexts.some(text => text.length > 200))) throw new Error('心跳识别文字最多 20 条，每条最多 200 字');
  if (!enabled) expectedTexts = expectedTexts.slice(0, 20).map(text => text.slice(0, 200));
  const afterStepId = String(input.afterStepId || steps.at(-1)?.id || '');
  if (enabled && !steps.some(step => step.id === afterStepId)) throw new Error('识别心跳的检查步骤不存在，请重新选择');
  return { enabled, afterStepId, expectedTexts, maxAttempts, confirmations, intervalMs, initialWaitMinutes, minWaitMinutes };
}

function heartbeatVisionSteps(settings) {
  if (!settings.enabled) return [];
  return textList(settings.expectedTexts).map((expectedText, index) => ({
    id: `heartbeat-${index}`, type: 'vision', label: `心跳检查：${expectedText}`,
    matchMode: 'text', expectedText, maxAttempts: settings.maxAttempts,
    confirmations: settings.confirmations, intervalMs: settings.intervalMs,
    threshold: .85, targetMode: 'region', target: { x: .5, y: .5 }
  }));
}

function createHeartbeat(settings, options = {}) {
  const rules = heartbeatVisionSteps(settings);
  const isCancelled = options.isCancelled || (() => false);
  const delay = options.delay || cancellableDelay;
  const now = options.now || Date.now;
  const firstWaitMs = Math.round(settings.initialWaitMinutes * 60000);
  const minimumWaitMs = Math.round(settings.minWaitMinutes * 60000);
  let nextWaitMs = firstWaitMs;
  const emit = progress => options.onProgress?.(progress);
  return {
    async check() {
      if (isCancelled()) return 'cancelled';
      if (!settings.enabled) return 'continue';
      if (typeof options.recognize !== 'function') throw new Error('识别心跳尚未连接文字识别服务');
      // A replay may legitimately embed a different dialog. Window identity
      // must stay stable only across the probes belonging to this check.
      let recognitionCancelled = false, previousRegion;
      const cancelled = () => isCancelled() || recognitionCancelled;
      for (const rule of rules) {
        if (cancelled()) return 'cancelled';
        const result = await recognizeConfirmed(rule, {
          isCancelled: cancelled, delay,
          recognize: async step => {
            const recognized = await options.recognize(step);
            if (recognized?.cancelled) recognitionCancelled = true;
            if (previousRegion && recognized?._region && ['handle', 'parentHandle'].some(key => previousRegion[key] !== recognized._region[key])) {
              throw Object.assign(new Error('微信嵌入窗口已更换，请重新执行'), { code: 'WINDOW_REPLACED' });
            }
            previousRegion = recognized?._region || previousRegion;
            return recognized;
          },
          onAttempt: progress => emit({
            ...progress, status: 'heartbeat-checking', heartbeatText: rule.expectedText,
            waitUntil: null, remainingMs: null,
            message: `心跳检查“${rule.expectedText}”：第 ${progress.attempt}/${rule.maxAttempts} 次，连续命中 ${progress.hits}/${rule.confirmations} 次`
          })
        });
        if (cancelled() || result.cancelled) return 'cancelled';
        if (!result.matched) continue;
        const waitMs = nextWaitMs, waitUntil = now() + waitMs;
        // The next retry belongs to this account and never falls below its floor.
        nextWaitMs = Math.max(minimumWaitMs, Math.round(waitMs / 2));
        let remainingMs = waitMs;
        while (remainingMs > 0) {
          if (cancelled()) return 'cancelled';
          emit({
            status: 'heartbeat-waiting', heartbeatText: rule.expectedText, waitMs,
            waitUntil, remainingMs, nextWaitMs,
            message: `识别到“${rule.expectedText}”，等待 ${Math.ceil(remainingMs / 1000)} 秒后重试当前账号`
          });
          const slice = Math.min(1000, remainingMs);
          await delay(slice, cancelled);
          if (cancelled()) return 'cancelled';
          // Count elapsed slices as well as wall time so injected test clocks
          // and timer throttling both make progress without a busy loop.
          remainingMs = Math.min(remainingMs - slice, Math.max(0, waitUntil - now()));
        }
        if (cancelled()) return 'cancelled';
        emit({ status: 'heartbeat-retrying', heartbeatText: rule.expectedText, waitMs, nextWaitMs,
          waitUntil: null, remainingMs: null, message: '心跳等待结束，正在重试当前账号' });
        return 'retry-row';
      }
      nextWaitMs = firstWaitMs;
      emit({ status: 'heartbeat-clear', waitUntil: null, remainingMs: null,
        heartbeatText: null, message: '心跳检查正常，继续执行' });
      return 'continue';
    }
  };
}

module.exports = { validateHeartbeat, heartbeatVisionSteps, createHeartbeat };
