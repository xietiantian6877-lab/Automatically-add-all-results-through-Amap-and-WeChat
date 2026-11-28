"""End-to-end test using disposable fixture windows only. Never targets WeChat."""
import ctypes
from ctypes import wintypes
import importlib.util
import json
from pathlib import Path
import queue
import subprocess
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("vision_worker", ROOT / "src" / "vision_worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class Process:
    def __init__(self, args):
        self.proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True, encoding="utf-8", errors="replace", creationflags=subprocess.CREATE_NO_WINDOW)
        self.events = queue.Queue()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.proc.stdout:
            try:
                self.events.put(json.loads(line))
            except ValueError:
                pass

    def send(self, value):
        self.proc.stdin.write(json.dumps(value) + "\n")
        self.proc.stdin.flush()

    def wait(self, event, request=None, timeout=15):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            try:
                value = self.events.get(timeout=max(.01, until-time.monotonic()))
            except queue.Empty:
                break
            if value.get("event") == event and (request is None or value.get("requestId") == request):
                return value
        raise AssertionError(f"No {event} event (process exit {self.proc.poll()})")

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait(timeout=5)


def main():
    processes = []
    host = None
    user32 = ctypes.WinDLL("user32")
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
    user32.GetWindow.restype = wintypes.HWND
    user32.IsChild.argtypes = [wintypes.HWND, wintypes.HWND]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.c_void_p]
    user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
    user32.BringWindowToTop.argtypes = [wintypes.HWND]
    def focus_fixture(handle):
        current_thread = ctypes.windll.kernel32.GetCurrentThreadId()
        foreground_thread = user32.GetWindowThreadProcessId(user32.GetForegroundWindow(), None)
        attached = foreground_thread and current_thread != foreground_thread
        if attached:
            user32.AttachThreadInput(current_thread, foreground_thread, True)
        try:
            user32.BringWindowToTop(handle)
            user32.SetForegroundWindow(handle)
        finally:
            if attached:
                user32.AttachThreadInput(current_thread, foreground_thread, False)
        time.sleep(.15)
    powershell = str(Path("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"))
    try:
        parent = Process([powershell, "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", str(ROOT / "work/vision-fixture.ps1"), "parent"])
        processes.append(parent)
        parent_handle = int(parent.wait("ready")["handle"])
        target = Process([powershell, "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", str(ROOT / "work/vision-fixture.ps1"), "target"])
        processes.append(target)
        target_handle = int(target.wait("ready")["handle"])
        host = Process([str(ROOT / "runtime/dotnet.exe"), str(ROOT / "work/window-host/bin/Release/net8.0/GlxtWindowHost.dll"), str(parent_handle)])
        processes.append(host)
        host.wait("ready")
        host.send({"action": "bounds", "x": 90, "y": 100, "width": 460, "height": 320, "scale": 1})
        host.send({"action": "dock", "handle": str(target_handle), "autoReplace": False})
        host.wait("docked")
        time.sleep(.5)
        focus_fixture(target_handle)
        host.send({"action": "vision-region", "requestId": "live-region"})
        message = host.wait("vision-region", "live-region")
        assert message["ok"], message
        region = message["region"]
        assert user32.GetWindow(target_handle, 4) == parent_handle, "Native host failed to set owner"
        assert not user32.IsChild(parent_handle, target_handle), "Fixture must reproduce owned top-level docking"
        captured = worker.capture_region(region)
        with tempfile.TemporaryDirectory(prefix="ccr-fixture-") as temp:
            reference = Path(temp) / "fixture.png"
            template = Path(temp) / "template.png"
            worker.cv2.imencode(".png", captured)[1].tofile(str(reference))
            worker.cv2.imencode(".png", captured[70:180, 20:160])[1].tofile(str(template))
            step = {"matchMode": "image", "template": {"path": str(template)}, "threshold": .98,
                    "targetMode": "anchor", "targetImage": {"path": str(reference)}, "target": {"x": .67, "y": .65}}
            result = worker.recognize_image(worker.capture_region(region), step)
            assert result["matched"], result
            for action in ("left", "right", "scroll"):
                worker.act(region, step, result["match"], {"action": action, "scrollClicks": -2})
                event = target.wait("input")
                print(json.dumps({"fixtureAction": action, "received": event}), flush=True)
                if action == "scroll":
                    # PyAutoGUI may deliver the wheel detents as separate Windows events.
                    while event["scroll"] > -2:
                        event = target.wait("input", timeout=5)
                assert event[action] == (-2 if action == "scroll" else 1), event
            host.send({"action": "modal", "requestId": "hide", "active": True})
            host.wait("modal-complete", "hide")
            assert not user32.IsWindowVisible(target_handle), "Modal did not hide docked fixture"
            host.send({"action": "vision-region", "requestId": "hidden-region"})
            assert not host.wait("vision-region", "hidden-region")["ok"]
            try:
                worker.capture_region(region)
                raise AssertionError("Hidden window captured")
            except worker.VisionError:
                pass
            host.send({"action": "modal", "requestId": "restore", "active": False})
            host.wait("modal-complete", "restore")
            focus_fixture(target_handle)
            time.sleep(.2)
            assert worker.recognize_image(worker.capture_region(region), step)["matched"]
        print(json.dumps({"result": "PASS", "checks": ["Native owned-window docking", "Physical-pixel region",
                         "OpenCV capture and match", "PyAutoGUI left", "PyAutoGUI right", "PyAutoGUI scroll",
                         "Modal hides fixture and blocks recognition", "Modal restores fixture and recognition"],
                          "inputCounts": event}, ensure_ascii=False))
    finally:
        if host and host.proc.poll() is None:
            host.send({"action": "stop"})
            try:
                host.proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                pass
        for process in reversed(processes):
            process.close()


if __name__ == "__main__":
    main()
