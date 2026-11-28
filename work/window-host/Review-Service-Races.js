'use strict';
// Isolated process-generation regression harness. No real child process is started.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const root = path.resolve(__dirname, '../..');
const children = [];
function fakeSpawn() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = child.stderr.setEncoding = () => {};
  child.stdin = new EventEmitter();
  child.writes = [];
  child.stdin.write = (data, encoding, callback) => { child.writes.push({ data, callback }); return true; };
  child.kill = () => { child.killed = true; };
  children.push(child);
  return child;
}
const sandbox = { module: { exports: {} }, setTimeout, clearTimeout, process,
  require(name) {
    if (name === 'node:child_process') return { spawn: fakeSpawn };
    if (name === 'node:fs') return { existsSync: () => true };
    return require(name);
  }
};
vm.runInNewContext(fs.readFileSync(path.join(root, 'src/vision-service.js'), 'utf8'), sandbox);
async function run() {
  const service = new sandbox.module.exports.VisionService(root);
  const oldRequest = service.request('recognize').catch(error => error.message);
  service.cancel();
  const newRequest = service.request('health').then(result => ({ resolved: result }), error => ({ rejected: error.message }));
  children[0].stdin.emit('error', new Error('late old stdin error'));
  children[0].emit('error', new Error('late old process error'));
  const stillAliveAfterOldEvents = service.process === children[1] && !children[1].killed;
  children[0].writes[0].callback(new Error('late old write callback error'));
  children[1].stdout.emit('data', JSON.stringify({ id: '2', ok: true, result: { health: 'ready' } }) + '\n');
  console.log(JSON.stringify({ stillAliveAfterOldEvents, newRequestResult: await newRequest, newProcessKilled: children[1].killed }, null, 2));
  await oldRequest;
  service.cancel();
}
run().catch(error => { console.error(error); process.exitCode = 1; });
