'use strict';

const ACTIONS = new Set(['left', 'right', 'scroll', 'continue', 'skip', 'stop', 'goto']);
const MOUSE_ACTIONS = new Set(['left', 'right', 'scroll']);
function numberIn(value, fallback, min, max, name, integer = false) {
  const n = value == null ? fallback : Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw new Error(`${name}必须在 ${min}–${max} 之间${integer ? '，且为整数' : ''}`);
  return n;
}
function validateVision(step, ids) {
  if (!step.template?.path || !step.targetImage?.path) throw new Error('请上传识别图片和鼠标位置图片');
  step.target = { x: numberIn(step.target?.x, NaN, 0, 1, '鼠标横向位置'), y: numberIn(step.target?.y, NaN, 0, 1, '鼠标纵向位置') };
  step.targetMode ||= 'region';
  if (!['region', 'anchor', 'image'].includes(step.targetMode)) throw new Error('鼠标定位方式无效');
  step.matchMode ||= 'image';
  if (!['image', 'text', 'image_text'].includes(step.matchMode)) throw new Error('识别方式无效');
  step.expectedText = String(step.expectedText || '').trim();
  if (step.matchMode !== 'image' && !step.expectedText) throw new Error('文字识别需要填写要识别的文字');
  if (step.matchMode === 'text' && step.targetMode === 'anchor') throw new Error('跟随图片定位需要启用图片识别');
  step.threshold = numberIn(step.threshold, .85, .5, 1, '相似度');
  step.maxAttempts = numberIn(step.maxAttempts, 3, 1, 50, '最多识别次数', true);
  step.confirmations = numberIn(step.confirmations, 1, 1, step.maxAttempts, '连续确认次数', true);
  step.intervalMs = numberIn(step.intervalMs, 600, 100, 10000, '识别间隔', true);
  step.delayMs = numberIn(step.delayMs, 350, 0, 60000, '步骤后等待', true);
  for (const [key, fallback] of [['onFound', 'left'], ['onNotFound', 'skip']]) {
    const branch = step[key] ||= { action: fallback };
    if (!ACTIONS.has(branch.action)) throw new Error('识别分支动作无效');
    if (branch.action === 'scroll') branch.scrollClicks = numberIn(branch.scrollClicks, -3, -100, 100, '滚动格数', true);
    if (branch.action === 'scroll' && !branch.scrollClicks) throw new Error('滚动格数不能为 0');
    if (branch.action === 'goto' && (!branch.gotoStepId || (ids && !ids.has(branch.gotoStepId)))) throw new Error('跳转目标步骤已删除或尚未选择，请重新选择');
    if (key === 'onNotFound' && MOUSE_ACTIONS.has(branch.action) && step.targetMode === 'anchor') throw new Error('未识别到图片时不能跟随图片定位，请使用区域定位或调整未识别分支');
  }
  return step;
}
function validateSequence(input) {
  if (!Array.isArray(input) || input.length > 1000) throw new Error('步骤数量无效（最多 1000 步）');
  const steps = structuredClone(input);
  for (let i = 0; i < steps.length; i++) steps[i].id ||= `legacy-step-${i}`;
  const ids = new Set(steps.map(s => s.id));
  if (ids.size !== steps.length) throw new Error('步骤编号重复，请重新保存这组步骤');
  for (const step of steps) {
    if (step.type === 'vision') validateVision(step, ids);
    else if (step.type === 'click') {
      step.x = numberIn(step.x, NaN, 0, 1, '点击横向位置');
      step.y = numberIn(step.y, NaN, 0, 1, '点击纵向位置');
      step.delayMs = numberIn(step.delayMs, 350, 0, 60000, '步骤后等待', true);
    } else if (step.type === 'input' && ['phone', 'remark', 'text', 'delete'].includes(step.kind)) {
      step.delayMs = numberIn(step.delayMs, 350, 0, 60000, '步骤后等待', true);
    } else throw new Error(`不支持的步骤：${step.label || step.type}`);
  }
  return steps;
}
async function cancellableDelay(ms, cancelled) {
  const until = Date.now() + ms;
  while (!cancelled() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, Math.min(75, until - Date.now())));
}
async function recognizeConfirmed(step, options) {
  let hits = 0, result = { matched: false }, attempt = 0, previousRegion;
  const cancelled = options.isCancelled || (() => false);
  for (attempt = 1; attempt <= step.maxAttempts; attempt++) {
    if (cancelled()) return { ...result, matched: false, cancelled: true, attempts: attempt - 1, hits };
    options.onAttempt?.({ attempt, maxAttempts: step.maxAttempts, hits, confirmations: step.confirmations });
    result = await options.recognize(step);
    if (cancelled()) return { ...result, matched: false, cancelled: true, attempts: attempt, hits };
    if (previousRegion && result._region && ['handle', 'parentHandle'].some(key => previousRegion[key] !== result._region[key])) throw Object.assign(new Error('微信嵌入窗口已更换，请重新执行'), { code: 'WINDOW_REPLACED' });
    const regionChanged = previousRegion && result._region && ['x', 'y', 'width', 'height', 'handle', 'parentHandle'].some(key => previousRegion[key] !== result._region[key]);
    if (result._alignmentReset || regionChanged) { hits = 0; attempt = 1; }
    previousRegion = result._region;
    hits = result.matched ? hits + 1 : 0;
    options.onAttempt?.({ attempt, maxAttempts: step.maxAttempts, hits, confirmations: step.confirmations, score: result.score, recognized: result.matched });
    if (cancelled()) return { ...result, matched: false, cancelled: true, attempts: attempt, hits };
    if (options.onRecognitionResult) {
      const decision = await options.onRecognitionResult(step, result, { attempt, hits });
      if (cancelled() || decision === 'cancelled') return { ...result, matched: false, cancelled: true, attempts: attempt, hits };
      if (decision === 'skip') return { ...result, matched: false, control: 'skip', attempts: attempt, hits };
      if (decision === 'retry') {
        // A resumed condition starts a fresh confirmation run; the old result
        // must never choose a branch or supply coordinates for an action.
        hits = 0; attempt = 0; previousRegion = undefined;
        continue;
      }
    }
    if (hits >= step.confirmations) return { ...result, matched: true, attempts: attempt, hits };
    if (attempt < step.maxAttempts) await (options.delay || cancellableDelay)(step.intervalMs, cancelled);
  }
  return { ...result, matched: false, attempts: step.maxAttempts, hits, reason: result.matched ? '已出现匹配，但连续确认次数不足' : result.reason };
}
async function runSequence(steps, options) {
  const cancelled = options.isCancelled || (() => false);
  const delay = options.delay || cancellableDelay;
  let index = 0, completedSteps = 0, visits = 0;
  const emit = (status, extra = {}) => options.onProgress?.({ status, phase: status === 'recognizing' ? 'condition' : null, stepIndex: index, totalSteps: steps.length, completedSteps, percent: steps.length ? Math.min(99, Math.floor(completedSteps / steps.length * 100)) : 0, ...extra });
  while (index < steps.length) {
    if (cancelled()) return { outcome: 'cancelled', completedSteps };
    if (++visits > Math.min(10000, Math.max(100, steps.length * 100))) throw new Error('跳转次数过多，已停止本套步骤，请检查是否存在循环');
    const step = steps[index];
    let next, beforeStepPassed = false;
    // Retrying stays inside this visit, so previous steps and the manual gate
    // are not replayed, and retries do not spend the goto loop allowance.
    for (;;) {
      try {
        if (cancelled()) return { outcome: 'cancelled', completedSteps };
        emit('step', { stepLabel: step.label });
        if (cancelled()) return { outcome: 'cancelled', completedSteps };
        if (!beforeStepPassed && options.beforeStep) {
          const decision = await options.beforeStep(step, index);
          if (cancelled()) return { outcome: 'cancelled', completedSteps };
          if (decision && decision !== 'continue') return { outcome: decision, completedSteps };
        }
        beforeStepPassed = true;
        if (cancelled()) return { outcome: 'cancelled', completedSteps };
        next = index + 1;
        if (step.type === 'vision') {
          for (;;) {
            const result = await recognizeConfirmed(step, { ...options, onAttempt: p => emit('recognizing', p) });
            if (result.cancelled || cancelled()) return { outcome: 'cancelled', completedSteps };
            if (result.control === 'skip') return { outcome: 'skip', completedSteps, result };
            const branch = result.matched ? step.onFound : step.onNotFound;
            emit('step', { branch: result.matched ? 'found' : 'notFound', action: branch.action, attempts: result.attempts, hits: result.hits });
            if (cancelled()) return { outcome: 'cancelled', completedSteps };
            if (branch.action === 'stop' || branch.action === 'skip') return { outcome: branch.action, completedSteps, result };
            if (branch.action === 'goto') {
              next = steps.findIndex(s => s.id === branch.gotoStepId);
              if (next < 0) throw new Error('跳转目标步骤不存在');
            } else if (MOUSE_ACTIONS.has(branch.action)) {
              const actionResult = await options.performAction(step, result, branch, progress => emit('recognizing', { ...progress, phase: 'target' }));
              if (actionResult?.retryCondition) continue;
            }
            break;
          }
        } else await options.executeRegular(step);
        if (cancelled()) return { outcome: 'cancelled', completedSteps };
        await delay(step.delayMs ?? 350, cancelled);
        if (cancelled()) return { outcome: 'cancelled', completedSteps };
        await options.onStepComplete?.(step, index);
        if (cancelled()) return { outcome: 'cancelled', completedSteps };
        break;
      } catch (error) {
        if (cancelled()) return { outcome: 'cancelled', completedSteps };
        if (!options.onStepError) throw error;
        let decision;
        try { decision = await options.onStepError(error, step, index); }
        catch (recoveryError) {
          if (cancelled()) return { outcome: 'cancelled', completedSteps };
          throw recoveryError;
        }
        if (cancelled() || decision === 'cancelled') return { outcome: 'cancelled', completedSteps };
        if (decision === 'skip') return { outcome: 'skip', completedSteps };
        if (decision !== 'retry') throw error;
      }
    }
    // Post-step classification never replays a dispatched action on recognition errors.
    if(options.afterStep){const decision=await options.afterStep(step,index);if(cancelled()||decision==='cancelled')return {outcome:'cancelled',completedSteps};if(decision==='skip'||decision==='retry-row')return {outcome:decision,completedSteps};}
    completedSteps = Math.max(completedSteps, Math.min(steps.length, index + 1));
    emit('step');
    index = next;
  }
  emit('sequence-complete', { percent: 100, completedSteps: steps.length, stepIndex: Math.max(0, steps.length - 1) });
  return { outcome: 'complete', completedSteps: steps.length };
}
module.exports = { validateVision, validateSequence, recognizeConfirmed, runSequence, cancellableDelay };
