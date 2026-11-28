'use strict';
const EVENTS = { click: 'click-complete', 'read-text': 'window-text', 'vision-region': 'vision-region', modal: 'modal-complete' };
function hostError(message, code = 'HOST_DISCONNECTED') { const error = new Error(message); error.code = code; return error; }

class NativeHostClient {
  constructor(child, { onEvent = () => {}, onExit = () => {}, readyTimeoutMs = 10000 } = {}) {
    this.child = child; this.pending = new Map(); this.sequence = 0; this.closed = false; this.readyState = false; this.clickGeneration = 0;
    this.onEvent = onEvent; this.onExit = onExit; this.buffer = '';
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.ready.catch(() => {});
    this.readyTimer = setTimeout(() => {
      this.fail(hostError('微信窗口控制组件启动超时，请关闭其他 CCR 窗口后重新启动', 'HOST_START_TIMEOUT'));
      if (child.exitCode === null && !child.killed) child.kill();
    }, readyTimeoutMs);
    this.readyTimer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.receive(chunk));
    child.stdin.on('error', error => this.fail(hostError(`微信控制连接中断：${error.message}`)));
    child.on('error', error => this.fail(hostError(`无法启动微信窗口控制组件：${error.message}`)));
    child.on('exit', () => this.fail(hostError('微信窗口控制组件已退出，请重新嵌入微信')));
  }
  receive(chunk) {
    if (this.closed) return;
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.event === 'ready') {
        clearTimeout(this.readyTimer); this.readyState = true; this.resolveReady(true);
      }
      const request = this.pending.get(message.requestId);
      if (request && message.event === request.event) {
        this.pending.delete(message.requestId); clearTimeout(request.timer);
        if (message.ok === false) {
          const error = hostError(message.error || '微信窗口拒绝了这次操作', message.cancelled ? 'HOST_CANCELLED' : message.code || 'HOST_REJECTED');
          error.dispatched = message.dispatched;
          // Older bundled hosts report this pre-input check without a structured code.
          if(message.dispatched===false&&message.error==='请将微信操作台切换到前台，再执行操作。')error.code='FOREGROUND_PENDING';
          request.reject(error);
        }
        else request.resolve(message);
      }
      this.onEvent(message);
    }
  }
  send(command) {
    if (this.closed || !this.child.stdin.writable || this.child.exitCode !== null || this.child.killed) return false;
    try {
      // A false write return means buffered backpressure, not delivery failure.
      this.child.stdin.write(`${JSON.stringify(command)}\n`, 'utf8', error => { if (error && !this.closed) this.fail(hostError(`微信控制连接写入失败：${error.message}`)); });
      return true;
    } catch (error) { this.fail(hostError(`微信控制连接写入失败：${error.message}`)); return false; }
  }
  async request(action, payload = {}, { timeoutMs = 5000 } = {}) {
    const clickGeneration = this.clickGeneration;
    await this.ready;
    if (this.closed) throw hostError('微信窗口控制连接已关闭，请重新嵌入');
    if (action === 'click' && clickGeneration !== this.clickGeneration) throw hostError('点击已取消', 'HOST_CANCELLED');
    const event = EVENTS[action];
    if (!event) throw new Error(`不支持的窗口请求：${action}`);
    const requestId = `host-${Date.now()}-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        if (action === 'click') this.cancelClicks();
        reject(hostError(action === 'click' ? '窗口控制组件未返回点击结果，已停止并取消待执行点击。请关闭其他 CCR 窗口后重新嵌入微信' : '微信窗口控制组件响应超时，请重新嵌入微信', 'HOST_TIMEOUT'));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, event, action });
      if (!this.send({ ...payload, action, requestId, ...(action === 'click' ? { deadlineUtcMs: Date.now() + timeoutMs } : {}) })) {
        clearTimeout(timer); this.pending.delete(requestId); reject(hostError('微信嵌入程序未连接'));
      }
    });
  }
  cancelClicks() {
    this.clickGeneration++;
    this.send({ action: 'cancel-click' });
    for (const [id, request] of this.pending) if (request.action === 'click') {
      clearTimeout(request.timer); this.pending.delete(id); request.reject(hostError('点击已取消', 'HOST_CANCELLED'));
    }
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.readyTimer); this.rejectReady(error);
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear();
    if (this.child.exitCode === null && !this.child.killed) {
      try { if (this.child.stdin.writable) this.child.stdin.write('{"action":"cancel-click"}\n{"action":"stop"}\n', () => {}); } catch {}
      const child = this.child;
      const timer = setTimeout(() => { if (child.exitCode === null && !child.killed) child.kill(); }, 900);
      timer.unref?.();
    }
    this.onExit(error);
  }
}
module.exports = { NativeHostClient };
