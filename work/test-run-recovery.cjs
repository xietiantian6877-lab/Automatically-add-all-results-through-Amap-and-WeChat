'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { recognizeConfirmed, runSequence, validateSequence } = require('../src/macro-runner');
const noop = async () => {};
const plain = id => ({ id, label: id, type: 'click', x: .4, y: .3, delayMs: 0 });
const vision = (overrides = {}) => ({
  id: 'condition', type: 'vision', template: { path: 'condition.png' },
  targetImage: { path: 'target.png' }, target: { x: .5, y: .5 },
  targetMode: 'region', matchMode: 'image', threshold: .85,
  maxAttempts: 2, confirmations: 1, intervalMs: 100, delayMs: 0,
  onFound: { action: 'left' }, onNotFound: { action: 'right' }, ...overrides
});

test('retry resumes only the failing step and preserves its completed manual confirmation', async () => {
  const calls = [], gates = [], completed = [], progress = [], errors = [];
  let failures = 0;
  const result = await runSequence(validateSequence([plain('first'), plain('second'), plain('third')]), {
    beforeStep: async (step, index) => { gates.push([step.id, index]); return 'continue'; },
    executeRegular: async step => {
      calls.push(step.id);
      if (step.id === 'second' && failures++ === 0) throw new Error('temporary failure');
    },
    onStepError: async (error, step, index) => { errors.push([error.message, step.id, index]); return 'retry'; },
    onStepComplete: async (step, index) => completed.push([step.id, index]),
    onProgress: event => progress.push(event), delay: noop
  });
  assert.deepEqual(result, { outcome: 'complete', completedSteps: 3 });
  assert.deepEqual(calls, ['first', 'second', 'second', 'third']);
  assert.deepEqual(gates, [['first', 0], ['second', 1], ['third', 2]]);
  assert.deepEqual(completed, [['first', 0], ['second', 1], ['third', 2]]);
  assert.deepEqual(errors, [['temporary failure', 'second', 1]]);
  assert.deepEqual(progress.filter(event => event.stepIndex === 1 && event.stepLabel !== undefined).map(event => event.completedSteps), [1, 1]);
  assert.equal(progress.filter(event => event.status === 'sequence-complete').length, 1);
  assert.equal(progress.at(-1).percent, 100);
});

test('recognition and mouse failures both recover at the same condition step', async () => {
  const calls = [], completed = [];
  let recognitions = 0, actions = 0;
  const result = await runSequence(validateSequence([plain('first'), vision(), plain('last')]), {
    executeRegular: async step => calls.push(step.id),
    recognize: async () => {
      if (++recognitions === 1) throw new Error('recognition unavailable');
      return { matched: true };
    },
    performAction: async () => { if (++actions === 1) throw new Error('mouse unavailable'); },
    onStepError: async error => { calls.push(error.message); return 'retry'; },
    onStepComplete: step => completed.push(step.id), delay: noop
  });
  assert.equal(result.outcome, 'complete');
  assert.equal(recognitions, 3);
  assert.equal(actions, 2);
  assert.deepEqual(calls, ['first', 'recognition unavailable', 'mouse unavailable', 'last']);
  assert.deepEqual(completed, ['first', 'condition', 'last']);
});

test('retry after a miss pause obtains fresh recognition and never executes the stale missing branch', async () => {
  const actions = [], notifications = [], progress = [];
  let calls = 0;
  const step = vision({ maxAttempts: 1 });
  const result = await runSequence(validateSequence([step]), {
    recognize: async () => ({ matched: ++calls === 2 }),
    onRecognitionResult: async (observedStep, result, info) => {
      notifications.push([observedStep.id, result.matched, info.attempt, info.hits]);
      return result.matched ? undefined : 'retry';
    },
    performAction: async (_, result, branch) => actions.push([result.matched, branch.action]),
    onProgress: event => progress.push(event), delay: noop
  });
  assert.equal(result.outcome, 'complete');
  assert.deepEqual(actions, [[true, 'left']]);
  assert.deepEqual(notifications, [['condition', false, 1, 0], ['condition', true, 1, 1]]);
  assert.ok(progress.every(event => event.branch !== 'notFound'));
});

test('recognition hook sees every actual result and retry resets consecutive confirmations', async () => {
  let calls = 0;
  const observed = [];
  const result = await recognizeConfirmed(vision({ confirmations: 2 }), {
    recognize: async () => ({ matched: true, sample: ++calls }),
    onRecognitionResult: async (_, sample, info) => {
      observed.push([sample.sample, info.attempt, info.hits]);
      return sample.sample === 1 ? 'retry' : undefined;
    }, delay: noop
  });
  assert.equal(result.matched, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.hits, 2);
  assert.deepEqual(observed, [[1, 1, 1], [2, 1, 1], [3, 2, 2]]);
});

test('recognition hook skip and cancellation bypass every branch action and remaining step', async () => {
  for (const decision of ['skip', 'cancelled']) {
    const completed = [], progress = [];
    let recognized = 0;
    const result = await runSequence(validateSequence([plain('first'), vision(), plain('last')]), {
      executeRegular: async step => assert.equal(step.id, 'first'),
      recognize: async () => { recognized++; return { matched: true }; },
      onRecognitionResult: async () => decision,
      performAction: async () => assert.fail('No branch may run after control decision'),
      onStepComplete: step => completed.push(step.id),
      onProgress: event => progress.push(event), delay: noop
    });
    assert.equal(result.outcome, decision);
    assert.equal(result.completedSteps, 1);
    assert.equal(recognized, 1);
    assert.deepEqual(completed, ['first']);
    assert.ok(progress.every(event => event.percent < 100));
  }
});

test('error hook skip and cancellation preserve completed progress without subsequent actions', async () => {
  for (const decision of ['skip', 'cancelled']) {
    const actions = [], completed = [], progress = [];
    const result = await runSequence(validateSequence([plain('first'), plain('failure'), plain('last')]), {
      executeRegular: async step => { actions.push(step.id); if (step.id === 'failure') throw new Error('failed'); },
      onStepError: async () => decision,
      onStepComplete: step => completed.push(step.id),
      onProgress: event => progress.push(event), delay: noop
    });
    assert.deepEqual(result, { outcome: decision, completedSteps: 1 });
    assert.deepEqual(actions, ['first', 'failure']);
    assert.deepEqual(completed, ['first']);
    assert.ok(progress.every(event => event.percent < 100));
  }
});

test('cancellation wins over hook retry or skip and also over recovery-hook errors', async () => {
  for (const response of ['retry', 'skip', 'throw']) {
    let cancelled = false, calls = 0;
    const result = await runSequence(validateSequence([plain('failure')]), {
      isCancelled: () => cancelled,
      executeRegular: async () => { calls++; throw new Error('failed'); },
      onStepError: async () => { cancelled = true; if (response === 'throw') throw new Error('closed'); return response; },
      delay: noop
    });
    assert.deepEqual(result, { outcome: 'cancelled', completedSteps: 0 });
    assert.equal(calls, 1);
  }
  let cancelled = false, actions = 0, hooks = 0;
  const result = await runSequence(validateSequence([vision()]), {
    isCancelled: () => cancelled,
    recognize: async () => ({ matched: true }),
    onRecognitionResult: async () => { hooks++; cancelled = true; return 'retry'; },
    performAction: async () => actions++, delay: noop
  });
  assert.equal(result.outcome, 'cancelled');
  assert.equal(actions, 0);
  assert.equal(hooks, 1);
});

test('already-cancelled failures never request recovery', async () => {
  let cancelled = false, hooks = 0;
  const result = await runSequence(validateSequence([plain('failure')]), {
    isCancelled: () => cancelled,
    executeRegular: async () => { cancelled = true; throw new Error('cancelled'); },
    onStepError: async () => { hooks++; return 'retry'; }, delay: noop
  });
  assert.equal(result.outcome, 'cancelled');
  assert.equal(hooks, 0);
});

test('error retries do not spend goto visits and successful revisits report completion', async () => {
  let attempts = 0, completed = 0;
  const result = await runSequence(validateSequence([plain('failure')]), {
    executeRegular: async () => { if (++attempts <= 125) throw new Error('temporary'); },
    onStepError: async () => 'retry', onStepComplete: () => completed++, delay: noop
  });
  assert.equal(result.outcome, 'complete');
  assert.equal(attempts, 126);
  assert.equal(completed, 1);

  let recognitions = 0;
  const steps = validateSequence([vision({ onFound: { action: 'goto', gotoStepId: 'condition' } })]);
  await assert.rejects(runSequence(steps, {
    recognize: async () => { recognitions++; return { matched: true }; },
    onStepError: async () => assert.fail('Goto loop limit remains terminal'),
    onStepComplete: () => completed++, delay: noop
  }), /跳转次数过多/);
  assert.equal(recognitions, 100);
  assert.equal(completed, 101);
});

test('failed manual gate can recover and a successful gate is not repeated after action failure', async () => {
  let gates = 0, actions = 0;
  const result = await runSequence(validateSequence([plain('one')]), {
    beforeStep: async () => { if (++gates === 1) throw new Error('gate unavailable'); return 'continue'; },
    executeRegular: async () => { if (++actions === 1) throw new Error('temporary'); },
    onStepError: async () => 'retry', delay: noop
  });
  assert.equal(result.outcome, 'complete');
  assert.equal(gates, 2);
  assert.equal(actions, 2);
});

test('omitted and unrecognized recovery decisions preserve the original error', async () => {
  const error = new Error('original failure');
  for (const extra of [{}, { onStepError: async () => undefined }, { onStepError: async () => 'invalid' }]) {
    await assert.rejects(runSequence(validateSequence([plain('failure')]), {
      executeRegular: async () => { throw error; }, delay: noop, ...extra
    }), actual => actual === error);
  }
});
