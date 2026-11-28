'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateHeartbeat, heartbeatVisionSteps, createHeartbeat } = require('../src/recognition-heartbeat');
const steps = [{ id: 'first' }, { id: 'last' }];
const settings = overrides => validateHeartbeat({ enabled: true, maxAttempts: 1, ...overrides }, steps);

function fixture(overrides = {}, recognize = async () => ({ matched: true })) {
  let clock = 1000, cancelled = false;
  const progress = [], delays = [], calls = [];
  const options = {
    now: () => clock,
    isCancelled: () => cancelled,
    delay: async ms => { delays.push(ms); clock += ms; },
    recognize: async rule => { calls.push(rule.expectedText); return recognize(rule); },
    onProgress: event => progress.push(event)
  };
  const heartbeat = createHeartbeat(settings(overrides), options);
  return { heartbeat, progress, delays, calls, options, now: () => clock, cancel() { cancelled = true; } };
}

test('defaults are disabled, last-step based, and use the configured Chinese text', () => {
  const value = validateHeartbeat({}, steps);
  assert.equal(value.enabled, false);
  assert.equal(value.afterStepId, 'last');
  assert.deepEqual(value.expectedTexts, ['添加频繁']);
  assert.deepEqual(heartbeatVisionSteps(value), []);
});

test('texts accept lines or punctuation, trim and deduplicate without regex interpretation', () => {
  const value = settings({ expectedTexts: ' 添加频繁\n操作频繁，添加频繁; A.*B； 稍后再试 ' });
  assert.deepEqual(value.expectedTexts, ['添加频繁', '操作频繁', 'A.*B', '稍后再试']);
  const rules = heartbeatVisionSteps(value);
  assert.equal(rules.length, 4);
  assert.ok(rules.every(rule => rule.type === 'vision' && rule.matchMode === 'text' && !rule.template && !rule.targetImage));
});

test('validation rejects missing text, removed steps and invalid numeric settings', () => {
  for (const value of [
    { expectedTexts: '' }, { afterStepId: 'deleted' }, { maxAttempts: 0 }, { maxAttempts: 1.5 },
    { maxAttempts: 51 }, { confirmations: 2 }, { intervalMs: 99 }, { intervalMs: 10001 },
    { initialWaitMinutes: .01 }, { minWaitMinutes: 0 }, { initialWaitMinutes: 1441 },
    { initialWaitMinutes: 1, minWaitMinutes: 2 }, { expectedTexts: Array(21).fill(0).map((_, i) => String(i)) },
    { expectedTexts: 'a'.repeat(201) }
  ]) assert.throws(() => settings(value), JSON.stringify(value));
  assert.throws(() => validateHeartbeat(null, steps));
  assert.throws(() => validateHeartbeat([], steps));
});

test('disabled checks never call OCR or emit progress', async () => {
  const progress = [];
  const heartbeat = createHeartbeat(validateHeartbeat({}, []), {
    recognize: async () => { throw new Error('disabled checks must not recognize'); },
    onProgress: event => progress.push(event)
  });
  assert.equal(await heartbeat.check(), 'continue');
  assert.deepEqual(progress, []);
});

test('disabled heartbeat ignores inconsistent waiting settings and removed checkpoints', async () => {
  const value = validateHeartbeat({ enabled: false, initialWaitMinutes: 1, minWaitMinutes: 5, afterStepId: 'deleted' }, steps);
  assert.equal(value.enabled, false);
  assert.equal(value.initialWaitMinutes, 1);
  assert.equal(value.minWaitMinutes, 1);
  assert.equal(value.afterStepId, 'deleted');
  assert.equal(await createHeartbeat(value).check(), 'continue');
});

test('disabled heartbeat normalizes invalid unused fields without preventing a normal task', async () => {
  const value = validateHeartbeat({
    enabled: false, maxAttempts: 0, confirmations: 100, intervalMs: 'invalid',
    initialWaitMinutes: -5, minWaitMinutes: Infinity, expectedTexts: 'x'.repeat(201)
  }, steps);
  assert.equal(value.maxAttempts, 3);
  assert.equal(value.confirmations, 1);
  assert.equal(value.intervalMs, 600);
  assert.equal(value.initialWaitMinutes, 5);
  assert.equal(value.minWaitMinutes, 1);
  assert.equal(value.expectedTexts[0].length, 200);
  assert.equal(await createHeartbeat(value).check(), 'continue');
  const short = validateHeartbeat({ enabled: false, maxAttempts: 1, confirmations: 2, initialWaitMinutes: .1 }, steps);
  assert.equal(short.confirmations, 1);
  assert.equal(short.minWaitMinutes, .1);
});

test('blocked retries halve 5 -> 2.5 -> 1.25 -> 1 -> 1 minutes and remain cancellable slices', async () => {
  const app = fixture();
  const waiting = [];
  for (let i = 0; i < 5; i++) {
    const start = app.progress.length, startedAt = app.now();
    assert.equal(await app.heartbeat.check(), 'retry-row');
    const events = app.progress.slice(start).filter(event => event.status === 'heartbeat-waiting');
    waiting.push(events[0].waitMs);
    assert.equal(events[0].waitUntil, startedAt + events[0].waitMs);
    assert.ok(events.every(event => event.remainingMs > 0 && event.nextWaitMs >= 60000));
    assert.equal(app.progress.at(-1).status, 'heartbeat-retrying');
    assert.equal(app.progress.at(-1).waitUntil, null);
  }
  assert.deepEqual(waiting, [300000, 150000, 75000, 60000, 60000]);
  assert.ok(app.delays.every(ms => ms > 0 && ms <= 1000));
});

test('an all-clear account check resets the initial waiting interval', async () => {
  let blocked = true;
  const app = fixture({}, async () => ({ matched: blocked }));
  await app.heartbeat.check();
  blocked = false;
  assert.equal(await app.heartbeat.check(), 'continue');
  assert.equal(app.progress.at(-1).status, 'heartbeat-clear');
  blocked = true;
  const start = app.progress.length;
  assert.equal(await app.heartbeat.check(), 'retry-row');
  assert.equal(app.progress.slice(start).find(event => event.status === 'heartbeat-waiting').waitMs, 300000);
});

test('each account controller starts its own initial interval', async () => {
  const first = fixture(), second = fixture();
  await first.heartbeat.check();
  await first.heartbeat.check();
  await second.heartbeat.check();
  assert.equal(second.progress.find(event => event.status === 'heartbeat-waiting').waitMs, 300000);
});

test('every configured text is checked until one independently reaches its confirmation count', async () => {
  let secondHits = 0;
  const app = fixture({ expectedTexts: ['添加频繁', '操作频繁'], maxAttempts: 3, confirmations: 2 }, async rule => ({ matched: rule.expectedText === '操作频繁' && ++secondHits > 0 }));
  assert.equal(await app.heartbeat.check(), 'retry-row');
  assert.deepEqual(app.calls, ['添加频繁', '添加频繁', '添加频繁', '操作频繁', '操作频繁']);
  assert.equal(app.progress.find(event => event.status === 'heartbeat-waiting').heartbeatText, '操作频繁');
});

test('interrupted confirmation streak does not trigger a wait', async () => {
  const answers = [true, false, true];
  const app = fixture({ maxAttempts: 3, confirmations: 2 }, async () => ({ matched: answers.shift() }));
  assert.equal(await app.heartbeat.check(), 'continue');
  assert.equal(app.calls.length, 3);
  assert.equal(app.progress.some(event => event.status === 'heartbeat-waiting'), false);
});

test('recognition failures propagate without marking the account normal or waiting', async () => {
  const failure = new Error('OCR unavailable');
  const app = fixture({}, async () => { throw failure; });
  await assert.rejects(app.heartbeat.check(), error => error === failure);
  assert.equal(app.progress.some(event => ['heartbeat-clear', 'heartbeat-waiting'].includes(event.status)), false);
});

test('already cancelled checks do not call OCR', async () => {
  const app = fixture(); app.cancel();
  assert.equal(await app.heartbeat.check(), 'cancelled');
  assert.deepEqual(app.calls, []);
});

test('cancel during OCR or a cancelled worker result never schedules a retry', async () => {
  const app = fixture({}, async () => { app.cancel(); return { matched: true }; });
  assert.equal(await app.heartbeat.check(), 'cancelled');
  assert.deepEqual(app.delays, []);
  const workerCancelled = fixture({}, async () => ({ cancelled: true, matched: false }));
  assert.equal(await workerCancelled.heartbeat.check(), 'cancelled');
  assert.deepEqual(workerCancelled.delays, []);
});

test('cancel during waiting exits after the current short slice with no retry event', async () => {
  let cancelled = false, calls = 0;
  const progress = [];
  const heartbeat = createHeartbeat(settings(), {
    recognize: async () => ({ matched: true }),
    isCancelled: () => cancelled,
    delay: async ms => { assert.ok(ms <= 1000); calls++; cancelled = true; },
    onProgress: event => progress.push(event)
  });
  assert.equal(await heartbeat.check(), 'cancelled');
  assert.equal(calls, 1);
  assert.equal(progress.some(event => event.status === 'heartbeat-retrying'), false);
});

test('a normal macro replay may embed a different window before the next check', async () => {
  let handle = 10;
  const app = fixture({}, async () => ({ matched: true, _region: { handle, parentHandle: 1 } }));
  assert.equal(await app.heartbeat.check(), 'retry-row');
  handle = 20;
  const start = app.progress.length;
  assert.equal(await app.heartbeat.check(), 'retry-row');
  assert.equal(app.progress.slice(start).find(event => event.status === 'heartbeat-waiting').waitMs, 150000);
});

test('window replacement across text probes within one check is terminal', async () => {
  let handle = 0;
  const app = fixture({ expectedTexts: ['添加频繁', '操作频繁'] }, async () => ({ matched: false, _region: { handle: ++handle, parentHandle: 1 } }));
  await assert.rejects(app.heartbeat.check(), error => error.code === 'WINDOW_REPLACED');
  assert.equal(app.progress.some(event => event.status === 'heartbeat-clear'), false);
});

test('minimum interval and decimal minutes are preserved precisely', async () => {
  const app = fixture({ initialWaitMinutes: .3, minWaitMinutes: .1 });
  const waits = [];
  for (let i = 0; i < 3; i++) {
    const start = app.progress.length;
    await app.heartbeat.check();
    waits.push(app.progress.slice(start).find(event => event.status === 'heartbeat-waiting').waitMs);
  }
  assert.deepEqual(waits, [18000, 9000, 6000]);
});
