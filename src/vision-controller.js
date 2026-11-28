'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { VisionService } = require('./vision-service');
const { validateVision, recognizeConfirmed } = require('./macro-runner');

function createVisionController({ root, ipcMain, dialog, nativeImage, getWindow, getRegion, setModal, isBusy, onAlignment = () => {} }) {
  const service = new VisionService(root);
  const assetDir = path.join(root, 'data', 'vision-assets');
  let editorOpen = false, previewBusy = false, generation = 0;
  function checkGeneration(value) { if (value !== generation) throw new Error('执行已取消'); }
  function moved(error) { return ['WINDOW_MOVED', 'TARGET_MOVED', 'FOREGROUND_PENDING'].includes(error.code) && error.dispatched === false; }
  function sameRegion(a, b) { return a && b && ['x', 'y', 'width', 'height', 'handle', 'parentHandle'].every(key => a[key] === b[key]); }
  function replacedWindow() { return Object.assign(new Error('微信嵌入窗口已更换，请重新执行'), { code: 'WINDOW_REPLACED' }); }
  function verifyRegion(region, previous) {
    if (!previous) throw new Error('识别区域信息缺失，请重新执行识别');
    if (region.handle !== previous.handle || region.parentHandle !== previous.parentHandle) throw replacedWindow();
    if (!sameRegion(region, previous)) {
      const error = new Error('正在等待微信窗口自动对齐'); error.code = 'WINDOW_MOVED'; error.dispatched = false; throw error;
    }
  }
  async function alignmentPause(current) {
    checkGeneration(current);
    await new Promise(resolve => setTimeout(resolve, 120));
    checkGeneration(current);
  }
  async function alignedRequest(command, payload, current) {
    let aligning = false, originalRegion;
    try {
      for (;;) {
        checkGeneration(current);
        try {
          const region = await getRegion();
          checkGeneration(current);
          if (originalRegion && (region.handle !== originalRegion.handle || region.parentHandle !== originalRegion.parentHandle)) throw replacedWindow();
          originalRegion ||= region;
          const result = await service.request(command, { ...payload, region });
          checkGeneration(current);
          return { ...result, _region: region, _alignmentReset: aligning };
        } catch (error) {
          checkGeneration(current);
          if (!moved(error)) throw error;
          if (!aligning) { aligning = true; onAlignment(true); }
          await alignmentPause(current);
        }
      }
    } finally { if (aligning) onAlignment(false); }
  }
  function assetPath(asset) {
    if (typeof asset?.path !== 'string') throw new Error('识别图片路径无效');
    const resolved = path.resolve(root, asset.path), relative = path.relative(assetDir, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !/\.png$/i.test(resolved)) throw new Error('识别图片必须使用本项目保存的图片');
    return resolved;
  }
  async function workerStep(step) {
    const copy = structuredClone(step);
    if(copy.template?.path)copy.template.path=assetPath(copy.template);
    if(copy.targetImage?.path)copy.targetImage.path=assetPath(copy.targetImage);
    for (const file of [copy.template?.path, copy.targetImage?.path].filter(Boolean)) {
      try { await fs.access(file); } catch { throw new Error('识别图片已丢失，请重新上传并保存步骤'); }
    }
    return copy;
  }
  async function describe(file, name) {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) throw new Error('无法读取这张图片，请使用 PNG 或 JPG 图片');
    const size = image.getSize();
    return { path: path.relative(root, file).split(path.sep).join('/'), name: name || path.basename(file), ...size, dataUrl: image.toDataURL() };
  }
  function checkIdle() { if (isBusy()) throw new Error('请先完成录制或停止执行，再编辑智能识别'); }
  async function visibleDock(task) {
    checkIdle();
    if (previewBusy) throw new Error('当前识别测试尚未结束');
    previewBusy = true;
    const current = generation;
    try {
      const window = getWindow();
      if (window.isMinimized()) window.restore();
      window.focus();
      await setModal(false);
      checkGeneration(current);
      await new Promise(resolve => setTimeout(resolve, 350));
      checkGeneration(current);
      return await task(current);
    } finally {
      try { if (editorOpen) await setModal(true); } finally { previewBusy = false; }
    }
  }
  async function recognize(step) {
    const current = generation;
    const prepared = await workerStep(step);
    checkGeneration(current);
    return alignedRequest('recognize', { step: prepared }, current);
  }
  async function performAction(step, result, action, onAttempt = () => {}) {
    const current = generation;
    try {
      const region = await getRegion();
      checkGeneration(current);
      verifyRegion(region, result._region);
      const prepared = await workerStep(step);
      checkGeneration(current);
      if (step.targetMode === 'image') {
        const targetResult = await recognizeConfirmed(step, {
          isCancelled: () => current !== generation,
          onAttempt,
          recognize: async () => {
            checkGeneration(current);
            const targetRegion = await getRegion();
            checkGeneration(current);
            verifyRegion(targetRegion, region);
            return service.request('locate-target', { region: targetRegion, step: prepared });
          }
        });
        checkGeneration(current);
        if (!targetResult.matched) throw new Error(`在当前微信画面中未能确认鼠标操作目标（已检查 ${targetResult.attempts} 次）。${targetResult.reason || '请重新截取清晰、唯一的目标按钮图片'}，执行已停止`);
      }
      const finalRegion = await getRegion();
      checkGeneration(current);
      verifyRegion(finalRegion, region);
      let acted;
      try {
        acted = await service.request('act', { region: finalRegion, step: prepared, match: result.match, action }, 15000);
      } catch (error) {
        // A lost acknowledgment may follow a real click. Only an explicit
        // pre-input rejection permits automatic replay of this step.
        if (error.dispatched !== false) error.automaticRetryUnsafe = true;
        throw error;
      }
      checkGeneration(current);
      return acted;
    } catch (error) {
      checkGeneration(current);
      if (!moved(error)) throw error;
      onAlignment(true);
      try { await alignmentPause(current); }
      finally { onAlignment(false); }
      // Re-evaluate IF and confirmations before choosing an action at the new location.
      return { retryCondition: true };
    }
  }
  ipcMain.handle('vision:import-image', async () => {
    checkIdle();
    const choice = await dialog.showOpenDialog(getWindow(), { title: '选择识别图或鼠标位置图', properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'] }] });
    if (choice.canceled || !choice.filePaths[0]) return null;
    const source = choice.filePaths[0], stat = await fs.stat(source);
    if (stat.size > 25 * 1024 * 1024) throw new Error('图片不能超过 25 MB');
    const image = nativeImage.createFromPath(source), size = image.getSize();
    if (image.isEmpty() || size.width < 3 || size.height < 3 || size.width > 8192 || size.height > 8192) throw new Error('图片无效，宽高需在 3–8192 像素之间');
    await fs.mkdir(assetDir, { recursive: true });
    const file = path.join(assetDir, `${randomUUID()}.png`);
    await fs.writeFile(file, image.toPNG());
    return describe(file, path.basename(source));
  });
  ipcMain.handle('vision:preview-image', (_, asset) => describe(assetPath(asset), asset.name));
  ipcMain.handle('vision:save-crop', async (_, payload = {}) => {
    checkIdle();
    const source = assetPath(payload.asset), image = nativeImage.createFromPath(source);
    if (image.isEmpty()) throw new Error('原图片无法读取，请重新上传或截图');
    const size = image.getSize(), rect = payload.rect || {};
    if (!['x', 'y', 'width', 'height'].every(key => Number.isInteger(rect[key])) || rect.x < 0 || rect.y < 0 || rect.width < 8 || rect.height < 8 || rect.x + rect.width > size.width || rect.y + rect.height > size.height) throw new Error('请在图片内框选至少 8 × 8 像素的目标区域');
    const cropped = image.crop(rect);
    await fs.mkdir(assetDir, { recursive: true });
    const file = path.join(assetDir, `${randomUUID()}.png`);
    await fs.writeFile(file, cropped.toPNG());
    return describe(file, '操作目标局部图.png');
  });
  ipcMain.handle('vision:editor-open', async (_, open) => {
    if (open) checkIdle();
    editorOpen = !!open;
    try { await setModal(editorOpen && !previewBusy); }
    catch (error) { editorOpen = false; try { await setModal(false); } catch {} throw error; }
    return true;
  });
  ipcMain.handle('vision:capture-image', () => visibleDock(async current => {
    await fs.mkdir(assetDir, { recursive: true });
    checkGeneration(current);
    const file = path.join(assetDir, `${randomUUID()}.png`);
    await alignedRequest('capture', { path: file }, current);
    return describe(file, '微信区域截图.png');
  }));
  ipcMain.handle('vision:test-step', (_, rawStep) => visibleDock(async current => {
    const step = validateVision(structuredClone(rawStep));
    let result;
    try {
      result = await recognizeConfirmed(step, { recognize, isCancelled: () => current !== generation });
      if (step.targetMode === 'image' && !result.cancelled && current === generation) {
        const prepared = await workerStep(step);
        checkGeneration(current);
        result.targetResult = await recognizeConfirmed(step, {
          isCancelled: () => current !== generation,
          recognize: () => alignedRequest('locate-target', { step: prepared }, current)
        });
        if (result.targetResult.cancelled) result.cancelled = true;
      }
    }
    catch (error) { if (current !== generation) return { matched: false, cancelled: true, reason: '识别测试已取消' }; throw error; }
    const { _region, _alignmentReset, ...publicResult } = result;
    if (publicResult.targetResult) {
      const { _region: targetRegion, _alignmentReset: targetReset, ...targetResult } = publicResult.targetResult;
      publicResult.targetResult = targetResult;
    }
    return publicResult;
  }));
  ipcMain.handle('classification:test',(_,raw)=>visibleDock(async()=>{const {validateClassification}=require('./classification');const rule=validateClassification([{...raw,enabled:true,afterStepId:'test'}],[{id:'test'}])[0];const current=generation;return recognizeConfirmed(rule,{recognize,isCancelled:()=>generation!==current})}));
  ipcMain.handle('vision:cancel-test', () => { if (previewBusy) { generation++; service.cancel('识别测试已取消'); } return true; });
  return {
    recognize, performAction,
    isEditing: () => editorOpen || previewBusy,
    cancel: () => { generation++; service.cancel(); },
    async prepare(steps) { const current = generation; if (steps.some(s => s.type === 'vision')) { for (const step of steps) if (step.type === 'vision') { await workerStep(step); checkGeneration(current); } checkGeneration(current); await service.request('health'); } },
    close: () => { generation++; service.cancel('程序已关闭'); }
  };
}
module.exports = { createVisionController };
