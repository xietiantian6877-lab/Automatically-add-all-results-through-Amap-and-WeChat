"""Synthetic vision tests. Never reads desktop pixels or performs mouse input."""
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("vision_worker", ROOT / "src" / "vision_worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
np, cv2 = worker.np, worker.cv2


class VisionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="ccr-vision-test-")
        self.root = Path(self.temp.name)
        self.template = np.random.default_rng(72).integers(0, 256, (30, 44, 3), dtype=np.uint8)
        self.template_path = self.write("识别.png", self.template)
        self.canvas = np.full((280, 400, 3), 225, dtype=np.uint8)
        self.canvas[90:120, 100:144] = self.template
        self.step = {"template": {"path": self.template_path}, "threshold": 0.85, "matchMode": "image"}

    def tearDown(self):
        self.temp.cleanup()

    def write(self, name, image):
        path = self.root / name
        cv2.imencode(".png", image)[1].tofile(str(path))
        return str(path)

    def test_exact_positive_and_unicode_path(self):
        result = worker.recognize_image(self.canvas, self.step)
        self.assertTrue(result["matched"])
        self.assertEqual((result["match"]["x"], result["match"]["y"]), (100, 90))
        self.assertGreater(result["score"], 0.99)

    def test_scaled_positive(self):
        resized = cv2.resize(self.template, (55, 38), interpolation=cv2.INTER_CUBIC)
        image = np.full((220, 300, 3), 230, dtype=np.uint8)
        image[65:103, 80:135] = resized
        result = worker.template_match(image, self.template)
        self.assertTrue(result["matched"])
        self.assertEqual(result["match"]["scale"], 1.25)

    def test_miss(self):
        image = np.full_like(self.canvas, 220)
        self.assertFalse(worker.template_match(image, self.template)["matched"])

    def test_constant_template_is_never_a_match(self):
        result = worker.template_match(self.canvas, np.full((24, 24, 3), 245, dtype=np.uint8))
        self.assertFalse(result["matched"])
        self.assertIsNone(result["match"])

    def test_text_only(self):
        def engine(image):
            return [[[[10, 20], [90, 20], [90, 40], [10, 40]], " 微信测试 ", 0.97]], None
        result = worker.recognize_image(self.canvas, {"matchMode": "text", "expectedText": "微信测试"}, engine)
        self.assertTrue(result["matched"])
        self.assertEqual(result["match"]["x"], 10)

    def test_text_missing_or_low_confidence(self):
        def engine(image):
            return [[[[10, 20], [90, 20], [90, 40], [10, 40]], "微信测试", 0.3]], None
        self.assertFalse(worker.find_text(self.canvas, "微信测试", engine=engine)["matched"])

    def test_image_text_ocr_is_local(self):
        self.step.update({"matchMode": "image_text", "expectedText": "确定"})
        def engine(image):
            self.assertLess(image.shape[0], self.canvas.shape[0] / 2)
            self.assertLess(image.shape[1], self.canvas.shape[1] / 2)
            return [[[[5, 5], [40, 5], [40, 25], [5, 25]], "确定", 0.98]], None
        self.assertTrue(worker.recognize_image(self.canvas, self.step, engine)["matched"])

    def test_image_text_missing_does_not_match(self):
        self.step.update({"matchMode": "image_text", "expectedText": "确定"})
        self.assertFalse(worker.recognize_image(self.canvas, self.step, lambda image: ([], None))["matched"])

    def test_anchor_scaled_offset(self):
        self.step.update({"targetMode": "anchor", "targetImage": {"path": self.write("位置.png", self.canvas)},
                          "target": {"x": 170/399, "y": 135/279}})
        live = {"x": 80, "y": 60, "width": 55, "height": 38, "scale": 1.25}
        point = worker.action_point({"x": 1000, "y": 200, "width": 400, "height": 300}, self.step, live)
        self.assertEqual(point, (1168, 316))

    def test_anchor_absent_refuses_guess(self):
        self.step.update({"targetMode": "anchor", "targetImage": {"path": self.write("空白.png", np.zeros_like(self.canvas))},
                          "target": {"x": 0.5, "y": 0.5}})
        with self.assertRaises(worker.VisionError):
            worker.action_point({"x": 0, "y": 0, "width": 400, "height": 300}, self.step,
                                {"x": 80, "y": 60, "scale": 1})

    def test_region_target_supports_negative_monitor_coordinates(self):
        point = worker.action_point({"x": -1920, "y": 0, "width": 500, "height": 500},
                                    {"targetMode": "region", "target": {"x": 1, "y": 0}}, None)
        self.assertEqual(point, (-1421, 0))

    def test_out_of_bounds_target_refused(self):
        with self.assertRaises(worker.VisionError):
            worker.action_point({"x": 0, "y": 0, "width": 100, "height": 100},
                                {"targetMode": "region", "target": {"x": 1.5, "y": 0}}, None)

    def test_nan_refused(self):
        with self.assertRaises(worker.VisionError):
            worker.region_bounds({"x": float("nan"), "y": 0, "width": 20, "height": 20})

    def target_step(self):
        target = np.random.default_rng(197).integers(0, 256, (26, 38, 3), dtype=np.uint8)
        step = {**self.step, "targetMode": "image", "targetImage": {"path": self.write("按钮.png", target)},
                "target": {"x": .75, "y": .25}, "targetThreshold": .9}
        return target, step

    def target_canvas(self, target, x=245, y=175):
        canvas = np.full_like(self.canvas, 225)
        canvas[y:y+target.shape[0], x:x+target.shape[1]] = target
        return canvas

    def test_second_image_is_independent_of_condition_image(self):
        target, step = self.target_step()
        current = self.target_canvas(target)
        self.assertFalse(worker.recognize_image(current, step)["matched"])
        found = worker.locate_target(current, step)
        self.assertTrue(found["matched"])
        self.assertEqual((found["match"]["x"], found["match"]["y"]), (245, 175))
        point = worker.action_point({"x": 1000, "y": 200, "width": 400, "height": 280}, step,
                                    {"x": 100, "y": 90, "width": 44, "height": 30}, found["match"])
        self.assertEqual(point, (1273, 381))

    def test_second_image_resizes_and_uses_current_dimensions(self):
        target, step = self.target_step()
        enlarged = cv2.resize(target, (48, 32), interpolation=cv2.INTER_CUBIC)
        found = worker.locate_target(self.target_canvas(enlarged), step)
        self.assertTrue(found["matched"], found)
        self.assertEqual((found["match"]["width"], found["match"]["height"]), (48, 32))
        point = worker.action_point({"x": 0, "y": 0, "width": 400, "height": 280}, step,
                                    target_match=found["match"])
        self.assertEqual(point, (280, 183))

    def test_second_image_multiple_occurrences_are_rejected(self):
        target, step = self.target_step()
        current = self.target_canvas(target)
        current[30:56, 40:78] = target
        result = worker.locate_target(current, step)
        self.assertFalse(result["matched"])
        self.assertTrue(result["ambiguous"])
        self.assertIsNone(result["match"])

    def test_second_image_null_threshold_uses_condition_threshold(self):
        target, step = self.target_step()
        step["targetThreshold"] = None
        self.assertTrue(worker.locate_target(self.target_canvas(target), step)["matched"])

    def test_second_image_ambiguity_at_different_scales_is_rejected(self):
        target, step = self.target_step()
        current = self.target_canvas(target)
        current[30:62, 40:88] = cv2.resize(target, (48, 32), interpolation=cv2.INTER_CUBIC)
        self.assertTrue(worker.locate_target(current, step)["ambiguous"])

    def test_second_image_never_reuses_condition_match(self):
        _, step = self.target_step()
        with self.assertRaisesRegex(worker.VisionError, "不能沿用"):
            worker.action_point({"x": 0, "y": 0, "width": 400, "height": 280}, step,
                                {"x": 100, "y": 90, "width": 44, "height": 30})

    def test_locate_target_command_captures_current_screen(self):
        target, step = self.target_step()
        with patch.object(worker, "capture_region", return_value=self.target_canvas(target)) as capture:
            result = worker.dispatch({"command": "locate-target", "region": {"test": "current"}, "step": step})
        capture.assert_called_once_with({"test": "current"})
        self.assertTrue(result["matched"])

    def test_action_uses_target_moved_since_condition(self):
        target, step = self.target_step()
        condition = worker.recognize_image(self.canvas, step)
        current = self.target_canvas(target, x=245, y=175)
        mouse = MouseDispatchTests.FakeMouse()
        with patch.object(worker, "WindowGuard"), patch.object(worker, "capture_region", return_value=current) as capture, \
                patch.object(worker, "get_mouse", return_value=mouse):
            result = worker.act({"x": 1000, "y": 200, "width": 400, "height": 280}, step,
                                condition["match"], {"action": "left"})
        self.assertEqual(capture.call_count, 2)
        self.assertEqual((result["x"], result["y"]), (1273, 381))
        self.assertEqual(mouse.clicked, "left")

    def test_action_disappeared_target_does_not_move_or_click(self):
        _, step = self.target_step()
        with patch.object(worker, "WindowGuard"), patch.object(worker, "capture_region", return_value=self.canvas), \
                patch.object(worker, "get_mouse") as mouse:
            with self.assertRaisesRegex(worker.VisionError, "未找到鼠标目标"):
                worker.act({"x": 0, "y": 0, "width": 400, "height": 280}, step,
                           {"x": 100, "y": 90, "width": 44, "height": 30}, {"action": "left"})
        mouse.assert_not_called()

    def test_target_moved_while_cursor_travels_does_not_click(self):
        target, step = self.target_step()
        images = [self.target_canvas(target), self.target_canvas(target, x=270, y=190)]
        mouse = MouseDispatchTests.FakeMouse()
        with patch.object(worker, "WindowGuard"), patch.object(worker, "capture_region", side_effect=images), \
                patch.object(worker, "get_mouse", return_value=mouse):
            with self.assertRaisesRegex(worker.RecoverableMotionError, "移动了") as failure:
                worker.act({"x": 0, "y": 0, "width": 400, "height": 280}, step, None, {"action": "right"})
        self.assertIsNone(mouse.clicked)
        self.assertEqual(failure.exception.code, "TARGET_MOVED")
        self.assertFalse(failure.exception.dispatched)

    def test_target_disappeared_while_cursor_travels_does_not_scroll(self):
        target, step = self.target_step()
        mouse = MouseDispatchTests.FakeMouse()
        with patch.object(worker, "WindowGuard"), \
                patch.object(worker, "capture_region", side_effect=[self.target_canvas(target), self.canvas]), \
                patch.object(worker, "get_mouse", return_value=mouse):
            with self.assertRaisesRegex(worker.RecoverableMotionError, "未找到鼠标目标") as failure:
                worker.act({"x": 0, "y": 0, "width": 400, "height": 280}, step, None,
                           {"action": "scroll", "scrollClicks": -2})
        self.assertIsNone(mouse.scrolled)
        self.assertEqual(failure.exception.code, "TARGET_MOVED")
        self.assertFalse(failure.exception.dispatched)

    def test_target_becomes_ambiguous_during_cursor_travel_is_not_retried(self):
        target, step = self.target_step()
        ambiguous = self.target_canvas(target)
        ambiguous[30:56, 40:78] = target
        mouse = MouseDispatchTests.FakeMouse()
        with patch.object(worker, "WindowGuard"), \
                patch.object(worker, "capture_region", side_effect=[self.target_canvas(target), ambiguous]), \
                patch.object(worker, "get_mouse", return_value=mouse):
            with self.assertRaisesRegex(worker.VisionError, "多个相似") as failure:
                worker.act({"x": 0, "y": 0, "width": 400, "height": 280}, step, None, {"action": "left"})
        self.assertNotIsInstance(failure.exception, worker.RecoverableMotionError)
        self.assertIsNone(mouse.clicked)

    def test_real_chinese_ocr(self):
        from PIL import Image, ImageDraw, ImageFont
        font_path = Path("C:/Windows/Fonts/msyh.ttc")
        if not font_path.exists():
            self.skipTest("Chinese Windows font not installed")
        image = Image.new("RGB", (620, 130), "white")
        ImageDraw.Draw(image).text((25, 35), "微信智能识别测试", font=ImageFont.truetype(str(font_path), 40), fill="black")
        result = worker.find_text(cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2BGR), "微信智能识别测试")
        self.assertTrue(result["matched"])
        self.assertGreater(result["score"], 0.8)

    def test_jsonl_recovers_after_invalid_command(self):
        python = ROOT / "runtime" / "vision-python" / "python.exe"
        result = subprocess.run([str(python), str(ROOT / "src" / "vision_worker.py")],
                                input='not-json\n{"id":"second","command":"bad"}\n',
                                capture_output=True, text=True, encoding="utf-8", timeout=30)
        replies = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(result.returncode, 0)
        self.assertEqual(len(replies), 2)
        self.assertEqual(replies[1]["id"], "second")
        self.assertFalse(replies[1]["ok"])


class GuardTests(unittest.TestCase):
    class FakeAPI:
        def __init__(self):
            self.foreground = 100
            self.hit = 200
            self.visible = True
            self.attached = True
            self.owned = False
            self.bounds = (10, 20, 110, 220)

        def IsWindow(self, handle):
            return handle in (100, 200, 201)

        def IsWindowVisible(self, handle):
            return self.visible

        def IsIconic(self, handle):
            return False

        def IsChild(self, parent, child):
            return self.attached and ((parent == 100 and child in (200, 201)) or (parent == 200 and child == 201))

        def GetWindowRect(self, handle, output):
            output._obj.left, output._obj.top, output._obj.right, output._obj.bottom = self.bounds
            return True

        def GetForegroundWindow(self):
            return self.foreground

        def GetAncestor(self, handle, mode):
            return 100

        def GetWindow(self, handle, mode):
            return 100 if self.owned and handle == 200 else 0

        def WindowFromPoint(self, point):
            return self.hit

    def setUp(self):
        self.guard = worker.WindowGuard.__new__(worker.WindowGuard)
        self.guard.api = self.FakeAPI()
        self.region = {"x": 10, "y": 20, "width": 100, "height": 200,
                       "handle": 200, "parentHandle": 100}

    def test_visible_attached_region(self):
        self.assertEqual(self.guard.validate(self.region, point=(60, 80), for_capture=True), (10, 20, 100, 200))

    def test_child_hit_is_allowed(self):
        self.guard.api.hit = 201
        self.guard.validate(self.region, point=(60, 80))

    def test_owned_top_level_window_is_allowed(self):
        self.guard.api.attached = False
        self.guard.api.owned = True
        self.guard.validate(self.region, point=(60, 80), for_capture=True)

    def test_owned_window_foreground_is_allowed(self):
        self.guard.api.attached = False
        self.guard.api.owned = True
        self.guard.api.foreground = 200
        self.guard.validate(self.region, point=(60, 80), for_capture=True)

    def test_moved_window_refused(self):
        self.guard.api.bounds = (11, 20, 111, 220)
        with self.assertRaises(worker.RecoverableMotionError) as failure:
            self.guard.validate(self.region)
        self.assertEqual(failure.exception.code, "WINDOW_MOVED")
        self.assertFalse(failure.exception.dispatched)

    def test_moved_window_checks_new_bounds_instead_of_stale_point(self):
        self.guard.api.bounds = (110, 220, 210, 420)
        points = []
        self.guard.api.WindowFromPoint = lambda point: points.append((point.x, point.y)) or 200
        with self.assertRaises(worker.RecoverableMotionError):
            self.guard.validate(self.region, point=(60, 80))
        self.assertEqual(len(points), 9)
        self.assertTrue(all(110 <= x < 210 and 220 <= y < 420 for x, y in points))

    def test_moved_but_covered_window_is_not_retried(self):
        self.guard.api.bounds = (11, 20, 111, 220)
        self.guard.api.hit = 999
        with self.assertRaisesRegex(worker.VisionError, "遮挡") as failure:
            self.guard.validate(self.region, for_capture=True)
        self.assertNotIsInstance(failure.exception, worker.RecoverableMotionError)

    def test_moved_but_hidden_window_is_not_retried(self):
        self.guard.api.bounds = (11, 20, 111, 220)
        self.guard.api.visible = False
        with self.assertRaisesRegex(worker.VisionError, "不可见") as failure:
            self.guard.validate(self.region)
        self.assertNotIsInstance(failure.exception, worker.RecoverableMotionError)

    def test_window_moves_between_bounds_read_and_visibility_hit(self):
        def hit_old_point(point):
            self.guard.api.bounds = (210, 220, 310, 420)
            return 100  # Old screen point now lands on the workbench parent.
        self.guard.api.WindowFromPoint = hit_old_point
        with self.assertRaises(worker.RecoverableMotionError) as failure:
            self.guard.validate(self.region, point=(60, 80))
        self.assertEqual(failure.exception.code, "WINDOW_MOVED")
        self.assertFalse(failure.exception.dispatched)

    def test_same_bounds_with_foreign_hit_remains_real_occlusion(self):
        self.guard.api.hit = 100
        with self.assertRaisesRegex(worker.VisionError, "遮挡") as failure:
            self.guard.validate(self.region, point=(60, 80))
        self.assertNotIsInstance(failure.exception, worker.RecoverableMotionError)

    def test_racing_move_cannot_hide_visibility_or_foreground_failure(self):
        for failure_mode in ("hidden", "closed", "detached", "foreground"):
            with self.subTest(failure_mode=failure_mode):
                self.guard.api = self.FakeAPI()
                def fail_during_hit(point):
                    self.guard.api.bounds = (210, 220, 310, 420)
                    if failure_mode == "hidden": self.guard.api.visible = False
                    if failure_mode == "closed": self.guard.api.IsWindow = lambda handle: False
                    if failure_mode == "detached": self.guard.api.attached = False
                    if failure_mode == "foreground": self.guard.api.foreground = 999
                    return 100
                self.guard.api.WindowFromPoint = fail_during_hit
                with self.assertRaises(worker.VisionError) as failure:
                    self.guard.validate(self.region, point=(60, 80))
                self.assertNotIsInstance(failure.exception, worker.RecoverableMotionError)

    def test_closed_window_is_not_retried(self):
        self.guard.api.IsWindow = lambda handle: False
        with self.assertRaisesRegex(worker.VisionError, "关闭") as failure:
            self.guard.validate(self.region)
        self.assertNotIsInstance(failure.exception, worker.RecoverableMotionError)

    def test_movement_before_capture_does_not_capture_desktop(self):
        self.guard.api.bounds = (11, 20, 111, 220)
        with patch.object(worker.ImageGrab, "grab") as grab:
            with self.assertRaises(worker.RecoverableMotionError) as failure:
                worker.capture_region(self.region, guard=self.guard)
        grab.assert_not_called()
        self.assertEqual(failure.exception.code, "WINDOW_MOVED")

    def test_movement_during_capture_discards_stale_pixels(self):
        def grab(**kwargs):
            self.guard.api.bounds = (11, 20, 111, 220)
            return worker.Image.new("RGB", (100, 200))
        with patch.object(worker.ImageGrab, "grab", side_effect=grab):
            with self.assertRaises(worker.RecoverableMotionError) as failure:
                worker.capture_region(self.region, guard=self.guard)
        self.assertEqual(failure.exception.code, "WINDOW_MOVED")
        self.assertFalse(failure.exception.dispatched)

    def test_capture_dimension_change_is_recoverable(self):
        with patch.object(worker.ImageGrab, "grab", return_value=worker.Image.new("RGB", (101, 200))):
            with self.assertRaises(worker.RecoverableMotionError) as failure:
                worker.capture_region(self.region, guard=self.guard)
        self.assertEqual(failure.exception.code, "WINDOW_MOVED")
        self.assertFalse(failure.exception.dispatched)

    def test_detached_window_refused(self):
        self.guard.api.attached = False
        with self.assertRaises(worker.VisionError):
            self.guard.validate(self.region)

    def test_hidden_window_refused(self):
        self.guard.api.visible = False
        with self.assertRaises(worker.VisionError):
            self.guard.validate(self.region)

    def test_inactive_workbench_waits_without_dispatching_input(self):
        self.guard.api.foreground = 999
        with self.assertRaises(worker.RecoverableMotionError) as failure:
            self.guard.validate(self.region)
        self.assertEqual(failure.exception.code, "FOREGROUND_PENDING")
        self.assertFalse(failure.exception.dispatched)
        self.guard.api.foreground = 100
        self.assertEqual(self.guard.validate(self.region), (10, 20, 100, 200))

    def test_occlusion_refused(self):
        self.guard.api.hit = 999
        with self.assertRaises(worker.VisionError):
            self.guard.validate(self.region, for_capture=True)

    def test_outside_point_refused(self):
        with self.assertRaises(worker.VisionError):
            self.guard.validate(self.region, point=(110, 220))


class MouseDispatchTests(unittest.TestCase):
    class FakeMouse:
        def __init__(self, drift=False):
            self.point = (0, 0)
            self.scrolled = None
            self.clicked = None
            self.drift = drift

        def moveTo(self, x, y, duration):
            self.point = (x + (1 if self.drift else 0), y)

        def position(self):
            return self.point

        def scroll(self, value):
            self.scrolled = value

        def click(self, button):
            self.clicked = button

    def test_scroll_detents_convert_to_windows_delta(self):
        mouse = self.FakeMouse()
        with patch.object(worker, "WindowGuard"), patch.object(worker, "get_mouse", return_value=mouse):
            worker.act({"x": 10, "y": 20, "width": 100, "height": 100},
                       {"targetMode": "region", "target": {"x": .5, "y": .5}}, None,
                       {"action": "scroll", "scrollClicks": -3})
        self.assertEqual(mouse.scrolled, -360)

    def test_mouse_drift_blocks_click(self):
        mouse = self.FakeMouse(drift=True)
        with patch.object(worker, "WindowGuard"), patch.object(worker, "get_mouse", return_value=mouse):
            with self.assertRaises(worker.VisionError):
                worker.act({"x": 10, "y": 20, "width": 100, "height": 100},
                           {"targetMode": "region", "target": {"x": .5, "y": .5}}, None,
                           {"action": "left"})
        self.assertIsNone(mouse.clicked)

    def test_text_anchor_is_rejected(self):
        with self.assertRaises(worker.VisionError):
            worker.action_point({"x": 10, "y": 20, "width": 100, "height": 100},
                                {"matchMode": "text", "targetMode": "anchor", "target": {"x": .5, "y": .5}},
                                {"x": 10, "y": 10, "scale": 1})

    def test_last_geometry_check_stops_input_and_allows_fresh_region(self):
        for action in ({"action": "left"}, {"action": "scroll", "scrollClicks": -2}):
            with self.subTest(action=action):
                mouse = self.FakeMouse()
                with patch.object(worker, "WindowGuard") as guard, patch.object(worker, "get_mouse", return_value=mouse):
                    guard.return_value.validate.side_effect = [None, None, worker.RecoverableMotionError("位置已变化", "WINDOW_MOVED")]
                    with self.assertRaises(worker.RecoverableMotionError) as failure:
                        worker.act({"x": 10, "y": 20, "width": 100, "height": 100},
                                   {"targetMode": "region", "target": {"x": .5, "y": .5}}, None, action)
                self.assertEqual(failure.exception.code, "WINDOW_MOVED")
                self.assertFalse(failure.exception.dispatched)
                self.assertIsNone(mouse.clicked)
                self.assertIsNone(mouse.scrolled)

    def test_error_after_entering_input_api_never_claims_undispatched(self):
        for action, method in (({"action": "left"}, "click"), ({"action": "scroll", "scrollClicks": -2}, "scroll")):
            with self.subTest(action=action):
                mouse = self.FakeMouse()
                with patch.object(worker, "WindowGuard"), patch.object(worker, "get_mouse", return_value=mouse), \
                        patch.object(mouse, method, side_effect=worker.RecoverableMotionError("输入状态无法确认", "WINDOW_MOVED")) as send:
                    with self.assertRaises(worker.VisionError) as failure:
                        worker.act({"x": 10, "y": 20, "width": 100, "height": 100},
                                   {"targetMode": "region", "target": {"x": .5, "y": .5}}, None, action)
                send.assert_called_once()
                self.assertNotIsInstance(failure.exception, worker.RecoverableMotionError)
                self.assertFalse(hasattr(failure.exception, "dispatched"))


class ProtocolErrorTests(unittest.TestCase):
    def reply_for(self, error):
        output = io.StringIO()
        with patch.object(worker.sys, "stdin", io.StringIO('{"id":"geometry","command":"act"}\n')), \
                patch.object(worker.sys, "stdout", output), patch.object(worker, "dispatch", side_effect=error):
            worker.main()
        return json.loads(output.getvalue())

    def test_recoverable_motion_protocol_includes_precise_no_input_contract(self):
        for code in ("WINDOW_MOVED", "TARGET_MOVED", "FOREGROUND_PENDING"):
            with self.subTest(code=code):
                reply = self.reply_for(worker.RecoverableMotionError("重新识别", code))
                self.assertEqual(reply, {"id": "geometry", "ok": False, "error": "重新识别", "code": code, "dispatched": False})

    def test_terminal_or_unknown_error_protocol_never_claims_no_input(self):
        for error in (worker.VisionError("窗口已关闭"), RuntimeError("input status unknown")):
            with self.subTest(error=error):
                reply = self.reply_for(error)
                self.assertFalse(reply["ok"])
                self.assertNotIn("code", reply)
                self.assertNotIn("dispatched", reply)


if __name__ == "__main__":
    unittest.main(verbosity=2)
