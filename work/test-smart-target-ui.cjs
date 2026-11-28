// Isolated renderer tests. No production app state, native host, or real mouse is used.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require('node:child_process').spawn(require('../node_modules/electron'), [__filename], { env, windowsHide: true, stdio: 'inherit' });
  child.on('exit', code => process.exit(code ?? 1));
} else {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', fs.mkdtempSync(path.join(root, 'work', 'smart-target-ui-profile-')));
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1200, height: 1000, webPreferences: { backgroundThrottling: false } });
    try {
      let html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
      html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
      html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, name) => `<style>${fs.readFileSync(path.join(root, 'src', name), 'utf8')}</style>`);
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      await win.webContents.executeJavaScript(fs.readFileSync(path.join(root, 'src/smart-macro-ui.js'), 'utf8') + '\n;void 0;');
      const result = await win.webContents.executeJavaScript(`(${async function () {
        const q = selector => document.querySelector(selector);
        const form = q('#visionForm'), field = name => form.elements.namedItem(name);
        const checks = [];
        function assert(value, description) { if (!value) throw new Error(description); checks.push(description); }
        function asset(name, width, height) {
          const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
          const ctx = canvas.getContext('2d'); ctx.fillStyle = '#182339'; ctx.fillRect(0, 0, width, height);
          ctx.fillStyle = '#17aa6c'; ctx.fillRect(width * .2, height * .2, width * .6, height * .6);
          ctx.fillStyle = '#fff'; ctx.font = '20px sans-serif'; ctx.fillText('目标按钮', width * .25, height * .5);
          return { path: 'data/vision-assets/' + name + '.png', name, width, height, dataUrl: canvas.toDataURL() };
        }
        const template = asset('template', 100, 60), capture = asset('capture', 1000, 600);
        let steps = [], locked = false, cropRequest = null, nextId = 0, saved = 0, modalOpen = false;
        window.ccr = {
          setVisionEditorOpen: async active => { modalOpen = active; },
          previewVisionImage: async () => template,
          importVisionImage: async () => template,
          captureVisionImage: async () => capture,
          saveVisionCrop: async request => { cropRequest = request; return asset('cropped', request.rect.width, request.rect.height); },
          testVisionStep: async () => ({ matched: true, score: .99, attempts: 1, hits: 1, targetResult: { matched: false, score: .25, reason: '当前画面没有这个按钮' } }),
          cancelVisionTest: async () => {}
        };
        const ui = window.createSmartMacroUi({
          newId: () => 'step-' + ++nextId, getSteps: () => steps, setSteps: value => { steps = value; },
          isLocked: () => locked, refreshLocks() {}, esc: text => String(text), toast() {},
          humanMessage: error => error?.message || String(error), saveNow: async () => { saved++; }
        });
        const image = q('#visionTargetImage');
        image.setPointerCapture = () => {}; image.hasPointerCapture = () => false;
        await ui.open(0);
        assert(field('targetMode').value === 'image', 'new steps default to live target image matching');
        assert(modalOpen && ui.isOpen(), 'opening editor keeps modal lock');
        await q('#visionTemplateUpload').onclick();
        await q('#visionTargetCapture').onclick();
        await image.decode();
        assert(!q('#visionCropTools').hidden, 'captured full screenshot enters crop selection');
        await form.onsubmit({ preventDefault() {} });
        assert(saved === 0 && /裁剪/.test(q('#visionResult').textContent), 'uncropped full screenshot cannot be saved in image mode');
        const bounds = image.getBoundingClientRect();
        assert(bounds.width > 0 && bounds.height > 0, 'target image has rendered dimensions');
        const event = (x, y) => ({ button: 0, pointerId: 7, clientX: bounds.left + bounds.width * x, clientY: bounds.top + bounds.height * y, preventDefault() {} });
        image.onpointerdown(event(.25, .25));
        image.onpointermove(event(.5, .5)); image.onpointerup(event(.5, .5));
        assert(!q('#visionCropApply').disabled, 'drag selection enables crop action');
        await q('#visionCropApply').onclick();
        assert(cropRequest.rect.x === 250 && cropRequest.rect.y === 150 && cropRequest.rect.width === 250 && cropRequest.rect.height === 150, 'crop maps preview coordinates to original screenshot pixels');
        assert(q('#visionCropTools').hidden && q('#visionPoint').hidden, 'cropping clears obsolete mouse point and exits crop mode');
        await image.decode();
        const croppedBounds = image.getBoundingClientRect();
        image.onclick({ clientX: croppedBounds.left + croppedBounds.width * .8, clientY: croppedBounds.top + croppedBounds.height * .6 });
        await q('#visionTest').onclick();
        assert(q('#visionResult').textContent.includes('条件识别成功') && q('#visionResult').textContent.includes('未找到操作目标') && q('#visionResult').classList.contains('error'), 'test distinguishes condition success from missing action target');
        await form.onsubmit({ preventDefault() {} });
        assert(saved === 1 && steps[0].targetMode === 'image' && steps[0].targetImage.width === 250, 'save records image mode and cropped target asset');
        assert(Math.abs(steps[0].target.x - .8) < 1e-8 && Math.abs(steps[0].target.y - .6) < 1e-8, 'save retains click point relative to cropped target');
        assert(!modalOpen && !ui.isOpen(), 'saving releases editor lock');
        steps[0].targetMode = 'region';
        await ui.open(0, true);
        assert(field('targetMode').value === 'region', 'editing preserves legacy region positioning');
        field('targetMode').value = 'anchor'; field('targetMode').onchange();
        assert([...field('missAction').options].find(o => o.value === 'left').disabled, 'anchor still disallows unanchored mouse actions on miss');
        field('targetMode').value = 'image'; field('targetMode').onchange();
        assert(![...field('missAction').options].find(o => o.value === 'left').disabled, 'image mode permits independently located target on miss');
        ui.progress({ status: 'recognizing', phase: 'target', stepIndex: 1, totalSteps: 3, completedSteps: 1, attempt: 2, maxAttempts: 3, hits: 1, confirmations: 2 });
        assert(q('#macroProgressLabel').textContent.includes('正在查找操作目标') && q('#macroProgressDetail').textContent.includes('目标查找 2/3'), 'progress separates target search from condition recognition');
        const beforeAlignmentHeight = q('#macroProgress').getBoundingClientRect().height;
        ui.progress({status:'aligning',stepIndex:1,totalSteps:3,completedSteps:1,percent:33});
        assert(q('#macroProgressLabel').textContent === '正在等待微信窗口自动对齐' && q('#macroProgressDetail').textContent.includes('可随时取消'), 'alignment wait explains automatic continuation and cancellation');
        assert(q('#macroProgressFill').style.width === '33%' && q('#macroProgressTrack').getAttribute('aria-valuenow') === '33', 'alignment preserves the current progress instead of resetting or completing');
        assert(q('#macroProgress').getBoundingClientRect().height === beforeAlignmentHeight, 'alignment status does not move the embedded window through layout changes');
        await ui.close();
        locked = true; await ui.open(1);
        assert(!ui.isOpen(), 'running-task lock continues to prevent editor opening');
        locked = false; steps[0].targetMode = 'image'; await ui.open(0, true);
        await q('#visionTargetCapture').onclick(); await image.decode();
        const preview = image.getBoundingClientRect();
        const previewEvent = (x, y) => ({ button: 0, pointerId: 8, clientX: preview.left + preview.width * x, clientY: preview.top + preview.height * y, preventDefault() {} });
        image.onpointerdown(previewEvent(.2, .2)); image.onpointermove(previewEvent(.8, .8)); image.onpointerup(previewEvent(.8, .8));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return checks;
      }.toString()})()`);
      fs.writeFileSync(path.join(__dirname, 'smart-target-crop-ui.png'), (await win.webContents.capturePage()).toPNG());
      process.stdout.write(JSON.stringify({ passed: result.length, checks: result }, null, 2) + '\n');
      app.exit(0);
    } catch (error) {
      fs.writeFileSync(path.join(__dirname, 'smart-target-ui-failure.png'), (await win.webContents.capturePage()).toPNG());
      process.stderr.write(error.stack + '\n'); app.exit(1);
    }
  });
}
