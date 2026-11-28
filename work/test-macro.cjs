const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSequence, recognizeConfirmed, runSequence } = require('../src/macro-runner');
const base = () => ({ id: 'v', type: 'vision', template: { path: 'a.png' }, targetImage: { path: 'b.png' }, target: { x: .5, y: .6 }, targetMode: 'region', matchMode: 'image', threshold: .85, maxAttempts: 4, confirmations: 2, intervalMs: 100, delayMs: 0, onFound: { action: 'left' }, onNotFound: { action: 'skip' } });
const plain = id => ({ id, type: 'click', x: .4, y: .3, delayMs: 0 });
const noop = async () => {};
test('confirmation requires consecutive hits, resetting after a miss', async () => {
  const results = [true, false, true, true]; let calls = 0;
  const result = await recognizeConfirmed(base(), { recognize: async () => ({ matched: results[calls++], score: .9 }), delay: noop });
  assert.equal(result.matched, true); assert.equal(result.attempts, 4); assert.equal(result.hits, 2);
});
test('a final single hit does not satisfy two confirmations', async () => {
  const step = base(); step.maxAttempts = 2; let calls = 0;
  const result = await recognizeConfirmed(step, { recognize: async () => ({ matched: ++calls === 2 }), delay: noop });
  assert.equal(result.matched, false); assert.equal(result.hits, 1);
});
test('successful detection performs only selected branch then resumes recording', async () => {
  const events = [], actions = []; const step = base(); step.confirmations = 1;
  const result = await runSequence(validateSequence([step, plain('p')]), { recognize: async () => ({ matched: true }), performAction: async (_, __, branch) => actions.push(branch.action), executeRegular: async s => actions.push(s.id), onProgress: p => events.push(p), delay: noop });
  assert.deepEqual(actions, ['left', 'p']); assert.equal(result.outcome, 'complete'); assert.equal(events.at(-1).percent, 100);
});
test('missing match skips current sequence without running next steps', async () => {
  let actions = 0;
  const result = await runSequence(validateSequence([base(), plain('p')]), { recognize: async () => ({ matched: false }), performAction: async () => actions++, executeRegular: async () => actions++, delay: noop });
  assert.equal(result.outcome, 'skip'); assert.equal(actions, 0);
});
test('missing match can scroll in fixed region then continue', async () => {
  const step = base(); step.onNotFound = { action: 'scroll', scrollClicks: -5 }; const actions = [];
  const result = await runSequence(validateSequence([step, plain('p')]), { recognize: async () => ({ matched: false }), performAction: async (_, __, b) => actions.push(b), executeRegular: async s => actions.push(s.id), delay: noop });
  assert.equal(result.outcome, 'complete'); assert.deepEqual(actions, [{ action: 'scroll', scrollClicks: -5 }, 'p']);
});
test('goto uses stable ID after reordering and bypasses intermediate action', async () => {
  const step = base(); step.onFound = { action: 'goto', gotoStepId: 'destination' }; step.confirmations = 1; const actions = [];
  const result = await runSequence(validateSequence([step, plain('bypassed'), plain('destination')]), { recognize: async () => ({ matched: true }), performAction: noop, executeRegular: async s => actions.push(s.id), delay: noop });
  assert.equal(result.outcome, 'complete'); assert.deepEqual(actions, ['destination']);
});
test('deleted branch target fails validation before execution', () => {
  const step = base(); step.onFound = { action: 'goto', gotoStepId: 'gone' };
  assert.throws(() => validateSequence([step]), /跳转目标/);
});
test('backward goto is bounded and cannot run forever', async () => {
  const step = base(); step.onFound = { action: 'goto', gotoStepId: 'v' }; step.confirmations = 1; let calls = 0;
  await assert.rejects(() => runSequence(validateSequence([step]), { recognize: async () => { calls++; return { matched: true }; }, delay: noop }), /跳转次数过多/);
  assert.equal(calls, 100);
});
test('cancel during recognition never performs an action or reports completion', async () => {
  let cancelled = false, acted = false; const events = [];
  const result = await runSequence(validateSequence([base()]), { isCancelled: () => cancelled, recognize: async () => { cancelled = true; return { matched: true }; }, performAction: async () => { acted = true; }, onProgress: p => events.push(p), delay: noop });
  assert.equal(result.outcome, 'cancelled'); assert.equal(acted, false); assert.ok(events.every(p => p.percent < 100));
});
test('recognition infrastructure errors stop instead of taking not-found branch', async () => {
  let acted = false;
  await assert.rejects(() => runSequence(validateSequence([base()]), { recognize: async () => { throw new Error('窗口遮挡'); }, performAction: async () => { acted = true; }, delay: noop }), /窗口遮挡/);
  assert.equal(acted, false);
});
test('rejects malformed configs and anchor clicks on not-found', () => {
  let s = base(); s.confirmations = 5; assert.throws(() => validateSequence([s]), /连续确认/);
  s = base(); s.target.x = 1.1; assert.throws(() => validateSequence([s]), /横向位置/);
  s = base(); s.targetMode = 'anchor'; s.onNotFound.action = 'left'; assert.throws(() => validateSequence([s]), /未识别到/);
  s = base(); s.matchMode = 'image_text'; assert.throws(() => validateSequence([s]), /文字/);
});
test('manual final gate can skip without executing final action', async () => {
  const calls = [];
  const result = await runSequence(validateSequence([plain('a'), plain('b')]), { executeRegular: async s => calls.push(s.id), beforeStep: async (_, i) => i === 1 ? 'skip' : 'continue', delay: noop });
  assert.equal(result.outcome, 'skip'); assert.deepEqual(calls, ['a']);
});
test('zero delay is preserved and config serialization retains branches', () => {
  const steps = validateSequence(JSON.parse(JSON.stringify([base()])));
  assert.equal(steps[0].delayMs, 0); assert.equal(steps[0].onNotFound.action, 'skip');
});
