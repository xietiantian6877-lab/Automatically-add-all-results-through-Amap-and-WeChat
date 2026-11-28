'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

class VisionService {
  constructor(root) { this.root = root; this.process = null; this.pending = new Map(); this.serial = 0; }
  start() {
    if (this.process && this.process.exitCode === null && !this.process.killed) return;
    const executable = path.join(this.root, 'runtime', 'vision-python', 'python.exe');
    if (!fs.existsSync(executable)) throw new Error('智能识别运行环境缺失，请重新安装项目中的识别环境');
    const child = spawn(executable, ['-u', path.join(this.root, 'src', 'vision_worker.py')], { cwd: this.root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } });
    this.process = child;
    let buffer = '', stderr = '';
    const fail = error => { for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); } this.pending.clear(); };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const message = JSON.parse(line), request = this.pending.get(String(message.id));
          if (!request) continue;
          this.pending.delete(String(message.id)); clearTimeout(request.timer);
          if (message.ok) request.resolve(message.result);
          else {
            const error = new Error(message.error || '识别执行失败');
            error.code = message.code;
            error.dispatched = message.dispatched;
            request.reject(error);
          }
        } catch { /* Third-party startup output cannot be treated as a protocol response. */ }
      }
    });
    child.stdin.on('error', error => { if (this.process === child) fail(new Error(`识别进程连接失败：${error.message}`)); });
    child.on('error', error => { if (this.process === child) { this.process = null; fail(new Error(`无法启动识别环境：${error.message}`)); } });
    child.on('exit', code => { if (this.process === child) { this.process = null; fail(new Error(code === 0 ? '识别进程已关闭' : `识别进程已退出${stderr ? '，请检查识别环境依赖' : ''}`)); } });
  }
  request(command, payload = {}, timeout = 60000) {
    this.start();
    const child = this.process;
    const id = String(++this.serial);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.cancel('识别超时，已停止本次执行'), timeout);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, command, ...payload })}\n`, 'utf8', error => { if (error && this.process === child) this.cancel('识别进程连接中断'); });
    });
  }
  cancel(reason = '执行已取消') {
    const child = this.process; this.process = null;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error(reason)); }
    this.pending.clear();
    if (child && child.exitCode === null) child.kill();
  }
}
module.exports = { VisionService };
