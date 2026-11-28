"""Disposable-window native click latency test. Never targets WeChat."""
import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[1]

class Process:
    def __init__(self, args):
        self.proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True, encoding='utf-8', errors='replace', creationflags=subprocess.CREATE_NO_WINDOW)
        self.events = queue.Queue()
        threading.Thread(target=self.read, daemon=True).start()
    def read(self):
        for line in self.proc.stdout:
            try: self.events.put((time.monotonic(), json.loads(line)))
            except ValueError: pass
    def send(self, value):
        self.proc.stdin.write(json.dumps(value) + '\n')
        self.proc.stdin.flush()
    def wait(self, event, timeout=40):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            stamp, value = self.events.get(timeout=max(.01, end-time.monotonic()))
            if value.get('event') == event: return stamp, value
        raise RuntimeError('Missing event ' + event)
    def close(self):
        if self.proc.poll() is None: self.proc.kill()
        self.proc.wait(timeout=5)

def main():
    dll = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'work/window-host/bin/Release/net8.0/GlxtWindowHost.dll'
    processes = []
    u = ctypes.WinDLL('user32', use_last_error=True)
    u.GetForegroundWindow.restype = wintypes.HWND
    u.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.c_void_p]
    u.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
    u.BringWindowToTop.argtypes = [wintypes.HWND]
    u.SetForegroundWindow.argtypes = [wintypes.HWND]
    u.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
    u.GetWindow.restype = wintypes.HWND
    u.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    u.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    u.WindowFromPoint.argtypes = [wintypes.POINT]
    u.WindowFromPoint.restype = wintypes.HWND
    u.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    u.GetAncestor.restype = wintypes.HWND
    u.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    u.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
    def diagnostics(h):
        rect = wintypes.RECT()
        u.GetWindowRect(h, ctypes.byref(rect))
        point = wintypes.POINT()
        u.GetCursorPos(ctypes.byref(point))
        target_point = wintypes.POINT(rect.left + round((rect.right-rect.left-1)*.67), rect.top + round((rect.bottom-rect.top-1)*.65))
        under = u.WindowFromPoint(target_point)
        return {'foreground': int(u.GetForegroundWindow() or 0), 'target': h,
                'rect': [rect.left, rect.top, rect.right, rect.bottom], 'cursor': [point.x,point.y],
                'plannedPoint': [target_point.x,target_point.y], 'windowAtPoint': int(under or 0),
                'rootAtPoint': int(u.GetAncestor(under, 2) or 0)}
    def focus(h):
        current = ctypes.windll.kernel32.GetCurrentThreadId()
        foreground = u.GetWindowThreadProcessId(u.GetForegroundWindow(), None)
        attached = foreground and current != foreground
        if attached: u.AttachThreadInput(current, foreground, True)
        try:
            u.BringWindowToTop(h)
            u.SetForegroundWindow(h)
        finally:
            if attached: u.AttachThreadInput(current, foreground, False)
        time.sleep(.3)
    ps = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
    try:
        handles = []
        for role in ('parent', 'target'):
            p = Process([ps, '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', str(ROOT/'work/vision-fixture.ps1'), role])
            processes.append(p)
            handles.append(int(p.wait('ready')[1]['handle']))
        parent, target = processes
        parent_handle, target_handle = handles
        host = Process([str(ROOT/'runtime/dotnet.exe'), str(dll), str(parent_handle)])
        processes.append(host)
        host.wait('ready')
        host.send({'action': 'bounds', 'x': 90, 'y': 100, 'width': 460, 'height': 320, 'scale': 1})
        host.send({'action': 'dock', 'handle': str(target_handle), 'autoReplace': False})
        host.wait('docked')
        time.sleep(.5)
        for virtual in ((False,) if '--physical-only' in sys.argv else (True, False)):
            u.ShowWindow(parent_handle, 9)
            u.ShowWindow(target_handle, 9)
            focus(target_handle)
            assert u.GetForegroundWindow() == target_handle, 'Target must be foreground before click'
            print(json.dumps({'before': diagnostics(target_handle)}), flush=True)
            start = time.monotonic()
            host.send({'action': 'click', 'requestId': 'virtual' if virtual else 'physical', 'x': .67, 'y': .65, 'virtual': virtual})
            try:
                stamp, event = target.wait('input', timeout=12)
                print(json.dumps({'mode': 'virtual' if virtual else 'physical', 'inputAfterMs': round((stamp-start)*1000), 'event': event}), flush=True)
                if '--verify-fixed' in sys.argv:
                    assert (stamp-start) < 1.5, ('slow input', event)
            except queue.Empty:
                print(json.dumps({'mode': 'virtual' if virtual else 'physical', 'inputMissing': True}), flush=True)
                if '--verify-fixed' in sys.argv: raise AssertionError('Fixed native click produced no fixture input')
            try:
                stamp, event = host.wait('click-complete', timeout=40)
                print(json.dumps({'mode': 'virtual' if virtual else 'physical', 'completeAfterMs': round((stamp-start)*1000), 'event': event}), flush=True)
                if '--verify-fixed' in sys.argv:
                    assert event.get('ok') and event.get('dispatched'), event
                    assert (stamp-start) < 1.5, ('slow acknowledgement', event)
            except queue.Empty:
                print(json.dumps({'mode': 'virtual' if virtual else 'physical', 'completionMissing': True}), flush=True)
            print(json.dumps({'after': diagnostics(target_handle)}), flush=True)
        if '--verify-fixed' in sys.argv:
            checks = []
            def reject(label, **values):
                start = time.monotonic()
                host.send({'action': 'click', 'requestId': label, 'x': .67, 'y': .65, 'virtual': False, **values})
                stamp, event = host.wait('click-complete', timeout=5)
                assert event.get('ok') is False, (label, event)
                assert (stamp-start) < 1.5, (label, 'slow rejection', event)
                checks.append({'label': label, 'elapsedMs': round((stamp-start)*1000), 'event': event})
            reject('expired', deadlineUtcMs=int(time.time()*1000)-1)
            host.send({'action': 'modal', 'requestId': 'hide', 'active': True})
            host.wait('modal-complete')
            reject('modal-hidden')
            host.send({'action': 'modal', 'requestId': 'show', 'active': False})
            host.wait('modal-complete')
            host.send({'action': 'background', 'active': True})
            time.sleep(.1)
            reject('background')
            host.send({'action': 'background', 'active': False})
            blocker = Process([ps, '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', str(ROOT/'work/vision-fixture.ps1'), 'parent'])
            processes.append(blocker)
            blocker_handle = int(blocker.wait('ready')[1]['handle'])
            focus(blocker_handle)
            reject('other-foreground')
            u.ShowWindow(parent_handle, 9)
            u.ShowWindow(target_handle, 9)
            u.SetWindowPos(blocker_handle, -1, 440, 365, 100, 100, 0x10 | 0x40)
            focus(target_handle)
            assert u.GetForegroundWindow() == target_handle, 'Occlusion test requires own target foreground'
            reject('point-occluded')
            host.send({'action': 'undock'})
            time.sleep(.1)
            reject('no-target')
            batch = [{'action': 'click', 'requestId': 'cancel-' + str(i), 'x': .67, 'y': .65} for i in range(1500)]
            batch += [{'action': 'cancel-click'}, {'action': 'click', 'requestId': 'after-cancel', 'x': .67, 'y': .65}]
            host.proc.stdin.write(''.join(json.dumps(command) + '\n' for command in batch))
            host.proc.stdin.flush()
            cancelled_count = 0
            for _ in range(1501):
                _, event = host.wait('click-complete', timeout=10)
                assert not event.get('ok') and not event.get('dispatched'), event
                cancelled_count += bool(event.get('cancelled'))
            assert event.get('requestId') == 'after-cancel' and not event.get('cancelled'), event
            assert cancelled_count > 0, 'No pending clicks were cancelled'
            checks.append({'label': 'queued-cancellation', 'cancelledQueuedCommands': cancelled_count,
                           'futureClickCancelled': event.get('cancelled')})
            time.sleep(.1)
            assert target.events.empty(), 'Rejected requests generated an unexpected target input'
            print(json.dumps({'rejectionChecks': checks}), flush=True)
        host.send({'action': 'stop'})
    finally:
        for p in reversed(processes): p.close()

if __name__ == '__main__': main()
