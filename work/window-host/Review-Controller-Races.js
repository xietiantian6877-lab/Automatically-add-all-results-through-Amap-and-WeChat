'use strict';
// Isolated review harness: all vision work, filesystem access and window calls are mocked.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'src/vision-controller.js'), 'utf8');
const calls = [];
class FakeVisionService {
  request(command) { calls.push({ command }); return Promise.resolve({ simulated: true }); }
  cancel() { calls.push({ cancelled: true }); }
}
const sandbox = {
  module: { exports: {} }, structuredClone, setTimeout,
  require(name) {
    if (name === 'node:fs/promises') return { access: async () => {} };
    if (name === './vision-service') return { VisionService: FakeVisionService };
    if (name === './macro-runner') return {};
    return require(name);
  }
};
vm.runInNewContext(source, sandbox, { filename: 'vision-controller.js' });
const region = { x: 100, y: 100, width: 500, height: 500, handle: '123', parentHandle: '456' };
let releaseRegion;
const handlers = new Map();
const controller = sandbox.module.exports.createVisionController({
  root, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  getRegion: () => new Promise(resolve => { releaseRegion = resolve; }),
  setModal: async () => { throw new Error('Simulated host timeout'); },
  isBusy: () => false
});
async function run() {
  const action = controller.performAction({
    type: 'vision', template: { path: 'data/vision-assets/test-template.png' },
    targetImage: { path: 'data/vision-assets/test-target.png' }
  }, { _region: region, match: { x: 1, y: 1 } }, { action: 'left' });
  controller.cancel();
  releaseRegion(region);
  try { await action; } catch (error) { calls.push({ actionRejected: error.message }); }
  try { await handlers.get('vision:editor-open')(null, true); } catch {}
  console.log(JSON.stringify({ actionRaceCalls: calls, editorLockedAfterFailedOpen: controller.isEditing() }, null, 2));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
