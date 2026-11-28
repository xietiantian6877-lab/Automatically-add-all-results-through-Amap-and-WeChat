'use strict';

// Exercise the shipped renderer with synthetic rows only; never start Electron
// or read the user's saved state, workbooks, API keys, or recording data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src', 'renderer.js'), 'utf8');
const fields = ['微信已添加', '微信已发送', '无账号'];

function row(name, statuses = {}, city = '杭州') {
  return { 商户名称: name, 平台展示电话: '13800000000', 城市: city, 详细地址: '测试地址', ...statuses };
}

function fixture(rows, { query = '', tags = [], batchId = 'main' } = {}) {
  const elements = new Map(), messages = [], domChecks = [];
  const tagInputs = [...fields, 'untagged'].map(value => ({
    value, checked: false, dataset: { phoneTag: value, tagFilter: value }
  }));
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      value: '', textContent: '', innerHTML: '', hidden: false, disabled: false,
      checked: false, dataset: {}, style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      addEventListener() {}, setAttribute() {}, focus() {},
      querySelector() { return null; }, querySelectorAll() { return []; }
    });
    return elements.get(selector);
  }
  function queryAll(selector) {
    if (selector === '#phoneList input[type=checkbox]') return domChecks;
    if (/tag/i.test(selector)) return selector.includes(':checked')
      ? tagInputs.filter(input => input.checked) : tagInputs;
    return [];
  }
  const context = vm.createContext({
    CLASS_FIELDS: fields,
    crypto,
    document: { querySelector: element, querySelectorAll: queryAll, addEventListener() {} },
    window: { addEventListener() {}, ccr: { onDock() {}, onRecord() {}, onTask() {} } },
    ResizeObserver: class { observe() {} },
    setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; },
    fixtureRows: rows, fixtureBatchId: batchId, fixtureTags: tags, messages
  });
  const withoutStartup = source.replace(/^init\(\)\.catch\(.*\);\s*$/m, '');
  assert.notEqual(withoutStartup, source, 'test harness must remove the real application startup');
  vm.runInContext(withoutStartup, context, { filename: 'renderer.js' });
  vm.runInContext(`
    selectedBatch = { id: fixtureBatchId, rows: fixtureRows };
    state.batches = [selectedBatch];
    state.classificationRules = CLASS_FIELDS.map(field => ({ field, visible: true }));
    phoneTagFilters = new Set(fixtureTags);
    checkedPhoneKeys = new Set();
    updateRemarkPreview = () => {};
    updateVariableButtons = () => {};
    setRecordingUi = () => {};
    toast = message => messages.push(message);
    bind();
  `, context);
  element('#phoneFilter').value = query;
  const evaluate = code => vm.runInContext(code, context);
  return {
    context, elements, tagInputs, domChecks, messages, element, evaluate,
    names: () => JSON.parse(evaluate('JSON.stringify(visiblePhoneItems().map(item => item.r.商户名称))')),
    selectedNames: () => JSON.parse(evaluate('JSON.stringify(selectedPhoneRows().map(item => item.商户名称))')),
    selectedCount: () => evaluate('selectedPhoneRows().length'),
    selectIndexes(indexes) {
      context.fixtureIndexes = indexes;
      evaluate('for (const index of fixtureIndexes) checkedPhoneKeys.add(rowKey(fixtureRows[index], index));');
    },
    setTags(values) {
      context.fixtureTags = values;
      evaluate('phoneTagFilters = new Set(fixtureTags);');
    },
    toggleTag(value, checked) {
      const input = tagInputs.find(item => item.value === value);
      assert.ok(input, 'test tag must have a real checkbox');
      input.checked = checked;
      input.onchange();
    }
  };
}

const storedTagCombinations = Array.from({ length: 8 }, (_, mask) => row(
  `combination-${mask}`,
  Object.fromEntries(fields.map((field, bit) => [field, mask & (1 << bit) ? field : '']))
));

for (let mask = 0; mask < 8; mask++) {
  const tags = mask ? fields.filter((field, bit) => mask & (1 << bit)) : ['untagged'];
  test(`tag selection exactly matches stored combination ${mask}: ${tags.join(' + ')}`, () => {
    const app = fixture(storedTagCombinations);
    app.evaluate("checkedPhoneKeys.add('other:keep:0');");
    for (const tag of tags) app.toggleTag(tag, true);
    assert.deepEqual(app.names(), [`combination-${mask}`]);
    assert.deepEqual(app.selectedNames(), [`combination-${mask}`]);
    assert.equal(app.evaluate("checkedPhoneKeys.has('other:keep:0')"), true);
    assert.match(app.element('#phoneSelectionSummary').textContent, /筛选 1 条 · 已选 1 条/);
  });
}

test('untagged uses stored fields even when the tag badges are hidden', () => {
  const app = fixture([
    row('empty', { 微信已添加: '', 微信已发送: '', 无账号: '' }),
    row('unset'),
    row('false-values', { 微信已添加: false, 微信已发送: null, 无账号: 0 }),
    row('hidden-sent', { 微信已发送: '已发送' }),
    row('hidden-added', { 微信已添加: '已添加' }),
    row('hidden-no-account', { 无账号: '无账号' })
  ], { tags: ['untagged'] });
  app.evaluate('state.classificationRules.forEach(rule => rule.visible = false);');
  assert.deepEqual(app.names(), ['empty', 'unset', 'false-values']);
});

test('untagged and named tag checkboxes are mutually exclusive in both directions', () => {
  const app = fixture([
    row('empty'), row('sent', { 微信已发送: '已发送' }),
    row('added', { 微信已添加: '已添加' }),
    row('both', { 微信已添加: '已添加', 微信已发送: '已发送' })
  ]);
  const checkedTags = () => app.tagInputs.filter(input => input.checked).map(input => input.value);
  app.toggleTag('微信已发送', true);
  app.toggleTag('微信已添加', true);
  assert.deepEqual(app.selectedNames(), ['both']);
  app.toggleTag('untagged', true);
  assert.deepEqual(checkedTags(), ['untagged']);
  assert.deepEqual(app.names(), ['empty']);
  assert.deepEqual(app.selectedNames(), ['empty']);
  app.toggleTag('微信已发送', true);
  assert.deepEqual(checkedTags(), ['微信已发送']);
  assert.deepEqual(app.names(), ['sent']);
  assert.deepEqual(app.selectedNames(), ['sent']);
});

test('clearing tag filters restores all usable phone rows while invalid phone rows stay excluded', () => {
  const app = fixture([
    row('empty'), row('sent', { 微信已发送: '已发送' }),
    row('no-phone', { 平台展示电话: '' }),
    row('bad-phone', { 平台展示电话: '待补充', 无账号: '无账号' }),
    row('multiple-phones', { 平台展示电话: '13800000000;13900000000' })
  ], { tags: ['微信已发送'] });
  assert.deepEqual(app.names(), ['sent']);
  app.setTags([]);
  assert.deepEqual(app.names(), ['empty', 'sent', 'multiple-phones']);
});

test('status filters combine with the current keyword and batch without crossing batches', () => {
  const app = fixture([
    row('ALPHA', { 微信已发送: '已发送' }, '上海'),
    row('Alpha wrong status', { 微信已添加: '已添加' }, '上海'),
    row('Beta', { 微信已发送: '已发送' }, '北京')
  ], { tags: ['微信已发送'], query: ' alpha ' });
  assert.deepEqual(app.names(), ['ALPHA']);
  app.context.secondRows = [row('ALPHA second', { 微信已发送: '已发送' }, '深圳')];
  app.evaluate("state.batches.push({ id: 'second', rows: secondRows }); selectedBatch = state.batches[1];");
  assert.deepEqual(app.names(), ['ALPHA second']);
  app.element('#phoneFilter').value = '深圳';
  assert.deepEqual(app.names(), ['ALPHA second']);
});

test('select filtered replaces hidden selections in the current batch and keeps other batches intact', () => {
  const app = fixture([
    row('sent', { 微信已发送: '已发送' }), row('empty'),
    row('added', { 微信已添加: '已添加' })
  ], { tags: ['微信已发送'] });
  app.selectIndexes([1, 2]);
  app.evaluate("checkedPhoneKeys.add('other:retained:0'); selectFilteredPhones();");
  assert.deepEqual(app.selectedNames(), ['sent']);
  assert.equal(app.evaluate("checkedPhoneKeys.has('other:retained:0')"), true);
});

test('select all and invert operate on every filtered row beyond the 1000-row display limit', () => {
  const rows = Array.from({ length: 1307 }, (_, i) => row(`sent-${i}`, { 微信已发送: '已发送' }));
  rows.push(row('excluded', { 微信已添加: '已添加' }));
  const app = fixture(rows, { tags: ['微信已发送'] });
  app.element('#selectAllPhones').onclick();
  assert.equal(app.selectedCount(), 1307);
  assert.equal(app.evaluate('checkedPhoneKeys.has(rowKey(fixtureRows[1306], 1306))'), true);
  app.element('#invertPhones').onclick();
  assert.equal(app.selectedCount(), 0);
  app.element('#invertPhones').onclick();
  assert.equal(app.selectedCount(), 1307);
  assert.equal(app.selectedNames().includes('excluded'), false);
});

test('invert synchronizes visible checkbox edits before toggling and retains hidden selections', () => {
  const app = fixture([
    row('sent-one', { 微信已发送: '已发送' }),
    row('sent-two', { 微信已发送: '已发送' }), row('outside')
  ], { tags: ['微信已发送'] });
  app.selectIndexes([2]);
  app.domChecks.push({ checked: true, value: app.evaluate('rowKey(fixtureRows[0], 0)') });
  app.element('#invertPhones').onclick();
  assert.deepEqual(app.selectedNames(), ['sent-two', 'outside']);
});

test('quick untagged selection keeps the keyword and replaces previous selection and tag filters', () => {
  const app = fixture([
    row('Shanghai empty', {}, '上海'), row('Beijing empty', {}, '北京'),
    row('Shanghai sent', { 微信已发送: '已发送' }, '上海')
  ], { tags: ['微信已发送'], query: '上海' });
  app.selectIndexes([1, 2]);
  app.evaluate('selectUntaggedPhones();');
  assert.deepEqual(app.selectedNames(), ['Shanghai empty']);
  assert.deepEqual(app.names(), ['Shanghai empty']);
  assert.equal(app.element('#phoneFilter').value, '上海');
  assert.deepEqual(JSON.parse(app.evaluate('JSON.stringify([...phoneTagFilters])')), ['untagged']);
  assert.deepEqual(app.tagInputs.filter(input => input.checked).map(input => input.value), ['untagged']);
});

test('select filtered with no matches clears the current batch selection', () => {
  const app = fixture([row('sent', { 微信已发送: '已发送' }), row('empty')], {
    tags: ['无账号']
  });
  app.selectIndexes([0, 1]);
  app.evaluate("checkedPhoneKeys.add('other:keep:0'); selectFilteredPhones();");
  assert.deepEqual(app.selectedNames(), []);
  assert.equal(app.evaluate("checkedPhoneKeys.has('other:keep:0')"), true);
});

test('clear selection is limited to the current batch and leaves active filters unchanged', () => {
  const app = fixture([row('sent', { 微信已发送: '已发送' }), row('empty')], {
    tags: ['微信已发送'], query: 'sent'
  });
  app.selectIndexes([0, 1]);
  app.evaluate("checkedPhoneKeys.add('other:keep:0'); clearPhoneSelection();");
  assert.deepEqual(app.selectedNames(), []);
  assert.equal(app.evaluate("checkedPhoneKeys.has('other:keep:0')"), true);
  assert.deepEqual(app.names(), ['sent']);
});

test('selection summary counts matching, selected, and selected-outside-filter rows in the current batch', () => {
  const app = fixture([
    row('sent-one', { 微信已发送: '已发送' }),
    row('sent-two', { 微信已发送: '已发送' }),
    row('outside-one'), row('outside-two'), row('outside-three')
  ], { tags: ['微信已发送'] });
  app.selectIndexes([0, 2, 3]);
  app.evaluate("checkedPhoneKeys.add('other:ignore:0'); updatePhoneSelectionSummary();");
  const summaries = [...app.elements.values()].map(item => item.textContent).filter(Boolean).join('\n');
  assert.match(summaries, /筛选[^\d]*2/);
  assert.match(summaries, /已选[^\d]*3/);
  assert.match(summaries, /筛选外[^\d]*2/);
});

test('tag checkboxes immediately select the exact combination and reset clears the current batch', () => {
  const app = fixture([
    row('sent', { 微信已发送: '已发送' }),
    row('added', { 微信已添加: '已添加' }), row('empty'),
    row('both', { 微信已添加: '已添加', 微信已发送: '已发送' })
  ]);
  app.selectIndexes([2]);
  app.evaluate("checkedPhoneKeys.add('other:keep:0');");
  app.toggleTag('微信已发送', true);
  assert.deepEqual(app.names(), ['sent']);
  assert.deepEqual(app.selectedNames(), ['sent']);
  app.toggleTag('微信已添加', true);
  assert.deepEqual(app.names(), ['both']);
  assert.deepEqual(app.selectedNames(), ['both']);
  app.toggleTag('微信已发送', false);
  assert.deepEqual(app.names(), ['added']);
  assert.deepEqual(app.selectedNames(), ['added']);
  app.domChecks.push({ checked: true, value: app.evaluate('rowKey(fixtureRows[1], 1)') });
  app.element('#resetPhoneTags').onclick();
  assert.deepEqual(app.names(), ['sent', 'added', 'empty', 'both']);
  assert.deepEqual(app.selectedNames(), []);
  assert.equal(app.evaluate("checkedPhoneKeys.has('other:keep:0')"), true);
  assert.equal(app.tagInputs.some(input => input.checked), false);
});

test('unchecking the last tag clears selection while showing all valid rows', () => {
  const app = fixture([
    row('added', { 微信已添加: '已添加' }), row('empty'),
    row('no-phone', { 微信已添加: '已添加', 平台展示电话: '' })
  ]);
  app.evaluate("checkedPhoneKeys.add('other:keep:0');");
  app.toggleTag('微信已添加', true);
  assert.deepEqual(app.selectedNames(), ['added']);
  app.domChecks.push({ checked: true, value: app.evaluate('rowKey(fixtureRows[0], 0)') });
  app.toggleTag('微信已添加', false);
  assert.deepEqual(app.names(), ['added', 'empty']);
  assert.deepEqual(app.selectedNames(), []);
  assert.match(app.element('#phoneSelectionSummary').textContent, /筛选 2 条 · 已选 0 条/);
  assert.equal(app.evaluate("checkedPhoneKeys.has('other:keep:0')"), true);
});

test('exact tag auto-selection respects keywords and valid phones without admitting extra tags', () => {
  const app = fixture([
    row('Shanghai added', { 微信已添加: '已添加' }, '上海'),
    row('Shanghai both', { 微信已添加: '已添加', 微信已发送: '已发送' }, '上海'),
    row('Shanghai both second', { 微信已添加: '已添加', 微信已发送: '已发送' }, '上海'),
    row('Beijing both', { 微信已添加: '已添加', 微信已发送: '已发送' }, '北京'),
    row('Shanghai invalid', { 微信已添加: '已添加', 微信已发送: '已发送', 平台展示电话: '待补充' }, '上海'),
    row('Shanghai extra tag', { 微信已添加: '已添加', 微信已发送: '已发送', 无账号: '无账号' }, '上海'),
    row('Shanghai empty', {}, '上海')
  ], { query: '上海' });
  app.selectIndexes([3, 6]);
  app.toggleTag('微信已添加', true);
  app.toggleTag('微信已发送', true);
  assert.deepEqual(app.selectedNames(), ['Shanghai both', 'Shanghai both second']);
  assert.equal(app.selectedCount(), 2);
  assert.equal(app.element('#phoneFilter').value, '上海');
  assert.match(app.element('#phoneSelectionSummary').textContent, /筛选 2 条 · 已选 2 条/);
});

test('tag checkbox selects every matching row beyond the visible 1000-row limit', () => {
  const rows = Array.from({ length: 1307 }, (_, i) => row(`added-${i}`, { 微信已添加: '已添加' }));
  rows.push(row('excluded', { 微信已发送: '已发送' }));
  rows.push(row('excluded-both', { 微信已添加: '已添加', 微信已发送: '已发送' }));
  const app = fixture(rows);
  app.toggleTag('微信已添加', true);
  assert.equal(app.selectedCount(), 1307);
  assert.equal(app.evaluate('checkedPhoneKeys.has(rowKey(fixtureRows[1306], 1306))'), true);
  assert.equal(app.selectedNames().includes('excluded'), false);
  assert.equal((app.element('#phoneList').innerHTML.match(/class="phone-row"/g) || []).length, 1000);
  assert.match(app.element('#phoneSelectionSummary').textContent, /筛选 1307 条 · 已选 1307 条/);
});

test('untagged checkbox auto-selects and users can still uncheck an individual row', () => {
  const app = fixture([row('empty-one'), row('empty-two'), row('added', { 微信已添加: '已添加' })]);
  app.toggleTag('untagged', true);
  assert.deepEqual(app.selectedNames(), ['empty-one', 'empty-two']);
  app.domChecks.push({ checked: false, value: app.evaluate('rowKey(fixtureRows[0], 0)') });
  app.element('#phoneList').onchange();
  assert.deepEqual(app.selectedNames(), ['empty-two']);
  assert.equal(app.tagInputs.find(input => input.value === 'untagged').checked, true);
});

test('clear-selection button refreshes summary and disabled controls immediately', () => {
  const app = fixture([row('sent', { 微信已发送: '已发送' }), row('empty')]);
  app.selectIndexes([0, 1]);
  app.evaluate('renderPhones();');
  assert.equal(app.element('#clearPhoneSelection').disabled, false);
  app.element('#clearPhoneSelection').onclick();
  assert.equal(app.selectedCount(), 0);
  assert.match(app.element('#phoneSelectionSummary').textContent, /已选 0 条/);
  assert.equal(app.element('#clearPhoneSelection').disabled, true);
  assert.equal(app.element('#selectAllPhones').disabled, false);
});

test('empty batches render a zero summary and disable bulk actions', () => {
  const app = fixture([]);
  app.evaluate('selectedBatch = null; renderPhones();');
  assert.match(app.element('#phoneSelectionSummary').textContent, /筛选 0 条 · 已选 0 条/);
  for (const id of ['#selectAllPhones', '#invertPhones', '#clearPhoneSelection']) {
    assert.equal(app.element(id).disabled, true, id);
  }
});
