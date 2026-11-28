"""Local, JSON-lines vision helper. No captures or OCR results are logged."""
from __future__ import annotations

import contextlib
import ctypes
from ctypes import wintypes
import json
import math
import os
from pathlib import Path
import sys
import unicodedata


def enable_physical_pixels():
    if os.name != "nt":
        return
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except (AttributeError, OSError):
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except (AttributeError, OSError):
            ctypes.windll.user32.SetProcessDPIAware()


enable_physical_pixels()
with contextlib.redirect_stdout(sys.stderr):
    import cv2
    import numpy as np
    from PIL import Image, ImageGrab

_ocr = None
_mouse = None


class VisionError(ValueError):
    pass


class RecoverableMotionError(VisionError):
    """A stale geometry check that failed before any click/wheel input was injected."""
    def __init__(self, message, code):
        if code not in ("WINDOW_MOVED", "TARGET_MOVED", "FOREGROUND_PENDING"):
            raise ValueError("Unsupported recoverable motion code")
        super().__init__(message)
        self.code = code
        self.dispatched = False


def numeric(value, name):
    if isinstance(value, bool):
        raise VisionError(f"{name} 必须是数字")
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise VisionError(f"{name} 必须是数字") from None
    if not math.isfinite(result):
        raise VisionError(f"{name} 必须是有限数字")
    return result


def region_bounds(region):
    if not isinstance(region, dict):
        raise VisionError("缺少微信操作台区域")
    values = [numeric(region.get(k), k) for k in ("x", "y", "width", "height")]
    if any(v != int(v) for v in values):
        raise VisionError("微信区域必须使用物理像素整数坐标")
    x, y, width, height = map(int, values)
    if width < 2 or height < 2 or width * height > 50000000:
        raise VisionError("微信操作台区域尺寸无效")
    return x, y, width, height


def image_path(item, label):
    path = item.get("path") if isinstance(item, dict) else item
    if not isinstance(path, str) or not Path(path).is_absolute():
        raise VisionError(f"{label} 需要绝对文件路径")
    candidate = Path(path)
    if not candidate.is_file():
        raise VisionError(f"找不到{label}，请重新上传")
    return candidate


def load_image(item, label="识别图片"):
    path = image_path(item, label)
    try:
        image = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
    except Exception:
        image = None
    if image is None or min(image.shape[:2]) < 3:
        raise VisionError(f"{label}不是有效图片，或图片尺寸过小")
    if image.shape[0] * image.shape[1] > 50000000:
        raise VisionError(f"{label}尺寸过大")
    return image


def template_match(image, template, threshold=0.85, require_unique=False):
    threshold = numeric(threshold, "识别相似度")
    if not 0.1 <= threshold <= 1:
        raise VisionError("识别相似度须在 0.1 至 1 之间")
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
    needle = cv2.cvtColor(template, cv2.COLOR_BGR2GRAY) if template.ndim == 3 else template
    if float(needle.std()) < 2:
        return {"matched": False, "score": 0.0, "match": None,
                "reason": "识别图片缺少可区分的图案，请裁剪包含文字或图标的区域"}
    ih, iw = gray.shape[:2]
    th, tw = needle.shape[:2]
    best_score, best = -1.0, None
    candidates = []
    # Test 100% first, then nearby DPI/window scaling factors.
    scales = [1.0] + [round(0.70 + i * 0.05, 2) for i in range(15) if i != 6]
    seen = set()
    for scale in scales:
        width, height = round(tw * scale), round(th * scale)
        if width < 3 or height < 3 or width > iw or height > ih or (width, height) in seen:
            continue
        seen.add((width, height))
        scaled = needle if (width, height) == (tw, th) else cv2.resize(
            needle, (width, height), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC)
        if float(scaled.std()) < 2:
            continue
        scores = cv2.matchTemplate(gray, scaled, cv2.TM_CCOEFF_NORMED)
        _, score, _, point = cv2.minMaxLoc(scores)
        if math.isfinite(score) and score > best_score:
            best_score = float(score)
            best = {"x": int(point[0]), "y": int(point[1]), "width": width,
                    "height": height, "scale": scale}
        if require_unique and math.isfinite(score) and score >= threshold:
            candidates.append((float(score), {"x": int(point[0]), "y": int(point[1]),
                                              "width": width, "height": height, "scale": scale}))
            # Suppress peaks around this occurrence, then check for a separate similar target.
            # Keep candidates across scales so a second occurrence at another DPI is not missed.
            px, py = point
            dx, dy = max(1, width // 2), max(1, height // 2)
            scores[max(0, py-dy):min(scores.shape[0], py+dy+1),
                   max(0, px-dx):min(scores.shape[1], px+dx+1)] = -1
            _, other_score, _, other_point = cv2.minMaxLoc(scores)
            if math.isfinite(other_score) and other_score >= threshold:
                candidates.append((float(other_score), {"x": int(other_point[0]), "y": int(other_point[1]),
                                                        "width": width, "height": height, "scale": scale}))
        if best_score > 0.9999 and not require_unique:
            break
    matched = best is not None and best_score >= threshold
    if matched and require_unique:
        def same_occurrence(candidate):
            # Scale variants of the same object have nearly the same center.
            cx = candidate["x"] + candidate["width"] / 2
            cy = candidate["y"] + candidate["height"] / 2
            bx = best["x"] + best["width"] / 2
            by = best["y"] + best["height"] / 2
            return (abs(cx-bx) <= min(candidate["width"], best["width"]) / 2 and
                    abs(cy-by) <= min(candidate["height"], best["height"]) / 2)
        if any(not same_occurrence(candidate) for _, candidate in candidates):
            return {"matched": False, "score": round(max(0.0, best_score), 6), "match": None,
                    "ambiguous": True,
                    "reason": "找到多个相似的鼠标目标，无法确定点击哪一个，请重新裁剪更有区分度的目标图片"}
    return {"matched": matched, "score": round(max(0.0, best_score), 6),
            "match": best if matched else None,
            "reason": "已找到识别图片" if matched else "未找到符合相似度的识别图片"}


def locate_target(image, step):
    """Find the SECOND image independently; never derive it from the IF-condition match."""
    threshold = step.get("targetThreshold")
    if threshold is None:
        threshold = step.get("threshold", 0.85)
    result = template_match(image, load_image(step.get("targetImage"), "鼠标目标图片"),
                            threshold, require_unique=True)
    if result["matched"]:
        result["reason"] = "已在当前微信画面中找到唯一的鼠标目标"
    elif not result.get("ambiguous"):
        result["reason"] = "当前微信画面中未找到鼠标目标图片，请等待目标出现或重新裁剪目标图片"
    return result


def get_ocr():
    global _ocr
    if _ocr is None:
        with contextlib.redirect_stdout(sys.stderr):
            from rapidocr_onnxruntime import RapidOCR
            _ocr = RapidOCR(det_use_cuda=False, cls_use_cuda=False, rec_use_cuda=False,
                            intra_op_num_threads=2, inter_op_num_threads=1)
    return _ocr


def normalized_text(text):
    return "".join(unicodedata.normalize("NFKC", str(text)).split()).casefold()


def find_text(image, expected, min_confidence=0.6, engine=None):
    wanted = normalized_text(expected)
    if not wanted:
        raise VisionError("文字识别模式需要填写要识别的文字")
    engine = engine or get_ocr()
    with contextlib.redirect_stdout(sys.stderr):
        lines, _elapsed = engine(image)
    candidates = []
    for line in lines or []:
        if len(line) < 3:
            continue
        box, text, confidence = line[:3]
        confidence = float(confidence)
        if confidence < min_confidence:
            continue
        points = np.asarray(box, dtype=float)
        x0, y0 = points.min(axis=0)
        x1, y1 = points.max(axis=0)
        item = {"text": str(text), "score": confidence,
                "match": {"x": int(x0), "y": int(y0), "width": max(1, int(x1-x0)),
                          "height": max(1, int(y1-y0)), "scale": 1.0}}
        if wanted in normalized_text(text):
            candidates.append(item)
    if not candidates:
        return {"matched": False, "score": 0.0, "text": "", "match": None,
                "reason": "未找到指定文字"}
    best = max(candidates, key=lambda x: x["score"])
    return {"matched": True, "score": round(best["score"], 6), "text": best["text"],
            "match": best["match"], "reason": "已找到指定文字"}


def recognize_image(image, step, ocr_engine=None):
    mode = step.get("matchMode", "image")
    if mode not in ("image", "image_text", "text"):
        raise VisionError("不支持的识别模式")
    text_threshold = numeric(step.get("textThreshold", 0.6), "文字置信度")
    if not 0 <= text_threshold <= 1:
        raise VisionError("文字置信度须在 0 至 1 之间")
    if mode == "text":
        return find_text(image, step.get("expectedText", ""), text_threshold, ocr_engine)
    result = template_match(image, load_image(step.get("template")), step.get("threshold", 0.85))
    result["text"] = ""
    if not result["matched"] or mode == "image":
        return result
    match = result["match"]
    # OCR is deliberately restricted to the matched image and a small surrounding area.
    padx = max(24, round(match["width"] * 0.5))
    pady = max(24, round(match["height"] * 0.5))
    x0, y0 = max(0, match["x"]-padx), max(0, match["y"]-pady)
    x1 = min(image.shape[1], match["x"]+match["width"]+padx)
    y1 = min(image.shape[0], match["y"]+match["height"]+pady)
    text_result = find_text(image[y0:y1, x0:x1], step.get("expectedText", ""),
                            text_threshold, ocr_engine)
    if not text_result["matched"]:
        return {"matched": False, "score": result["score"], "text": "", "match": None,
                "reason": "找到图片，但图片附近未识别到指定文字"}
    result["text"] = text_result["text"]
    result["reason"] = "图片和附近文字均已匹配"
    return result


class WindowGuard:
    """Verify exact docking bounds and desktop visibility before every operation."""
    def __init__(self):
        if os.name != "nt":
            raise VisionError("智能识别操作只支持 Windows")
        self.api = ctypes.WinDLL("user32", use_last_error=True)
        for name in ("IsWindow", "IsWindowVisible", "IsIconic"):
            fn = getattr(self.api, name)
            fn.argtypes = [wintypes.HWND]
            fn.restype = wintypes.BOOL
        self.api.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        self.api.GetWindowRect.restype = wintypes.BOOL
        self.api.IsChild.argtypes = [wintypes.HWND, wintypes.HWND]
        self.api.IsChild.restype = wintypes.BOOL
        self.api.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
        self.api.GetAncestor.restype = wintypes.HWND
        self.api.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
        self.api.GetWindow.restype = wintypes.HWND
        self.api.GetForegroundWindow.restype = wintypes.HWND
        self.api.WindowFromPoint.argtypes = [wintypes.POINT]
        self.api.WindowFromPoint.restype = wintypes.HWND

    def belongs_to(self, handle, target):
        if handle == target or self.api.IsChild(target, handle):
            return True
        # Owned tooltips/menus belonging to this WeChat window are valid only inside its bounds.
        visited = set()
        while handle and handle not in visited:
            visited.add(handle)
            handle = self.api.GetWindow(handle, 4)  # GW_OWNER
            if handle == target or (handle and self.api.IsChild(target, handle)):
                return True
        return False

    def validate(self, region, point=None, for_capture=False):
        x, y, width, height = region_bounds(region)
        try:
            handle, parent = int(region["handle"]), int(region["parentHandle"])
        except (KeyError, TypeError, ValueError):
            raise VisionError("微信窗口未提供有效的嵌入句柄") from None
        if not handle or not parent or not self.api.IsWindow(handle) or not self.api.IsWindow(parent):
            raise VisionError("微信或工作台窗口已关闭，请重新嵌入")
        if not self.api.IsWindowVisible(handle) or not self.api.IsWindowVisible(parent) or self.api.IsIconic(parent):
            raise VisionError("微信操作台不可见，请恢复工作台窗口")
        if not self.belongs_to(handle, parent):
            raise VisionError("微信窗口已脱离操作台，请重新嵌入")
        actual = wintypes.RECT()
        if not self.api.GetWindowRect(handle, ctypes.byref(actual)):
            raise VisionError("无法读取微信窗口位置")
        moved = (actual.left, actual.top, actual.right, actual.bottom) != (x, y, x+width, y+height)
        if actual.right <= actual.left or actual.bottom <= actual.top:
            raise VisionError("微信操作台没有可见的窗口区域")
        foreground = self.api.GetForegroundWindow()
        root = self.api.GetAncestor(parent, 2) or parent
        if not foreground or not self.belongs_to(foreground, root):
            raise RecoverableMotionError("正在等待微信操作台恢复前台，恢复后自动继续", "FOREGROUND_PENDING")
        points = []
        if point is not None and not moved:
            px, py = point
            if not (x <= px < x+width and y <= py < y+height):
                raise VisionError("鼠标目标超出微信操作台，已阻止操作")
            points.append((px, py))
        if moved:
            # Validate the live rectangle, not stale screen points that can now belong
            # to another application. A truly covered/closed window is never retried.
            live_x, live_y = actual.left, actual.top
            live_width, live_height = actual.right-actual.left, actual.bottom-actual.top
        else:
            live_x, live_y, live_width, live_height = x, y, width, height
        if for_capture or moved:
            points.extend((live_x+round((live_width-1)*fx), live_y+round((live_height-1)*fy))
                          for fx in (0.05, 0.5, 0.95) for fy in (0.05, 0.5, 0.95))
        for px, py in points:
            hit = self.api.WindowFromPoint(wintypes.POINT(int(px), int(py)))
            if not hit or not self.belongs_to(hit, handle):
                latest = wintypes.RECT()
                if (self.api.GetWindowRect(handle, ctypes.byref(latest)) and
                        (latest.left, latest.top, latest.right, latest.bottom) !=
                        (actual.left, actual.top, actual.right, actual.bottom) and
                        latest.right > latest.left and latest.bottom > latest.top and
                        self.api.IsWindow(handle) and self.api.IsWindow(parent) and
                        self.api.IsWindowVisible(handle) and self.api.IsWindowVisible(parent) and
                        not self.api.IsIconic(parent) and self.belongs_to(handle, parent)):
                    latest_foreground = self.api.GetForegroundWindow()
                    if latest_foreground and self.belongs_to(latest_foreground, root):
                        # The sampled screen point became stale between GetWindowRect
                        # and WindowFromPoint. No mouse input has been sent yet.
                        raise RecoverableMotionError("微信窗口在检查期间移动，正在重新获取区域", "WINDOW_MOVED")
                raise VisionError("微信操作台被其他窗口遮挡，已暂停智能操作")
        if moved:
            raise RecoverableMotionError("微信操作台位置已变化，正在重新获取区域", "WINDOW_MOVED")
        return x, y, width, height


def capture_region(region, guard=None):
    guard = guard or WindowGuard()
    x, y, width, height = guard.validate(region, for_capture=True)
    image = ImageGrab.grab(bbox=(x, y, x+width, y+height), all_screens=True)
    guard.validate(region, for_capture=True)
    if image.size != (width, height):
        raise RecoverableMotionError("捕获区域尺寸发生变化，正在重新获取画面", "WINDOW_MOVED")
    return cv2.cvtColor(np.asarray(image.convert("RGB")), cv2.COLOR_RGB2BGR)


def action_point(region, step, match=None, target_match=None):
    """match is the IF anchor; image mode requires an independent, fresh target_match."""
    x, y, width, height = region_bounds(region)
    target = step.get("target")
    if not isinstance(target, dict):
        raise VisionError("请先在鼠标位置图片上选择目标点")
    tx, ty = numeric(target.get("x"), "目标横坐标"), numeric(target.get("y"), "目标纵坐标")
    if not (0 <= tx <= 1 and 0 <= ty <= 1):
        raise VisionError("目标位置必须位于上传图片内")
    mode = step.get("targetMode", "anchor")
    if mode == "region":
        px, py = tx * (width-1), ty * (height-1)
    elif mode == "image":
        if not isinstance(target_match, dict):
            raise VisionError("尚未在当前画面中定位鼠标目标图片，不能沿用识别条件的位置")
        mx, my, mw, mh = (numeric(target_match.get(key), "鼠标目标" + label)
                          for key, label in (("x", "横坐标"), ("y", "纵坐标"),
                                             ("width", "宽度"), ("height", "高度")))
        if mx < 0 or my < 0 or mw < 3 or mh < 3 or mx + mw > width or my + mh > height:
            raise VisionError("鼠标目标图片位置超出微信操作台，已阻止操作")
        px, py = mx + tx * (mw-1), my + ty * (mh-1)
    elif mode == "anchor":
        if step.get("matchMode") == "text":
            raise VisionError("跟随图片定位需要启用图片识别")
        if not isinstance(match, dict):
            raise VisionError("未识别到图片，不能使用图片相对位置执行操作")
        ref = load_image(step.get("targetImage"), "鼠标位置图片")
        anchor = template_match(ref, load_image(step.get("template")), step.get("threshold", 0.85))
        if not anchor["matched"]:
            raise VisionError("鼠标位置图片中找不到识别图片，请上传包含识别目标的完整截图")
        ref_match = anchor["match"]
        scale = numeric(match.get("scale"), "识别缩放") / ref_match["scale"]
        if not 0.2 <= scale <= 5:
            raise VisionError("图片缩放比例异常，已阻止操作")
        px = numeric(match.get("x"), "识别横坐标") + (tx * (ref.shape[1]-1) - ref_match["x"]) * scale
        py = numeric(match.get("y"), "识别纵坐标") + (ty * (ref.shape[0]-1) - ref_match["y"]) * scale
    else:
        raise VisionError("不支持的鼠标定位模式")
    px, py = round(px), round(py)
    if not (0 <= px < width and 0 <= py < height):
        raise VisionError("计算出的鼠标位置超出微信操作台，已阻止操作")
    return x+px, y+py


def get_mouse():
    global _mouse
    if _mouse is None:
        with contextlib.redirect_stdout(sys.stderr):
            import pyautogui
        pyautogui.FAILSAFE = True
        pyautogui.PAUSE = 0.1
        _mouse = pyautogui
    return _mouse


def act(region, step, match, action):
    if not isinstance(action, dict) or action.get("action") not in ("left", "right", "scroll"):
        raise VisionError("只支持鼠标左键、右键或滚动操作")
    guard = WindowGuard()
    guard.validate(region)
    image_mode = step.get("targetMode", "anchor") == "image"
    target_match = None
    if image_mode:
        located = locate_target(capture_region(region, guard=guard), step)
        if not located["matched"]:
            raise VisionError(located["reason"])
        target_match = located["match"]
    point = action_point(region, step, match, target_match=target_match)
    guard.validate(region, point=point)
    mouse = get_mouse()
    clicks = 0
    if action["action"] == "scroll":
        amount = numeric(action.get("scrollClicks", -3), "滚动量")
        if amount != int(amount) or not -100 <= amount <= 100 or amount == 0:
            raise VisionError("滚动量须为 -100 至 100 之间的非零整数")
        clicks = int(amount)
    mouse.moveTo(*point, duration=0.15)
    if image_mode:
        # The target can disappear or move while the cursor travels. Never click its stale location.
        latest = locate_target(capture_region(region, guard=guard), step)
        if not latest["matched"]:
            if not latest.get("ambiguous"):
                raise RecoverableMotionError(latest["reason"], "TARGET_MOVED")
            raise VisionError(latest["reason"])
        if action_point(region, step, target_match=latest["match"]) != point:
            raise RecoverableMotionError("鼠标目标在操作前移动了，正在重新执行识别", "TARGET_MOVED")
    guard.validate(region, point=point)
    if tuple(mouse.position()) != tuple(point):
        raise VisionError("鼠标未到达指定位置或被移动，已阻止操作")
    try:
        if action["action"] == "scroll":
            # PyAutoGUI 0.9.54's Windows backend passes this value directly to
            # mouse_event(dwData). Windows requires 120 units per wheel detent.
            mouse.scroll(clicks * 120 if os.name == "nt" else clicks)
        else:
            mouse.click(button=action["action"])
    except RecoverableMotionError as exc:
        # Once an input API has been entered its effects are uncertain. Never
        # allow a transport retry flag to escape this boundary and replay input.
        raise VisionError(str(exc)) from exc
    return {"x": point[0], "y": point[1], "action": action["action"], "scrollClicks": clicks}


def dispatch(request):
    command = request.get("command")
    if command == "health":
        mouse = get_mouse()
        get_ocr()
        return {"ready": True, "python": sys.version.split()[0], "opencv": cv2.__version__,
                "ocr": "RapidOCR ONNX CPU / Chinese", "pyautogui": mouse.__version__}
    if command == "recognize":
        return recognize_image(capture_region(request.get("region")), request.get("step") or {})
    if command == "locate-target":
        return locate_target(capture_region(request.get("region")), request.get("step") or {})
    if command == "act":
        return act(request.get("region"), request.get("step") or {}, request.get("match"),
                   request.get("action"))
    if command == "capture":
        path = request.get("path")
        if not isinstance(path, str) or not Path(path).is_absolute() or Path(path).suffix.lower() != ".png":
            raise VisionError("截图路径必须是绝对 PNG 文件路径")
        image = capture_region(request.get("region"))
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        ok, encoded = cv2.imencode(".png", image)
        if not ok:
            raise VisionError("无法编码截图")
        encoded.tofile(path)
        return {"path": path, "width": image.shape[1], "height": image.shape[0]}
    raise VisionError("未知的智能识别命令")


def main():
    # Preserve the protocol stream even if a third-party library prints to stdout.
    protocol_out = sys.stdout
    for raw in sys.stdin:
        request = None
        try:
            request = json.loads(raw)
            if not isinstance(request, dict):
                raise VisionError("命令必须是 JSON 对象")
            with contextlib.redirect_stdout(sys.stderr):
                result = dispatch(request)
            reply = {"id": request.get("id"), "ok": True, "result": result}
        except Exception as exc:
            message = str(exc) if isinstance(exc, VisionError) else f"智能识别执行失败：{type(exc).__name__}"
            reply = {"id": request.get("id") if isinstance(request, dict) else None,
                     "ok": False, "error": message}
            if isinstance(exc, RecoverableMotionError):
                reply.update(code=exc.code, dispatched=False)
        protocol_out.write(json.dumps(reply, ensure_ascii=False, allow_nan=False) + "\n")
        protocol_out.flush()


if __name__ == "__main__":
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    main()
