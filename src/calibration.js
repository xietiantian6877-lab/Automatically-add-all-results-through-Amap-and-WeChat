const cursorRing = document.querySelector('#cursorRing');
const markers = document.querySelector('#markers');
let locked = false;
let count = 0;
let paused = false;

window.addEventListener('mousemove', (event) => {
  cursorRing.style.left = `${event.clientX}px`;
  cursorRing.style.top = `${event.clientY}px`;
});

window.addEventListener('click', async (event) => {
  if (locked || paused) return;
  locked = true;
  count += 1;
  const marker = document.createElement('div');
  marker.className = 'marker';
  marker.textContent = String(count);
  marker.style.left = `${event.clientX}px`;
  marker.style.top = `${event.clientY}px`;
  markers.append(marker);
  document.body.classList.add('waiting');
  try {
    await window.calibration.recordPoint({
      x: event.clientX / Math.max(1, window.innerWidth),
      y: event.clientY / Math.max(1, window.innerHeight),
      screenX: event.screenX,
      screenY: event.screenY
    });
  } catch (error) {
    marker.remove();
    count = Math.max(0, count - 1);
    document.body.title = String(error?.message || '点击未发出，请查看工作台提示');
  } finally {
    document.body.classList.remove('waiting');
    locked = false;
  }
});

window.calibration.onPaused((nextPaused) => {
  paused = nextPaused;
  document.body.classList.toggle('paused', paused);
});
