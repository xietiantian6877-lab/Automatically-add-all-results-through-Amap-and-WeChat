'use strict';
const { recognizeConfirmed } = require('./macro-runner');
const STATUS_FIELDS = ['微信已添加', '微信已发送', '无账号'];
function validateClassification(input, steps) {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > 100) throw new Error('识别分类规则最多 100 条');
  return input.filter(rule => rule.enabled !== false).map(rule => {
    if (!STATUS_FIELDS.includes(rule.field)) throw new Error('识别分类标签无效');
    if (!steps.some(step => step.id === rule.afterStepId)) throw new Error(`分类“${rule.field}”的触发步骤已不存在，请重新设置`);
    const attempts = Number(rule.maxAttempts ?? 3), interval = Number(rule.intervalMs ?? 600), threshold = Number(rule.threshold ?? .85);
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 50 || !Number.isInteger(interval) || interval < 100 || interval > 10000 || !Number.isFinite(threshold) || threshold < .5 || threshold > 1) throw new Error('分类识别次数、间隔或相似度无效');
    const mode = rule.matchMode || 'text';
    if (!['text','image','image_text'].includes(mode)) throw new Error('分类识别方式无效');
    if (mode !== 'image' && !String(rule.expectedText || '').trim()) throw new Error(`请填写“${rule.field}”的识别文字`);
    if (mode !== 'text' && !rule.template?.path) throw new Error(`请上传“${rule.field}”的识别图片`);
    return { ...rule, maxAttempts: attempts, intervalMs: interval, threshold, matchMode: mode, confirmations: 1, type: 'vision', id: rule.id || `class-${rule.field}`, targetMode: 'region', target: { x: .5, y: .5 } };
  });
}
async function classifyAfterStep(rules, step, options) {
  const matches = {};
  for (const rule of rules.filter(rule => rule.afterStepId === step.id)) {
    if (options.isCancelled()) return matches;
    const result = await recognizeConfirmed(rule, { recognize: options.recognize, isCancelled: options.isCancelled, delay: options.delay,
      onAttempt: progress => options.onProgress?.({ ...progress, classificationField: rule.field }) });
    if (options.isCancelled() || result.cancelled) return matches;
    if (result.matched) {
      matches[rule.field] = rule.field.replace(/^微信/, '');
      await options.onMatch(rule.field, matches[rule.field]);
    }
  }
  return matches;
}
module.exports = { STATUS_FIELDS, validateClassification, classifyAfterStep };
