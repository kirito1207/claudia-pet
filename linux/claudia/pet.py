"""桌宠本体（对应 Windows 版 app/src/Pet*.cs）：透明、不抢焦点的 Qt 窗口承载 web/index.html。

和 Windows 版的分工一样：网页负责画、动作、物理公式（pet-motion.js / dsh-physics.js）；外壳只管
窗口摆在哪、鼠标、读 Claude Code 插件写的状态文件、菜单、设置、通知、多开。

窗口坐标一律按 X 服务器的屏幕像素（XWayland 下也是；Qt 的高分屏缩放在 main.py 里关掉了，Qt 的坐标和它一致），网页里的物理也按这一套算。
2026-11-27 界面层从 GTK + WebKitGTK 换成 Qt（PySide6）+ Qt WebEngine：Qt 在 Linux 上跑在 GLib 的事件循环上，
定时器（GLib.timeout_add）、D-Bus（GNOME 扩展、锁屏）照旧。
「待在 Claude 窗口里」：Wayland 下桌宠看不到 Claude 的窗口，靠 GNOME Shell 扩展报来位置（claude_window.py）。
「待在终端机窗口里」同一套摆法，跟的窗口换成最后点过的终端机（扩展一并报来，读法见 window_state.py）。
扩展没装 / 没启用时一律待在桌面上。
"""
import math
import os
import time
from pathlib import Path

from gi.repository import GLib  # noqa: E402
from PySide6.QtCore import QPoint, Qt  # noqa: E402
from PySide6.QtGui import QAction, QCursor, QGuiApplication  # noqa: E402
from PySide6.QtWidgets import QApplication, QMenu, QMessageBox, QWidget  # noqa: E402

from . import actions, claude, i18n, pethub, store, system, update, web, xshape, xwin  # noqa: E402
from .claude_window import ClaudeWindowWatch  # noqa: E402
from .notices import TaskNoticePolicy, legacy_notice, pending_notices  # noqa: E402
from .window_state import overlaps_any, target_view, visible_rect  # noqa: E402

BASE_W, BASE_H = 582, 382   # 同 app/src/Pet.cs 的 BaseWidth、BaseHeight：宽 582 给人物两边各三个小角色，高 382 多留 20 给头顶的小卡片（web/text-size.js 的 BASE 同值）
STAGGER_X = 190
HOME_OFF_RIGHT = 40
DEFAULT_OFF_BOTTOM = 100   # 待在 Claude 窗口里：默认离 Claude 窗口右下角多远（同 Windows 版）
WALK_MIN_ROOM = 24

PHYSICS_RANGES = store.physics_ranges()   # 编号 → {min, max, default, step}，三端共用 web/physics.json
# 外观设置（同 app/src/Appearance.cs）：键 → 值的类型（string / number / bool）。外壳只认键和类型，颜色格式、透明度范围和默认值都在 web/appearance.js
APPEARANCE_KEYS = {"bubbleBg": "string", "bubbleBgOpacity": "number", "bubbleText": "string", "bubbleTextOpacity": "number",
                   "nameText": "string", "nameTextOpacity": "number", "textHalo": "bool"}


def num(v):
    return repr(float(v)) if isinstance(v, float) else str(v)


def _appearance_accepts(key, value):
    kind = APPEARANCE_KEYS[key]
    if kind == "string":
        return isinstance(value, str)
    if kind == "bool":
        return isinstance(value, bool)
    return isinstance(value, (int, float)) and not isinstance(value, bool)


TEXT_BASE = 1.4   # 文字大小显示 100% 实际是这么多倍（同 web/text-size.js 的 TEXT_BASE）；textSize 存的是显示值，范围 0.6–1.6（同人物大小）


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _shown_text_scale(settings):
    """文字大小的显示值。没有 textScaleV 的 settings.json 是旧版写的，textSize 存的是实际倍数（0.6–1.6）：
    除以 TEXT_BASE 取两位小数、夹进 0.6–1.6（1.4 → 1.0）；这个值下次存文字大小时随 textScaleV 一起换成新的"""
    v = settings.get("textSize")
    if not _is_number(v):
        return 1.0
    version = settings.get("textScaleV")
    if _is_number(version) and version >= 2:
        return float(v) if 0.6 <= v <= 1.6 else 1.0
    return _clamp(round(v / TEXT_BASE, 2), 0.6, 1.6) if 0.6 <= v <= 1.6 else 1.0


def _clamp(v, lo, hi):
    return max(lo, min(v, hi))


def _ms():
    return GLib.get_monotonic_time() / 1000.0


def _screen_at(x, y):
    """(x, y) 所在的显示器；不在任何显示器上就用主显示器"""
    return QGuiApplication.screenAt(QPoint(int(x), int(y))) or QGuiApplication.primaryScreen()


def _workarea(screen):
    g = screen.availableGeometry()
    return g.x(), g.y(), g.width(), g.height()


class _HitLayer(QWidget):
    """盖在网页上的透明接鼠标层：拖动 / 单击 / 右键由外壳处理，网页只负责画。
    窗口只在桌宠本体、气泡、名牌、额度上收鼠标（X11 输入外形，见 apply_input_shape），别处点击直接落到后面的窗口"""

    def __init__(self, pet, parent):
        super().__init__(parent)
        self.pet = pet
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setMouseTracking(False)

    def mousePressEvent(self, e):
        g = e.globalPosition()
        self.pet.on_press(e.button(), g.x(), g.y())

    def mouseMoveEvent(self, e):
        g = e.globalPosition()
        self.pet.on_motion(g.x(), g.y())

    def mouseReleaseEvent(self, e):
        p = e.position()
        self.pet.on_release(e.button(), p.x(), p.y())

    def contextMenuEvent(self, e):
        e.accept()   # 右键菜单在松开时自己弹（on_release）


class Pet:
    def __init__(self):
        self.window = None
        self.view = None
        self.ready = False
        self.current = "claude"
        self.characters = []
        self.manifest_json = "{}"
        self.stamps = {}
        self.session_book = pethub.SessionBook()   # 各个会话最近的状态（负责人自己扫的、别的几只收到的都记在这），网页重新加载时重放
        self.leader_stamps = {}   # 负责人扫会话 / 通知文件用的，和网页那份分开：网页重新加载不用整份重扫、重发给大家
        self.page_w, self.page_h, self.page_foot = BASE_W, BASE_H, 62.0
        self.shown_foot = 0.0
        self.shown_scale = 0.0
        self.x = self.y = 0
        self.w, self.h = BASE_W, BASE_H
        self.hit_rects = None
        self.feet_gap = 0   # 网页报来的脚底到画布底边多远（画布像素），随 hitRects 一起来
        self.applied_hit = None
        self.concealed = self.session_locked = self.user_hidden = False
        self.shown = False
        self.desktop_mode = True
        self.terminal_mode = False   # 待在终端机窗口里（desktop_mode 为假时才有意义）
        self.terminal_id = None      # 现在跟的终端机窗口的编号（扩展报的 terminals[].id）：它看不见了才退到队里下一个，见 window_state.pick_terminal
        self.was_standalone = False
        self.claude_pids = set()
        self.claude_watch = None
        self.last_claude = None      # 上次按哪个 Claude 窗口（终端机窗口里是最后点过的终端机）范围摆的：变了就按离右下角多远重新摆
        self.off_right, self.off_bottom = 0, DEFAULT_OFF_BOTTOM
        self.vis_applied = False
        self.claude_seen_at = None
        self.claude_window_seen = False   # 这次运行里 GNOME 扩展找到过 Claude 窗口没有（找到过又没了 = 收进托盘）
        self.follow_since = time.monotonic()
        self.top_at = 0.0
        self.state_cleaned_at = 0.0
        self.yielding = False   # 桌面模式「全屏时让开」：她这块屏上前台窗口全屏，先藏起来（见 update_yield）
        # 拖动 / 飞行
        self.pressed = self.dragging = self.flying = False
        self.down = (0, 0)
        self.motion_id = 0
        self.drag_t0 = 0.0
        self.last_held = (0, 0, 0.0)   # 拖动中最后一次看到左键还按着时：鼠标在哪、什么时候（_ms），松手按它算
        self.drag_timer = None
        self.last_bounds = None
        self.last_pos = None
        # 走路
        self.walking = False
        self.walk = None
        self.walk_timer = None
        # 其他
        self.menu = None
        self.settings_window = None
        self.tray = None
        self.notices = TaskNoticePolicy(time.time())
        self.hotkey_failed = False
        self.leaving = False
        self.hub = None
        self.is_leader = False   # 拿着负责人锁（托盘、快捷键、通知、名单都归它管，见 pethub.py）
        self.leader_since = 0.0
        self.update_checked_at = 0.0   # 检查更新：上次问的时间（秒），当上负责人时从 update.json 读
        self.update_checking = False
        self.update_to_say = None      # 有新版本、还没说：等她露着脸、网页好了再说
        self.leader_lock = None  # main.py 启动时抢到了就交进来；接手时自己抢
        self.crashes = []
        self.scale_timer = None
        self.js_errors = self.image_errors = 0

    # ================= 启动 =================
    def start(self):
        if self.leader_lock is not None:   # 启动时就是负责人：素材由它同步
            store.sync_resources()
        self.was_standalone = store.standalone()
        self.claude_watch = ClaudeWindowWatch(self.on_claude_window)
        self.desktop_mode = self.want_desktop()
        self.terminal_mode = self.want_terminal()
        self.load_follow_offsets()
        c = store.settings.get("character")
        self.current = c if isinstance(c, str) else "claude"
        store.log(f"运行方式：{'独立运行' if self.was_standalone else '跟着 Claude'}，{'待在桌面上' if self.desktop_mode else '待在终端机窗口里' if self.terminal_mode else '待在 Claude 窗口里'}（GNOME 扩展{'在' if self.claude_watch.available else '不在'}）")

        # 不归窗口管理器管的窗口（X11 override-redirect，Qt 的 X11BypassWindowManagerHint）：GNOME 会把普通窗口推回屏幕里
        # （头顶的透明区伸不出屏幕顶，碰边判定就不对），挪窗口也要先经过它、拖起来慢半拍。这种窗口自己定位置、挪了马上生效，
        # 天然在最上层、不进任务栏
        w = self.window = QWidget()
        w.setWindowTitle(store.APP_NAME)
        w.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.X11BypassWindowManagerHint
                         | Qt.WindowType.WindowStaysOnTopHint | Qt.WindowType.Tool | Qt.WindowType.WindowDoesNotAcceptFocus)
        w.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        w.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        w.setAttribute(Qt.WidgetAttribute.WA_X11DoNotAcceptFocus)
        self.w, self.h = round(BASE_W * self.scale()), round(BASE_H * self.scale())
        w.setFixedSize(self.w, self.h)

        self.view = web.create(self.on_web_message, transparent=True)
        self.view.setParent(w)
        self.view.set_zoom_level(self.scale())
        self.hit = _HitLayer(self, w)
        self.layout_children()
        self.view.on_started = self.on_load_started
        self.view.on_loaded = self.on_load
        self.view.on_crash = self.on_web_crash

        # 先「隐形」打开：窗口就在该在的位置，但外形（SHAPE）是空的，屏幕上看不见；人物画好了再恢复外形。
        # 网页画出人物之前，窗口里是空的，直接显示会看到名牌先出来、图片的占位框（2026-11-17 用户说打开时看到方框闪）。
        # 不挪到屏幕外再挪回来：挪回来的头几帧网页还没重画，同样会闪。藏起来也是把外形设成空（不靠不透明度：
        # 不归窗口管理器管的窗口，GNOME 不一定认它的不透明度）
        self.revealed = False
        self.place_home(initial=True)
        w.winId()   # 先建好 X 窗口，映射到屏幕之前就设好外形：一出现就是隐形的
        self.on_realize()
        w.move(self.x, self.y)
        w.show()
        self.apply_input_shape(force_empty=True)
        store.log(f"窗口 0x{self.xid():x}")
        self.view.load_uri(store.page_url("index.html"))

        if self.leader_lock is not None:
            self.become_leader()
        else:
            self.hub = pethub.HubClient(self)
            self.hub.start()   # 回调都在主循环开始后才来
        system.watch_lock(self.on_lock)
        GLib.timeout_add(300, self._guard(self.poll))
        GLib.timeout_add(1000, self._guard(self.tick))

    @staticmethod
    def _guard(fn):
        def run():
            try:
                fn()
            except Exception as e:
                import traceback
                store.log("定时任务出错: " + "".join(traceback.format_exception(e))[-1500:])
            return True
        return run

    # ================= 网页 =================
    def js(self, code):
        web.run_js(self.view, code)

    def layout_children(self):
        """网页和接鼠标层都铺满窗口（窗口改大小后再调一次）"""
        self.view.setGeometry(0, 0, self.w, self.h)
        self.hit.setGeometry(0, 0, self.w, self.h)
        self.hit.raise_()

    def on_load_started(self):
        if os.environ.get("CLAUDIA_DEBUG"):
            store.log("load started")
        self.stop_motion()
        self.ready = False
        self.hit_rects = None

    def on_load(self, ok=True):
        if os.environ.get("CLAUDIA_DEBUG"):
            store.log(f"load finished ok={ok}")
        if not ok:
            store.log("网页没加载成功")
        self.load_characters()
        self.js(f"init({self.manifest_json}); setLanguage({store.dumps(i18n.current())}); setCharacter({store.dumps(self.current)}, true); "
                f"setAuraMode({store.dumps(self.aura_mode())}); setShowName({'true' if self.show_name() else 'false'}); "
                f"setQuotaStyle({store.dumps(self.quota_style())}); setAppearance({store.dumps(self.appearance_values())}); "
                f"setBehavior({store.dumps(self.behavior_state())})")
        last = store.settings.get("lastVersion")
        if not isinstance(store.settings.get("whatsNewSeen"), str):
            store.settings["whatsNewSeen"] = last or store.version()
            store.save_settings()
        if last != store.version():
            store.settings["lastVersion"] = store.version()
            store.save_settings()
        self.ready = True
        self.update_hit_rects()
        self.update_page_hidden()
        self.apply_sizes(anchor="corner")
        self.stamps.clear()
        self.poll()
        if len(self.session_book):   # 网页重新加载了：会话状态重放一遍
            self.js(f"setSessionStates('claude', {store.dumps(self.session_book.values())})")
        GLib.timeout_add(3000, self.reveal)

    def on_web_crash(self, reason):
        store.log(f"网页进程退出：{reason}")
        now = time.monotonic()
        self.crashes = [t for t in self.crashes if now - t < 600]
        if len(self.crashes) >= 3:
            store.log("10 分钟内崩溃太多次，不再自动恢复")
            return
        self.crashes.append(now)
        self.ready = False
        self.view.reload()

    # 人物画出来了没有：当前立绘（或动画画布）有内容，换装的淡入也结束了。名牌、额度先画好，人物晚零点几秒才淡入，
    # 先露出来会看到一个没有人的名牌（2026-11-17）
    DRAWN_JS = ("(() => { const s = document.getElementById('stage'); if (!s || s.classList.contains('swap')) return false;"
                " const i = document.querySelector('#body img.on'); const c = document.querySelector('html.sheet-on canvas.sheet');"
                " return !!(c || i && i.complete && i.naturalWidth > 0); })()")

    def reveal_when_drawn(self):
        if self.revealed:
            return False

        def got(v):
            if v is True:
                GLib.timeout_add(80, self.reveal)   # 再等几帧，让淡入开个头
            else:
                GLib.timeout_add(100, self.reveal_when_drawn)
        web.eval_js(self.view, self.DRAWN_JS, got)
        return False

    def xid(self):
        return int(self.window.winId()) if self.window is not None else 0

    def on_realize(self, *_):
        xshape.set_visible(self.xid(), False)   # 映射到屏幕之前就设好：一出现就是隐形的
        self.apply_input_shape(force_empty=True)

    def reveal(self):
        if self.revealed or self.window is None:
            return False
        self.revealed = True
        self.apply_visibility()
        return False

    def on_screen(self):
        """现在该不该看得见：画好了、没被藏起来（快捷键 / 菜单），在 Claude 窗口里时 Claude 也看得见、她没被别的窗口盖住，
        桌面模式下没在给全屏窗口让路"""
        return self.revealed and not self.concealed and self.shown and not self.yielding

    def apply_visibility(self):
        vis = self.on_screen()
        if vis == self.vis_applied or self.window is None:
            return
        self.vis_applied = vis
        if not vis:
            self.close_menu()
        xshape.set_visible(self.xid(), vis)
        self.applied_hit = None
        self.apply_input_shape(force_empty=not vis)
        if vis:
            self.top_at = 0
            self.keep_on_top()
            self.update_hit_rects()
        self.update_page_hidden()

    def set_shown(self, v):
        if self.shown == v:
            return
        self.shown = v
        self.apply_visibility()

    def on_web_message(self, m):
        if "hitRects" in m:
            if isinstance(m["hitRects"], list):
                reported, old_b = self.hit_rects is not None, self.body_margins()[3]
                self.hit_rects = m["hitRects"]
                gap = m.get("feetGap")
                self.feet_gap = gap if isinstance(gap, (int, float)) and not isinstance(gap, bool) and gap > 0 else 0
                self.update_hit_rects()
                if reported and self.body_margins()[3] != old_b:   # 第一次报来是启动摆位，不算开关变了
                    self.replace_for_feet_gap(old_b)
                if not self.revealed and not getattr(self, "reveal_polling", False):
                    self.reveal_polling = True
                    GLib.timeout_add(100, self.reveal_when_drawn)
            return
        if isinstance(m.get("motion"), dict):
            self.accept_motion(m["motion"])
            return
        if "walk" in m:
            self.handle_walk(m["walk"] if isinstance(m["walk"], dict) else None)
            return
        if "jsError" in m:
            if self.js_errors < 20:
                self.js_errors += 1
                store.log("网页脚本出错: " + str(m["jsError"]))
            return
        if "videoError" in m:   # 网页重读 / 改播待机，见 sheet-player.js 的 videoTrouble
            self.video_errors = getattr(self, "video_errors", 0) + 1
            if self.video_errors <= 30:
                store.log("视频出错: " + str(m["videoError"]))
            return
        if "imageError" in m and self.image_errors < 5:
            self.image_errors += 1
            store.log("立绘加载失败: " + str(m["imageError"]))

    def load_characters(self):
        """扫一遍角色目录（素材、character.json），整份交给网页的清单也跟着换"""
        self.manifest = store.manifest()
        self.apply_manifest()

    def apply_manifest(self):
        m = self.manifest
        self.manifest_json = store.dumps(m)
        self.characters = [(k, (v or {}).get("name") or k) for k, v in m["characters"].items()]
        if not any(c[0] == self.current for c in self.characters):
            self.current = self.characters[0][0] if self.characters else "claude"

    def refresh_character_name(self, cid):
        """改了名字：只换清单里这一个名字，不重扫素材（2026-11-27）"""
        info = (getattr(self, "manifest", None) or {}).get("characters", {}).get(cid)
        if not isinstance(info, dict):
            self.load_characters()
            return
        custom = store.names().get(cid)
        info["name"] = custom.strip() if isinstance(custom, str) and custom.strip() else info.get("defaultName") or cid
        self.apply_manifest()

    # ================= 读 Claude Code 插件写的状态 =================
    def poll(self):
        self.leader_tick()   # 负责人的活不看自己的网页好没好：别的几只的卡片不能跟着停更（2026-11-27 Codex 复审）
        if not self.ready:
            return
        cid = "claude"
        cutoff = time.time() - 600
        for kind in ("state", "quota", "sessions"):
            f = store.STATE / f"{cid}-{kind}.json"
            result = store.changed_state(
                f, self.stamps, max_bytes=1_000_000, not_before=cutoff if kind == "state" else None,
            )
            if result is None:
                continue
            value, modified = result
            data = store.dumps(value)
            if kind == "sessions":
                self.js(f"setSessions({store.dumps(cid)}, {data})")
            elif kind == "state":
                notice = legacy_notice(value)
                if notice:
                    self.task_notice(*notice)
                self.js(f"applyCharState({store.dumps(cid)}, {data})")
            else:
                self.js(f"setQuota({store.dumps(cid)}, {data}, {int(modified)})")

    # ================= 负责人的活 =================
    # 系统里只能有一份的事都在这一段（2026-11-27 收拢：原来散在 poll / tick / 好几个函数里各自判断 is_leader）：
    # become_leader 一次开齐（协调中心、托盘、快捷键），give_up_leading 一次关掉；每 0.3 秒的活都从 leader_tick 进
    # （扫会话发给大家、弹任务通知、每小时清旧状态文件），不看自己的网页好没好。别的地方只剩几处看 is_leader：
    # 快捷键注册、通知和托盘刷新（托盘在负责人这儿）、设置页显示快捷键占用
    def become_leader(self):
        """当负责人：开协调中心、托盘、隐藏快捷键（每 0.3 秒的活见 leader_tick）"""
        self.is_leader = True
        store.log("当负责人")
        self.leader_since = time.time()
        checked = update.load().get("checkedAt")
        self.update_checked_at = checked if isinstance(checked, (int, float)) else 0
        try:
            store.STATE.mkdir(parents=True, exist_ok=True)
            (store.STATE / "pet.pid").write_text(str(os.getpid()))
        except OSError:
            pass
        if self.hub:
            self.hub.close()
        self.hub = pethub.HubServer(self, sessions=self.session_book)
        self.hub.start()
        self.tray = system.make_tray(self.build_tray_menu, self.show_again)
        self.register_hotkey(startup=True)
        self.push_settings()

    def give_up_leading(self):
        """不当负责人了（要走了）：马上放开锁、关掉托盘，下一任才能立刻接手"""
        if not self.is_leader:
            return
        self.is_leader = False
        if self.tray:
            self.tray.remove()
            self.tray = None
        if self.hub:
            self.hub.close()
        if self.leader_lock is not None:
            try:
                os.close(self.leader_lock)
            except OSError:
                pass
            self.leader_lock = None

    def hub_try_lead(self):
        fd = claude.take_lock("leader")
        if fd is None:
            return False
        self.leader_lock = fd
        self.become_leader()
        self.hub.adopt()   # 崩溃的上一任、没在跑的几只叫回来
        return True

    def leader_tick(self):
        if not self.is_leader:
            return
        self.scan_sessions()
        for notice in pending_notices(self.leader_stamps):
            self.task_notice(*notice)
        self.clean_stale_state()
        self.update_tick()

    # ---- 检查更新（规则见 update.py）：负责人一天最多问一次 GitHub，有新版本让她说一次 ----
    def update_tick(self):
        if self.update_to_say and self.ready and not self.concealed and not self.user_hidden:
            v, self.update_to_say = self.update_to_say, None
            self.js(f"say({store.dumps(i18n.t('pet.updateAvailable', version=v))})")
            d = update.load()
            d["notified"] = v   # 同一个版本只说一次
            update.save(d)
        if self.update_checking or not store.app_on("checkUpdates"):
            return
        if time.time() - self.leader_since < update.FIRST_DELAY_S:   # 刚启动先不抢网络
            return
        if time.time() - self.update_checked_at < update.INTERVAL_S:
            return
        self.check_update_now()

    def check_update_now(self):
        """现在问一次（到点了、或者设置里点了「现在检查」）。在后台线程问，问完回主线程记下结果"""
        if self.update_checking:
            return
        self.update_checking = True
        self.update_checked_at = time.time()   # 没问成也算问过：一天后再试，不每 0.3 秒重试
        self.push_settings()
        update.fetch(lambda release, error: GLib.idle_add(lambda: (self.update_done(release, error), False)[1]))

    def update_done(self, release, error):
        self.update_checking = False
        d = update.load()
        d["checkedAt"] = self.update_checked_at
        if release:
            v, url = release
            d.update(latest=v, url=url)
            d.pop("error", None)
            is_new = update.newer(v, store.version())
            store.log(f"有新版本 {v}（现在 {store.version()}）" if is_new else f"检查更新：已是最新（{v}）")
            if is_new and d.get("notified") != v:
                self.update_to_say = v
        else:
            d["error"] = error
            store.log("检查更新没成：" + str(error))
        update.save(d)
        if isinstance(self.hub, pethub.HubServer):
            self.hub.tell_app_changed()   # 别的几只的设置页也跟着显示
        self.push_settings()

    def hub_check_update(self):
        if self.is_leader:
            self.check_update_now()

    def scan_sessions(self):
        """各个 Claude Code 会话的状态：只有负责人扫目录，扫到的变化自己用、经 pethub 发给大家"""
        cutoff = time.time() - pethub.SessionBook.KEEP_S
        changed = []
        for f in store.STATE.glob("claude-session-*.json"):
            result = store.changed_state(f, self.leader_stamps, max_bytes=65536, not_before=cutoff)
            if result:
                changed.append(result[0])
        # 记进 session_book（协调中心拿的是同一份）、发给大家，再交给自己的网页
        self.show_sessions(self.hub.share_sessions(changed))

    def receive_sessions(self, states):
        """负责人发来的会话状态：记下来，网页好了就交给它。坏记录只跳过那一条"""
        self.show_sessions(self.session_book.merge(states))

    def show_sessions(self, good):
        if good and self.ready:
            self.js(f"setSessionStates('claude', {store.dumps(good)})")

    def clean_stale_state(self):
        """插件每个会话写一个 claude-session-<sid>.json、一个 claude-notify-<sid>.json，自己从不删。这两种只认最近 10 分钟 / 2 分钟的，
        超过一天的由负责人删掉（当上负责人时一次、之后每小时一次；几只一起删会抢）。Windows 版见 Pet.Leader.cs 的 CleanStaleState"""
        now = time.time()
        if now - self.state_cleaned_at < 3600:
            return
        self.state_cleaned_at = now
        n = 0
        for pattern in ("claude-session-*.json", "claude-notify-*.json"):
            for f in store.STATE.glob(pattern):
                try:
                    if now - f.stat().st_mtime > 86400:
                        f.unlink()
                        n += 1
                except OSError:
                    pass
        if n:
            store.log(f"清掉 {n} 个一天前的会话状态文件")

    # ---- 任务通知（只从第一只弹） ----
    def task_notice(self, nid, kind, ts):
        if not self.is_leader:
            return
        enabled = store.app_on("notifyWaiting" if kind == "waiting" else "notifyResults")
        window_state = self.claude_watch.state if self.claude_watch and self.claude_watch.available else None
        foreground = bool(window_state and window_state.get("focused") is True)
        if not self.notices.accept(nid, kind, ts, time.time(), enabled, foreground, store.app_on("notifyBackgroundOnly")):
            return
        kind = kind if kind in ("waiting", "error") else "complete"
        system.notify(i18n.t(f"notice.{kind}.title"), i18n.t(f"notice.{kind}.text"), warn=kind == "error")

    # ================= 每秒一次 =================
    def tick(self):
        if self.leaving:
            return
        self.check_run_mode()
        self.claude_pids = claude.claude_app_pids()
        now = time.monotonic()
        if self.claude_pids:
            self.claude_seen_at = now
        elif not store.standalone() and not self.terminal_mode:   # 终端机窗口里 Claude 没开也不退出
            # 开着时看不到 Claude 了：等 2 秒确认是真的关了，再退出；从一开始就没看到 Claude，等 30 秒
            never = self.claude_seen_at is None
            if now - (self.follow_since if never else self.claude_seen_at) > (30 if never else 2):
                store.log(("没找到 Claude 桌面端，" if never else "Claude 关了，") + store.APP_NAME + (" 退出" if never else " 跟着退出"))
                self.quit()
                return
        self.follow_place()
        self.update_yield()

    def claude_found(self):
        st = self.claude_watch.state if self.claude_watch else None
        return bool(st and st.get("found"))

    def want_desktop(self):
        """该待在哪：选了桌面就桌面；没有 GNOME 扩展只能待在桌面。最小化不算没找到：最小化时她跟着藏起来。
        扩展找不到 Claude 窗口时分两种（不改存着的设置）：
        - 这次运行里找到过、后来没了：Claude 点 × 收进了托盘。照 Windows 版（Pet.Follow.cs 的 WantDesktop）：
          独立运行才去桌面；跟着 Claude 时跟着藏起来，Claude 窗口出来再露面（2026-11-22 用户说点 × 后桌面上多出一只）。
        - 从启动起一次都没找到：可能是扩展认不出这个 Claude，先待在桌面上，免得整只看不见。"""
        if not (self.claude_watch and self.claude_watch.available):
            return True
        if self.on_desktop():
            return True
        if self.on_terminal():   # 终端机窗口里不看 Claude 在不在
            return False
        if self.claude_found():
            self.claude_window_seen = True
            return False
        return store.standalone() or not self.claude_window_seen

    def want_terminal(self):
        return self.on_terminal() and not self.want_desktop()

    def check_area(self):
        desk = self.want_desktop()
        term = self.on_terminal() and not desk
        if desk != self.desktop_mode or term != self.terminal_mode:
            self.switch_area(desk, term)

    def check_run_mode(self):
        s = store.standalone()
        if s != self.was_standalone:
            self.was_standalone = s
            if not s:
                self.follow_since = time.monotonic()
                self.claude_seen_at = None
            store.log("运行方式：" + ("独立运行" if s else "跟着 Claude"))
            self.push_settings()
        self.check_area()

    def on_claude_window(self, watch):
        """扩展报来新状态（Claude 窗口挪了、改大小、最小化、换工作区、被盖住，或者扩展出现 / 消失了）"""
        was = getattr(self, "ext_seen", None)
        if was != watch.available:
            self.ext_seen = watch.available
            self.push_settings()
        self.check_area()
        self.follow_place()
        self.update_yield()

    def switch_area(self, desktop, terminal=False):
        """真正换地方（不改设置）：改了「待在哪」、扩展出现 / 消失、独立运行时 Claude 开了 / 关了"""
        if self.window is None:
            self.desktop_mode, self.terminal_mode = desktop, terminal
            return
        self.stop_walk(None)   # 走路停下时按现在的地方存位置，所以放在改 terminal_mode 之前
        self.stop_motion(False)
        reload_offsets = terminal != self.terminal_mode   # Claude 和终端机各记各的离右下角多远
        if self.terminal_mode and not terminal:   # 离开终端机：Claude 没开的话 30 秒后再走，不是马上就走
            self.follow_since = time.monotonic()
            self.claude_seen_at = None
        self.desktop_mode, self.terminal_mode = desktop, terminal
        self.terminal_id = None   # 进终端机窗口时从队头重新挑
        if reload_offsets:
            self.load_follow_offsets()
        self.last_claude = None
        store.log("换到" + ("桌面上" if desktop else " 终端机窗口里" if terminal else " Claude 窗口里"))
        if desktop:
            self.place_on_desktop()
            self.set_shown(True)
        else:
            self.shown = False   # 下面按 Claude 窗口重新摆，摆好了才露出来
            self.apply_visibility()
            self.follow_place()

    def place_home(self, initial=False):
        if self.desktop_mode:
            self.place_on_desktop(initial=initial)
        else:
            self.shown = False
            self.follow_place(initial=initial)

    # ================= 跟着 Claude 窗口 =================
    # 照 Windows 版（Pet.Follow.cs）：位置按「离 Claude 窗口右下角多远」记；Claude 窗口挪动、改大小，她跟着走；
    # 拖到窗口外松手会被推回来。Claude 最小化、不在当前工作区、或者她站的地方被别的窗口盖住时藏起来
    def follow_key(self):
        return "followTerminal" if self.terminal_mode else "follow"

    def load_follow_offsets(self):
        self.off_right, self.off_bottom = self.home_off_right(), DEFAULT_OFF_BOTTOM
        f = store.settings.get(self.follow_key())
        if isinstance(f, dict):
            try:
                self.off_right = int(f.get("right", self.off_right))
                self.off_bottom = int(f.get("bottom", self.off_bottom))
            except (TypeError, ValueError):
                pass

    def vscode_follow(self):
        v = store.app.get("vscodeFollow")   # 所有桌宠共用
        return v if v in store.VSCODE_FOLLOWS else "panel"

    def target_view(self):
        view = target_view(self.claude_watch.state if self.claude_watch else None, self.terminal_mode, self.vscode_follow(), self.terminal_id)
        if self.terminal_mode:
            new_id = view.get("id") if view else None
            if new_id != self.terminal_id:
                self.terminal_id = new_id
                self.last_claude = None   # 换了终端机：下一次按存着的离右下角多远摆（和点终端机切过去一样）
        return view

    def target_rect(self):
        """Claude 主窗口（终端机窗口里是最后点过的终端机）看得见时它的范围 (left, top, right, bottom)，
        看不见（没开、没点过、最小化、关了、在别的工作区）返回 None"""
        return visible_rect(self.target_view())

    def body_rect(self):
        """人物本体在屏幕上的范围（能点到的区域里最大的那块）"""
        best = None
        for r in self.hit_rects or []:
            if isinstance(r, list) and len(r) == 4 and all(isinstance(v, (int, float)) for v in r):
                if best is None or r[2] * r[3] > best[2] * best[3]:
                    best = r
        if best is None:
            return self.x, self.y, self.x + self.w, self.y + self.h
        z = self.zoom()
        return (self.x + best[0] * z, self.y + best[1] * z, self.x + (best[0] + best[2]) * z, self.y + (best[1] + best[3]) * z)

    def covered(self):
        """她站的地方有没有被叠在 Claude 窗口（终端机窗口里是终端机）上面的窗口盖住（盖住一点也算：Wayland 下没法只挡一部分，整只藏起来）"""
        return overlaps_any(self.target_view(), self.body_rect())

    def follow_place(self, initial=False):
        """按 Claude 窗口现在的样子把她摆好：扩展报来新状态、每秒一次都走这里"""
        if self.window is None:
            return
        if self.desktop_mode:
            if not initial:
                self.desktop_place()
            return
        c = self.target_rect()
        if c is None:
            self.stop_motion(False)
            self.stop_walk(None)
            self.set_shown(False)
            return
        if self.dragging or self.flying:   # 你在拖：随你（Claude 窗口挪了，边界跟着挪）
            self.last_claude = c
            self.update_motion_geometry()
            return
        changed = self.last_claude != c
        if initial or not self.shown or changed:
            x, y = c[2] - self.w - self.off_right, c[3] - self.h - self.off_bottom
        else:
            x, y = self.x, self.y
        self.last_claude = c
        if self.known_body_margins():   # 本体范围未知时原样摆，网页报来后下一次再按本体夹
            x0, y0, x1, y1 = self.bounds()
            x, y = _clamp(x, x0, x1), _clamp(y, y0, y1)
        if initial:
            self.x, self.y = x, y
        elif not self.walking:
            self.move_to(x, y)
        self.set_shown(not self.covered())

    def save_follow_offsets(self):
        """拖完松手、走完路、改完大小：推回 Claude 窗口里，记下离右下角多远"""
        c = self.target_rect()
        if c is None or not self.known_body_margins():   # 本体范围未知时不存：这时的位置是启动时原样摆的，不是拖出来的
            return
        x0, y0, x1, y1 = self.bounds()
        x, y = _clamp(self.x, x0, x1), _clamp(self.y, y0, y1)
        self.move_to(x, y)
        self.off_right, self.off_bottom = c[2] - (x + self.w), c[3] - (y + self.h)
        self.last_claude = c
        store.settings[self.follow_key()] = {"right": self.off_right, "bottom": self.off_bottom}
        store.save_settings_soon()   # 缩放动画每一帧都会来，停下再写

    # ================= 窗口位置 =================
    def move_to(self, x, y):
        x, y = int(round(x)), int(round(y))
        if (x, y) != (self.x, self.y):
            self.x, self.y = x, y
            self.window.move(x, y)
        return True

    def work_area(self, at_pointer=False):
        """桌宠能活动的范围：所在显示器的工作区（不含顶栏、任务栏）；拖着她的时候按鼠标所在的显示器算"""
        if at_pointer:
            px, py = self.pointer()
            x, y, w, h = _workarea(_screen_at(px, py))
        else:
            x, y, w, h = _workarea(_screen_at(self.x + self.w // 2, self.y + self.h // 2))
        return x, y, x + w, y + h

    def area_rect(self):
        """她能活动的范围：桌面上是显示器工作区，Claude 窗口里是 Claude 窗口（终端机窗口里是终端机）"""
        if not self.desktop_mode:
            c = self.target_rect()
            if c is not None:
                return c
        return self.work_area(at_pointer=self.dragging)

    def known_body_margins(self):
        """窗口比人物大（头顶留着气泡的地方，左右也有空）：人物本体离窗口左、上、右边各多远（窗口像素）。
        第四个数是脚底离窗口底边多远：窗口底下留给名牌、额度的那块，网页报 feetGap = 这块里没被文字占用的那段：名牌和额度都不显示时脚就能贴到底边，显示时只留文字实际占的高度。
        本体 = 网页报来的能点到的区域里最大的那块。碰边、走到边都按本体算，不然头离屏幕顶还有一截就被弹回来
        （2026-11-17 用户说「上边的判定有问题」）。拖动、飞行时用开始那一刻的，免得边界跟着气泡变来变去"""
        if (self.dragging or self.flying) and getattr(self, "motion_margins", None):
            return self.motion_margins
        best = None
        for r in self.hit_rects or []:
            if isinstance(r, list) and len(r) == 4 and all(isinstance(v, (int, float)) for v in r):
                if best is None or r[2] * r[3] > best[2] * best[3]:
                    best = r
        if best is None:
            return None   # 网页还没报过能点到的区域（刚启动、刚换页）：本体范围未知；要保存的位置、读回来的位置不能按 0 夹
        z = self.zoom()
        return (max(0, round(best[0] * z)), max(0, round(best[1] * z)), max(0, round(self.w - (best[0] + best[2]) * z)),
                max(0, round(self.feet_gap * z)))

    def body_margins(self):
        return self.known_body_margins() or (0, 0, 0, 0)

    def bounds(self):
        """窗口左上角能去的范围 (minX, minY, maxX, maxY)：人物本体不出工作区；脚底最低到工作区底边（名牌或额度显示时脚底空位只算文字下面没用到的那段，文字底边最低到工作区底边，文字才看得见）"""
        l, t, r, b = self.area_rect()
        ml, mt, mr, mb = self.body_margins()
        min_x, max_x = l - ml, max(l - ml, r - self.w + mr)
        min_y, max_y = t - mt, max(t - mt, b - self.h + mb)
        return min_x, min_y, max_x, max_y

    def replace_for_feet_gap(self, old_b):
        """网页报来的脚底空位变了（名牌、额度开关，文字大小，额度行数）：站在旧地板上的她落到新地板，别处的只按新地板夹；
        位置是存下的离右下角多远，不跟着改的话下次 Claude 窗口一动她又跳回旧的高度。横向不动。没在摆着（藏着、拖着、飞着）或本体范围未知时不管"""
        if self.dragging or self.flying or self.window is None or not self.shown or not self.known_body_margins():
            return
        x0, y0, x1, y1 = self.bounds()
        b = self.body_margins()[3]
        y = y1 if abs(self.y - (y1 - b + old_b)) <= 2 else self.y   # 差 2 像素内算站在地板上（取整、文字大小改窗口时的误差）
        y = _clamp(y, y0, y1)
        if y != self.y:
            self.move_to(self.x, y)
            self.save_position()

    def place_on_desktop(self, initial=False):
        """启动时 / 回到默认位置：摆到上次的位置；没记过就放主屏幕右下角，站在任务栏上面"""
        d = store.settings.get("desk")
        if isinstance(d, dict) and "x" in d and "y" in d:
            x, y = int(d["x"]), int(d["y"])
            ax, ay, aw, ah = _workarea(_screen_at(x + self.w // 2, y + self.h // 2))
        else:
            ax, ay, aw, ah = _workarea(QGuiApplication.primaryScreen())
            x, y = ax + aw - self.w - self.home_off_right(), ay + ah - self.h + self.body_margins()[3]
        if not isinstance(d, dict) or "x" not in d or "y" not in d or self.known_body_margins():   # 存下的位置：本体范围未知时先原样摆，网页报来后由 desktop_place 夹
            ml, mt, mr, mb = self.body_margins()
            x = _clamp(x, ax - ml, ax + aw - self.w + mr)
            y = _clamp(y, ay - mt, ay + ah - self.h + mb)
        if initial:
            self.x, self.y = x, y
            self.shown = True
        else:
            self.move_to(x, y)
            self.set_shown(True)
        self.top_at = 0
        self.keep_on_top()

    def desktop_place(self):
        if self.dragging or self.flying:
            self.update_motion_geometry()
            return
        if not self.walking and self.known_body_margins():
            # 分辨率、任务栏变了，或者那块屏幕拔掉了：夹回看得见的地方（本体范围未知时不夹）
            x0, y0, x1, y1 = self.bounds()
            x, y = _clamp(self.x, x0, x1), _clamp(self.y, y0, y1)
            if (x, y) != (self.x, self.y):
                self.move_to(x, y)
        self.keep_on_top()

    def keep_on_top(self):
        if not self.on_screen() or self.window is None:
            return
        if self.menu is not None and self.menu.isVisible():
            return   # 右键菜单开着：别把她抬到菜单上面
        # 不定时抬：前台窗口换了才抬一次（别的窗口被激活时可能压到她上面），刚露出来、刚摆到桌面上时抬一次（top_at 清零）。
        # 原来每 5 秒抬一次（2026-11-27 改，同 Windows 版 11-26 去掉每 5 秒的 KeepOnTop）；desktop_place 每秒调这里，只量一下前台窗口
        active = xwin.active_window()
        if self.top_at and active == getattr(self, "last_active", None):
            return
        self.last_active = active
        self.top_at = 1
        self.window.raise_()

    # ---- 桌面上的层级、全屏时让开、鼠标穿透（2026-11-26，Windows 版见 Pet.Fullscreen.cs） ----
    # Linux 只有两档：她是不归窗口管理器管的窗口（override-redirect），没法像普通窗口那样被别人盖住，所以没有「不置顶」。
    #   top    始终在最上面（前台窗口换了就抬一次，keep_on_top）
    #   yield  默认：她这块屏上的前台窗口全屏（浏览器 F11 / 视频全屏、放映、游戏）就藏起来，退出全屏再出来
    # 全屏看前台窗口的 _NET_WM_STATE_FULLSCREEN（xwin）；GNOME 扩展在时用扩展报的 focusFullscreen（Wayland 原生窗口 X11 看不到）。
    # 每秒查一次（tick），扩展报新状态时也查
    DESK_LAYERS = ("top", "yield")

    def desk_layer(self):
        v = store.app.get("deskLayer")   # 所有桌宠共用（2026-11-27）
        return v if v in self.DESK_LAYERS else "yield"   # Windows 的「不置顶」这里没有，按默认

    def click_through(self):
        return store.app_on("clickThrough")   # 所有桌宠一起开关（共用设置，2026-11-27）

    def fullscreen_rect(self):
        st = self.claude_watch.state if self.claude_watch and self.claude_watch.available else None
        if st is not None and "focusFullscreen" in st:
            r = st.get("focusFullscreen")
            try:
                x, y, w, h = (float(v) for v in r)
                return x, y, x + w, y + h
            except (TypeError, ValueError):
                return None
        return xwin.fullscreen_front()

    def should_yield(self):
        if not self.desktop_mode or self.desk_layer() != "yield" or self.dragging or self.flying:
            return False
        r = self.fullscreen_rect()
        if r is None:
            return False
        mine = _screen_at(self.x + self.w // 2, self.y + self.h // 2)
        theirs = _screen_at((r[0] + r[2]) / 2, (r[1] + r[3]) / 2)
        return mine is theirs

    def update_yield(self):
        y = self.should_yield()
        if y == self.yielding:
            return
        self.yielding = y
        store.log("有全屏窗口：让开" if y else "全屏结束：回到最上面")
        if y:
            self.stop_walk(None)
        self.apply_visibility()

    def set_desk_layer(self, value):
        if value not in self.DESK_LAYERS:
            return
        store.log("桌面上的层级：" + ("始终在最上面" if value == "top" else "全屏时让开"))
        self.set_app("deskLayer", value)   # 大家一起换

    def set_click_through(self, on):
        store.log("鼠标穿透：" + ("开" if on else "关"))
        self.set_app("clickThrough", bool(on))

    def set_app(self, key, value):
        """改一项共用设置：交给负责人（只有它写 app.json，写完叫大家重读，自己也在里面）"""
        text = ("true" if value else "false") if isinstance(value, bool) else str(value)
        if self.hub:
            self.hub.request("appSet", None, key, text)
            return
        ok, error = store.set_app(key, text)
        if ok:
            self.hub_app_changed()
        else:
            self.hub_notice(error)

    def save_position(self):
        if not self.desktop_mode:
            self.save_follow_offsets()
            return
        if not self.known_body_margins():
            return
        x0, y0, x1, y1 = self.bounds()
        x, y = _clamp(self.x, x0, x1), _clamp(self.y, y0, y1)
        self.move_to(x, y)
        store.settings["desk"] = {"x": x, "y": y}
        store.save_settings_soon()   # 缩放动画每一帧都会来，停下再写

    def home_off_right(self):
        return HOME_OFF_RIGHT + self.pet_index() * STAGGER_X

    def recenter(self):
        self.stop_motion(False)
        if self.desktop_mode:
            store.settings.pop("desk", None)
            store.save_settings()
            self.place_on_desktop()
        else:
            store.settings.pop(self.follow_key(), None)
            store.save_settings()
            self.load_follow_offsets()
            self.last_claude = None
            self.follow_place()
        if self.user_hidden:
            self.set_user_hidden(False)
        self.set_concealed(False)

    # ================= 能点到的区域 =================
    def zoom(self):
        return max(self.w / self.page_w, 0.01)

    def update_hit_rects(self):
        if not self.ready or self.hit_rects is None or self.dragging or self.pressed:
            return
        key = (id(self.hit_rects), self.w, self.page_w)
        if key == self.applied_hit:
            return
        self.applied_hit = key
        self.apply_input_shape()

    def apply_input_shape(self, force_empty=False):
        if self.window is None:
            return
        rects = []
        if not force_empty and not self.click_through() and self.on_screen() and self.hit_rects:
            z = self.zoom()
            for r in self.hit_rects:
                if isinstance(r, list) and len(r) == 4:
                    try:
                        rects.append((math.floor(r[0] * z), math.floor(r[1] * z), math.ceil(r[2] * z) + 1, math.ceil(r[3] * z) + 1))
                    except (TypeError, ValueError):
                        pass
        xshape.set_input(self.xid(), rects)

    # ================= 鼠标：单击摸头、拖动、右键菜单 =================
    @staticmethod
    def pointer_state():
        """鼠标在屏幕上的位置（X 服务器的屏幕像素，和窗口坐标一致）和左键按着没有：一次问完 X 服务器"""
        p = xwin.pointer()
        if p is not None:
            return p
        c = QCursor.pos()
        return c.x(), c.y(), bool(QGuiApplication.mouseButtons() & Qt.MouseButton.LeftButton)

    @classmethod
    def pointer(cls):
        px, py, _ = cls.pointer_state()
        return px, py

    def on_press(self, button, gx, gy):
        if button == Qt.MouseButton.LeftButton:
            self.stop_motion()
            self.down = (gx, gy)
            self.pressed = True

    def on_motion(self, gx, gy):
        if not self.pressed or self.dragging:
            return
        if abs(gx - self.down[0]) + abs(gy - self.down[1]) <= 4:
            return
        self.begin_drag(*self.down)

    def on_release(self, button, lx, ly):
        if button == Qt.MouseButton.RightButton:
            self.popup_menu()
            return
        if button != Qt.MouseButton.LeftButton:
            return
        was_dragging = self.dragging
        if self.dragging:
            self.end_drag()
        click = self.pressed and not was_dragging
        self.pressed = False
        self.update_hit_rects()
        if click:
            z = self.zoom()
            self.js(f"handleClick('pat', {round(lx / z, 1)}, {round(ly / z, 1)})")

    # ---- 拖动和飞行：网页的帧循环算位置（pet-motion.js），这里只交鼠标轨迹、按回来的位置挪窗口 ----
    def physics_value(self, key):
        r = PHYSICS_RANGES.get(key)
        if not r:   # 只有参数表读不到时
            return 0.0
        v = store.settings.get(key)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
            return _clamp(float(v), r["min"], r["max"])
        return r["default"]

    def physics_enabled(self):
        # 抛掷要的几项不全时（只会是安装不完整）拖动直接跟手、不扔，免得按 0 的重力、力度乱飞
        return store.setting_on("physicsEnabled") and all(k in PHYSICS_RANGES for k in ("throwPower", "gravity", "restitution", "groundFriction"))

    def physics_config(self):
        cfg = {k: self.physics_value(k) for k in ("gravity", "restitution", "groundFriction", "throwPower")}
        cfg.update(ceilingBounce=store.setting_on("ceilingBounce"), petCollision=False)
        return cfg

    def motion_packet(self):
        x0, y0, x1, y1 = self.bounds()
        # follow：范围变了要不要把她一起平移。Claude 窗口里是窗口挪了、她跟着走；桌面上（或 Claude 窗口不在、退回工作区时）
        # 是换了一块显示器，坐标本来就是屏幕绝对像素，平移会让她从屏幕 1 右边拖过去时直接飞到屏幕 2 最右边
        follow = not self.desktop_mode and self.target_rect() is not None
        return {"id": self.motion_id, "physics": self.physics_config(), "enabled": self.physics_enabled(),
                "bounds": {"minX": x0, "minY": y0, "maxX": x1, "maxY": y1}, "follow": follow}

    def begin_drag(self, down_x, down_y):
        self.stop_walk(None)
        self.stop_motion(False)
        if not self.ready:
            return
        self.motion_margins = self.body_margins()
        px, py = self.pointer()
        self.dragging = True
        p = self.motion_packet()
        self.drag_t0 = _ms()
        self.last_held = (px, py, self.drag_t0)
        p.update(x=self.x, y=self.y, downX=down_x, downY=down_y, px=px, py=py, time=0)
        self.last_bounds = store.dumps(p["bounds"])
        self.js(f"setMotionActive(true); petMotion.begin({store.dumps(p)})")
        self.last_ptr = (px, py)
        # 一帧交一次鼠标位置就够了（网页按帧算）：交得更勤只会和画面抢 CPU，虚拟机里尤其明显
        self.drag_timer = GLib.timeout_add(16, self.pump_pointer)

    def pump_pointer(self):
        if not self.dragging:
            self.drag_timer = None
            return False
        # 松开的消息可能丢了（鼠标甩出窗口、窗口在鼠标底下挪动时）：每一帧都直接看左键还按没按着，
        # 不然拖动一直不结束，看着像「断触」（2026-11-17 用户说拖拽不跟手还会断触）。
        # 位置和按键一次问完（原来分开问两次 X 服务器，2026-11-27）
        px, py, held = self.pointer_state()
        if not held:
            self.drag_timer = None   # 返回 False 后 GLib 自己删掉这个计时器；不清空的话 stop_motion 会拿旧编号再删一次
            self.end_drag()
            self.pressed = False
            self.update_hit_rects()
            return False
        now = _ms()
        self.last_held = (px, py, now)
        if (px, py) != self.last_ptr:
            self.last_ptr = (px, py)
            self.js(f"petMotion.pointer({{id:{self.motion_id},px:{px},py:{py},time:{round(now - self.drag_t0, 1)}}})")
        return True

    def end_drag(self):
        """松手：按最后一次看到左键还按着时的位置和时刻收尾（2026-11-27）。原来用「发现松开那一刻」的鼠标位置和时间，
        松手后鼠标往回带的那一小段也被算成松手前的移动，会往反方向飞、或者算出来太慢就停住（Windows 上用户实测出来的，
        见 Pet.Physics.cs / DragHook.cs；这里每 16 毫秒看一次，最多少算松手前 16 毫秒的移动）"""
        if not self.dragging:
            return
        px, py, at = self.last_held
        t = round(at - self.drag_t0, 1)
        self.dragging = False
        self.flying = True
        self.js(f"petMotion.pointer({{id:{self.motion_id},px:{px},py:{py},time:{t}}}); "
                f"petMotion.end({{id:{self.motion_id},x:{self.x},y:{self.y},time:{t}}})")

    def stop_motion(self, save=True):
        moved = self.dragging or self.flying
        self.motion_id += 1
        self.dragging = self.flying = False
        self.last_pos = None
        if self.drag_timer:
            GLib.source_remove(self.drag_timer)
            self.drag_timer = None
        if moved:
            self.js("petMotion.stop(); setMotionActive(false)")
            if save:
                self.save_position()

    def update_motion_geometry(self):
        if not self.dragging and not self.flying:
            return
        if self.concealed or self.session_locked:
            self.stop_motion()
            return
        p = self.motion_packet()
        j = store.dumps(p["bounds"])
        if j == self.last_bounds:
            return
        self.last_bounds = j
        self.js(f"petMotion.update({store.dumps(p)})")

    def accept_motion(self, m):
        try:
            if int(m.get("id", -1)) != self.motion_id or not (self.dragging or self.flying):
                return
            phase = m.get("phase")
            if phase not in ("drag", "flight", "end") or phase == "drag" and not self.dragging \
                    or phase == "flight" and not self.flying or phase == "end" and self.dragging:
                return
            x, y = float(m["x"]), float(m["y"])
        except (TypeError, ValueError, KeyError):
            return
        if not (math.isfinite(x) and math.isfinite(y)):
            return
        self.move_to(x, y)
        if phase == "end":
            self.stop_motion()
            return
        if m.get("shake") is True:
            self.js("shaken()")
        # 落地 Q 弹网页自己压（2026-11-27 起只在落地时、按落下的速度），这里不再转交撞击

    def set_physics(self, key, value):
        if key in ("physicsEnabled", "ceilingBounce"):
            if not isinstance(value, bool):
                return
            store.settings[key] = value
            if key == "physicsEnabled" and not value:
                self.stop_motion()
        else:
            if key not in PHYSICS_RANGES or isinstance(value, bool) or not isinstance(value, (int, float)):
                return
            r = PHYSICS_RANGES[key]
            if not math.isfinite(value) or not r["min"] <= value <= r["max"]:
                return
            store.settings[key] = float(value)
        store.save_settings()
        if self.dragging or self.flying:
            self.js(f"petMotion.update({store.dumps(self.motion_packet())})")
        if key == "elasticity":   # Q 弹幅度点击也要用
            self.js(f"setBehavior({store.dumps(self.behavior_state())})")

    # ================= 自己走路 =================
    # 网页定方向、速度（像素 / 秒）、走多久，发来 {walk: {dir, speed, ms}}；这里逐帧平移窗口，只走水平方向
    def handle_walk(self, w):
        if w is None:
            self.stop_walk(None)
            return
        try:
            d, speed, ms = float(w["dir"]), float(w["speed"]), float(w["ms"])
        except (KeyError, TypeError, ValueError):
            return
        if not (0 < speed <= 2000 and 0 < ms <= 60000 and d in (1, -1)):
            return
        self.stop_walk(None)
        if self.dragging or self.flying or self.concealed or self.session_locked:
            self.js("walkEnded('blocked')")
            return
        x0, _y0, x1, _y1 = self.bounds()
        room = self.x - x0 if d < 0 else x1 - self.x
        if room < WALK_MIN_ROOM:
            self.js("walkEnded('blocked')")
            return
        now = _ms()
        self.walking = True
        self.walk = {"dir": int(d), "speed": speed, "x": float(self.x), "last": now, "until": now + ms}
        self.walk_timer = GLib.timeout_add(16, self.walk_frame)

    def walk_frame(self):
        if not self.walking:
            self.walk_timer = None
            return False
        if self.dragging or self.flying:
            self.stop_walk(None)
            return False
        if self.concealed or self.session_locked:
            self.stop_walk("done")
            return False
        w = self.walk
        now = _ms()
        dt = min(0.1, (now - w["last"]) / 1000)
        w["last"] = now
        x0, _y0, x1, _y1 = self.bounds()
        w["x"] += w["dir"] * w["speed"] * dt
        edge = False
        if w["x"] <= x0:
            w["x"], edge = x0, True
        if w["x"] >= x1:
            w["x"], edge = x1, True
        self.move_to(w["x"], self.y)
        c = None if self.desktop_mode else self.target_rect()
        if c is not None:
            self.off_right, self.off_bottom = c[2] - (self.x + self.w), c[3] - (self.y + self.h)
        if edge:
            self.stop_walk("edge")
            return False
        if now >= w["until"]:
            self.stop_walk("done")
            return False
        return True

    def stop_walk(self, reason):
        if not self.walking:
            return
        self.walking = False
        if self.walk_timer:
            GLib.source_remove(self.walk_timer)
            self.walk_timer = None
        self.save_position()
        if reason:
            self.js(f"walkEnded('{reason}')")

    # ================= 大小 =================
    def scale(self):
        v = store.settings.get("size")
        return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and 0.6 <= v <= 1.6 else 1.0

    def text_scale(self):
        return _shown_text_scale(store.settings)

    def text_linked(self):
        return store.settings.get("textLinked") is not False

    def apply_sizes(self, target=None, anchor="feet"):
        """人物 / 文字大小变了：交给网页算画布（规则在 web/text-size.js），按回来的尺寸设窗口"""
        self.stop_motion()
        self.size_request = request = getattr(self, "size_request", 0) + 1   # 拖滑块时好几次在路上：只按最后一次的结果设窗口
        # 被后来的请求作废时，它要去的人物大小不能跟着丢：「还原」先发大小 100%、紧接着发锁上文字，
        # 后一条作废前一条，原来就停在旧大小上（2026-11-27 Codex 复审）。目标留到真正设窗口的那一次
        if target is not None:
            self.pending_target = target
        pending = getattr(self, "pending_target", None)

        def got(o):
            if request != self.size_request:
                return
            if isinstance(o, dict):
                try:
                    self.page_w, self.page_h, self.page_foot = float(o["w"]), float(o["h"]), float(o["foot"])
                except (KeyError, TypeError, ValueError):
                    pass
            goal, self.pending_target = getattr(self, "pending_target", None), None
            if goal is not None:
                self.animate_scale(goal)
            else:
                self.apply_scale(self.shown_scale or self.scale(), anchor)

        if self.ready:
            web.eval_js(self.view, f"setSizes({num(float(pending if pending is not None else self.scale()))}, "
                                   f"{num(self.text_scale())}, {'true' if self.text_linked() else 'false'})", got)
        else:
            got(None)

    def apply_scale(self, scale, anchor="bottom"):
        old = (self.x, self.y, self.x + self.w, self.y + self.h)
        w, h = max(1, round(self.page_w * scale)), max(1, round(self.page_h * scale))
        self.w, self.h = w, h
        self.window.setFixedSize(w, h)
        self.layout_children()
        self.view.set_zoom_level(scale)
        self.shown_scale = scale
        foot = self.page_foot * w / self.page_w
        if anchor == "corner":
            x, y = old[0], old[1]
        else:
            x = (old[0] + old[2]) // 2 - w // 2
            y = old[3] + round(foot - (self.shown_foot or foot)) - h if anchor == "feet" else old[3] - h
        self.shown_foot = foot
        self.applied_hit = None
        self.update_hit_rects()
        self.move_to(x, y)
        self.save_position()

    def animate_scale(self, target):
        if self.scale_timer:
            GLib.source_remove(self.scale_timer)
            self.scale_timer = None
        start_scale = self.shown_scale or self.scale()
        if abs(target - start_scale) <= 0.06:
            self.apply_scale(target)
            return
        t0 = _ms()

        def step():
            k = min(1.0, (_ms() - t0) / 200)
            self.apply_scale(start_scale + (target - start_scale) * (1 - (1 - k) ** 3))
            if k >= 1:
                self.scale_timer = None
                return False
            return True

        self.scale_timer = GLib.timeout_add(16, step)

    # ================= 藏起来 / 露出来 =================
    def set_concealed(self, c):
        if self.window is None or self.concealed == c:
            return
        self.concealed = c
        if c:
            self.stop_motion()
        self.apply_visibility()

    def update_page_hidden(self):
        hidden = self.concealed or self.session_locked or not self.shown
        self.js(f"setPageHidden({'true' if hidden else 'false'})")

    def on_lock(self, locked):
        self.session_locked = locked
        if locked:
            self.stop_motion()
            self.stop_walk(None)
        self.update_page_hidden()

    def set_user_hidden(self, hidden):
        """藏起来 / 叫出来是大家一起的：请负责人发给每一只（负责人自己也收到）"""
        if self.hub:
            self.hub.request("hide" if hidden else "show")
        else:
            self.apply_hidden(hidden)

    def apply_hidden(self, hidden):
        self.user_hidden = hidden
        self.set_concealed(hidden)
        if not hidden:
            self.set_concealed(False)

    def show_again(self):
        self.set_user_hidden(False)

    def on_command(self, cmd):
        """控制 socket 收到的话（claudia-pet --toggle / --show / 再次打开）"""
        if cmd.startswith("eval ") and os.environ.get("CLAUDIA_DEBUG"):   # 调试用：在网页里求值，结果写进日志
            web.eval_js(self.view, cmd[5:], lambda v: store.log("eval = " + store.dumps(v)))
            return
        if cmd.startswith("py ") and os.environ.get("CLAUDIA_DEBUG"):     # 调试用：看外壳的状态
            try:
                ns = {"pet": self, "store": store, "GLib": GLib}
                exec(cmd[3:], ns)
                store.log("py = " + repr(ns.get("_")))
            except Exception as e:
                store.log("py 出错 " + repr(e))
            return
        cmd = cmd.split()[0] if cmd.split() else ""
        store.log("收到指令：" + cmd)
        if cmd == "toggle":
            self.set_user_hidden(not self.user_hidden)
        elif cmd == "show":
            self.recenter()
        elif cmd == "quit":
            self.quit_self()

    # ================= 快捷键 =================
    def hide_hotkey(self):
        v = store.app.get("hideHotkey")
        return v if v in ("p", "h", "off") else "off"   # Linux 上默认不加：要往 GNOME 设置里写一条自定义快捷键，由你自己选

    def hotkey_label(self):
        return next((label for i, label, _ in system.CHOICES if i == self.hide_hotkey()), None)

    def hide_label(self):
        label = self.hotkey_label()
        return i18n.t("menu.hideWithKey", key=label) if label else i18n.t("menu.hide")

    def register_hotkey(self, startup=False):
        if not self.is_leader:
            return
        choice = self.hide_hotkey()
        if startup and choice == "off":
            return
        self.hotkey_failed = system.hotkey_taken(choice) or not system.set_hotkey(choice)

    # ================= 菜单 =================
    def close_menu(self):
        if self.menu is not None:
            self.menu.close()

    def build_menu(self, menu=None):
        """右键菜单；托盘那份传进自己的 menu（托盘的菜单对象一直是同一个，打开前清空重填）"""
        menu = menu or QMenu()

        def item(text, fn, parent=menu):
            a = QAction(text, parent)
            a.triggered.connect(lambda *_: self._safe(fn))
            parent.addAction(a)
            return a

        item(i18n.t("menu.pat"), lambda: self.js("handleClick('pat')"))
        item(i18n.t("menu.poke"), lambda: self.js("handleClick('poke')"))
        sub = self.build_action_menu()
        if sub is not None:
            sub.setTitle(i18n.t("menu.actions"))
            menu.addMenu(sub)
        menu.addSeparator()
        item(i18n.t("menu.petsAndPosition"), lambda: self.open_settings("pets"))
        item(i18n.t("menu.settings"), lambda: self.open_settings())
        item(i18n.t("menu.recenter"), self.recenter)
        item(self.hide_label(), lambda: self.set_user_hidden(True))
        if True:   # 鼠标穿透：所有桌宠一起开关；开了以后点不到她们，要从托盘关
            ct = QAction(i18n.t("menu.clickThrough"), menu)
            ct.setCheckable(True)
            ct.setChecked(self.click_through())
            ct.toggled.connect(lambda on: self._safe(lambda: self.set_click_through(on)))
            menu.addAction(ct)
        menu.addSeparator()
        item(i18n.t("menu.quit"), self.quit_self)   # 只走这一只（2026-11-27 用户定：每只平级，菜单一样）
        return menu

    def build_tray_menu(self, menu):
        """托盘（负责人才有）是整个程序的入口：管的是所有桌宠"""
        def item(text, fn):
            a = QAction(text, menu)
            a.triggered.connect(lambda *_: self._safe(fn))
            menu.addAction(a)
        item(self.hide_label(), lambda: self.set_user_hidden(True))
        ct = QAction(i18n.t("menu.clickThrough"), menu)
        ct.setCheckable(True)
        ct.setChecked(self.click_through())
        ct.toggled.connect(lambda on: self._safe(lambda: self.set_click_through(on)))
        menu.addAction(ct)
        item(i18n.t("menu.settings"), lambda: self.open_settings())
        menu.addSeparator()
        item(i18n.t("tray.quitAll"), lambda: self.hub.request("quitAll"))

    @staticmethod
    def _safe(fn):
        try:
            fn()
        except Exception as e:
            store.log("菜单出错: " + repr(e))

    def build_action_menu(self):
        d = store.character_dir(self.current)
        if not d.is_dir():
            return None
        have = set()
        for f in d.iterdir():
            if f.is_file() and f.suffix.lower() in (".webp", ".png") and store.is_sprite(f.stem) and f.stem != "idle-blink":
                have.add(f.stem.split("-")[0])
        info = store.read_json(d / "character.json") or {}
        anims = info.get("animations")
        if isinstance(anims, dict):
            for k, cfg in anims.items():
                if not isinstance(cfg, dict) or cfg.get("hidden") is True:
                    continue
                sheets = cfg.get("sheets")
                if isinstance(sheets, list) and any(isinstance(n, str) and any((d / store.ANIM_DIR / (n + ext)).exists() for ext in (".webm", ".webp")) for n in sheets):
                    have.add(k)
        if not have:
            return None
        root = QMenu()

        def add(parent, pose, label):
            a = QAction(label, parent)
            a.triggered.connect(lambda *_, p=pose: self.play_action(p))
            parent.addAction(a)

        for title, items in actions.menu_data(have):
            sub = QMenu(title, root)
            for pose, label in items:
                add(sub, pose, label)
            root.addMenu(sub)
        return root

    def play_action(self, pose):
        if any(c in pose for c in "'\"\\\n\r"):
            return
        self.js("(function(p){ if (typeof show !== 'function') return; if (typeof showNow === 'function') showNow(p); else show(p, true);"
                " clearTimeout(window.__claudiaMenuTimer);"
                " if (typeof anim === 'function' && anim(p) && anim(p).walk && typeof startWalk === 'function' && startWalk(p)) return;"
                " if (typeof anim === 'function' && anim(p) && transientMs(p)) return;"
                " window.__claudiaMenuTimer = setTimeout(function(){ if (pose === p) show('idle', true); }, 6000); })('" + pose + "')")

    def popup_menu(self):
        self.close_menu()
        self.menu = self.build_menu()
        self.menu.popup(QCursor.pos())
        self.menu.raise_()   # 桌宠自己是置顶的 override-redirect 窗口：菜单要压在她上面，不然顶上几项被她挡住

    # ================= 退出 =================
    def quit_self(self):
        """菜单里的「退出」：只走这一只（请负责人把我从名单去掉，它再叫我挥手走）"""
        if self.hub:
            self.hub.request("leave")
        else:
            self.leave()

    def quit(self):
        if getattr(self, "_quit_done", False):
            return
        self._quit_done = True
        self.leaving = True
        self.stop_motion()
        self.give_up_leading()
        if self.hub:
            self.hub.close()
        QApplication.quit()

    # ================= 设置 =================
    def show_name(self):
        return store.settings.get("showName") is not False

    def aura_mode(self):
        v = store.settings.get("auraMode")
        return v if v in ("on", "off") else "auto"

    def quota_style(self):
        v = store.settings.get("quotaStyle")
        return v if v in ("bars", "off") else "text"

    def appearance_values(self):
        """settings.json 里存着的外观项（只留键对、类型对的）"""
        return {k: store.settings[k] for k in APPEARANCE_KEYS if _appearance_accepts(k, store.settings.get(k))}

    def idle_frequency(self):
        v = store.settings.get("idleFrequency")
        return v if v in ("quiet", "normal", "lively") else "normal"

    def behavior_state(self):
        return {"idleEnabled": store.setting_on("idleEnabled"), "idleFrequency": self.idle_frequency(),
                "clickBounce": store.setting_on("clickBounce"), "tumbleActions": store.setting_on("tumbleActions"),
                "squashAmount": self.physics_value("elasticity"),   # Q 弹幅度：点击和落地共用（2026-11-27），网页自己压
                # 幅度的参考值（默认值 = dsh-pet 的深度）和上限也从 web/physics.json 来：只改表，滑块和实际效果一起变；表读不到时 0 = 不压
                "squashBase": PHYSICS_RANGES.get("elasticity", {}).get("default", 0),
                "squashMax": PHYSICS_RANGES.get("elasticity", {}).get("max", 0)}

    def set_behavior(self, key, value):
        if key in ("idleEnabled", "clickBounce", "tumbleActions"):
            if not isinstance(value, bool):
                return
            store.settings[key] = value
        elif key == "idleFrequency":
            if value not in ("quiet", "normal", "lively"):
                return
            store.settings[key] = value
        else:
            return
        store.save_settings()
        self.js(f"setBehavior({store.dumps(self.behavior_state())})")

    def settings_state(self):
        chars = []
        known = (getattr(self, "manifest", None) or {}).get("characters", {})
        for cid, name in self.characters:   # 默认名、配色用内存里的角色清单（load_characters 扫过一遍了），不再每次读 character.json
            info = known.get(cid) if isinstance(known.get(cid), dict) else {}
            chars.append({"id": cid, "name": name, "defaultName": info.get("defaultName") or cid, "accent": info.get("accent"),
                          "custom": store.names().get(cid) or ""})
        hotkeys = [{"id": "off", "label": i18n.t("hotkey.off")}] + [{"id": i, "label": label} for i, label, _ in system.CHOICES]
        return {
            "version": store.version() + " Linux", "platform": "linux", "appVersion": store.version(),
            "claudeWindow": bool(self.claude_watch and self.claude_watch.available),
            "size": self.scale(), "textSize": self.text_scale(), "textLinked": self.text_linked(), "showName": self.show_name(),
            "aura": self.aura_mode(), "quotaStyle": self.quota_style(), "appearance": self.appearance_values(),
            "clickBounce": store.setting_on("clickBounce"), "tumbleActions": store.setting_on("tumbleActions"),
            "idleEnabled": store.setting_on("idleEnabled"), "idleFrequency": self.idle_frequency(),
            "notifyResults": store.app_on("notifyResults"), "notifyWaiting": store.app_on("notifyWaiting"),
            "notifyBackgroundOnly": store.app_on("notifyBackgroundOnly"),
            "physicsEnabled": self.physics_enabled(), "ceilingBounce": store.setting_on("ceilingBounce"),
            "physics": {k: self.physics_value(k) for k in PHYSICS_RANGES}, "physicsRanges": PHYSICS_RANGES,
            "hideHotkey": self.hide_hotkey(), "hotkeyFailed": self.hotkey_failed and self.is_leader, "hotkeys": hotkeys,
            "hotkeyHint": i18n.t("linux.hotkeyHint"),
            "character": self.current, "characters": chars,
            "integrations": claude.integrations(bool(self.claude_watch and self.claude_watch.available)),
            "runMode": "standalone" if store.standalone() else "claude",
            "language": store.app.get("language") if store.app.get("language") in i18n.LOCALES else "auto", "locale": i18n.current(),
            "pets": self.pet_list(), "maxPets": store.MAX_PETS,
            "deskLayer": self.desk_layer(), "deskLayers": list(self.DESK_LAYERS), "vscodeFollow": self.vscode_follow(),
            "clickThrough": self.click_through(),   # 所有桌宠共用
            "checkUpdates": store.app_on("checkUpdates"),   # 检查更新（update.py）
            "update": update.for_page(self.is_leader and self.update_checking),
        }

    def handle_settings(self, msg):
        cmd = msg.get("cmd")
        if cmd == "set":
            key, value = msg.get("key"), msg.get("value")
            on = value is True
            if key in ("clickBounce", "tumbleActions", "idleEnabled", "idleFrequency"):
                self.set_behavior(key, value)
            elif key in ("notifyResults", "notifyWaiting", "notifyBackgroundOnly", "checkUpdates"):   # 共用设置
                if isinstance(value, bool):
                    self.set_app(key, value)
            elif key in ("physicsEnabled", "ceilingBounce") or key in PHYSICS_RANGES:
                self.set_physics(key, value)
            elif key == "size":
                # 拖滑块时每一下都会来：只改内存、跟着缩放，文件停下来再写；这一页自己已经显示了新值，不用整页重推
                v = _clamp(round(float(value) * 100) / 100, 0.6, 1.6)
                store.settings["size"] = v
                store.save_settings_soon()
                self.apply_sizes(v)
                return
            elif key == "textSize":
                store.settings["textSize"] = _clamp(round(float(value) * 100) / 100, 0.6, 1.6)
                store.settings["textScaleV"] = 2
                store.settings["textLinked"] = False
                store.save_settings_soon()
                self.apply_sizes()
                return   # 同上；解锁状态这一页自己已经改了
            elif key == "textLinked":
                store.settings["textLinked"] = value is not False
                store.save_settings()
                self.apply_sizes()
            elif key == "showName":
                store.settings["showName"] = on
                store.save_settings()
                self.js(f"setShowName({'true' if on else 'false'})")
            elif key == "hideHotkey":
                if value in ("p", "h", "off"):   # 共用设置：负责人重新注册
                    self.set_app("hideHotkey", value)
            elif key == "quotaStyle":
                if value in ("text", "bars", "off"):
                    store.settings["quotaStyle"] = value
                    store.save_settings()
                    self.js(f"setQuotaStyle({store.dumps(value)})")
            elif key == "deskLayer":
                self.set_desk_layer(value)
            elif key == "vscodeFollow":
                if value in store.VSCODE_FOLLOWS:   # 共用设置：大家一起换
                    self.set_app("vscodeFollow", value)
            elif key == "language":
                if value in i18n.SETTINGS:   # 共用设置：大家一起换
                    self.set_app("language", value)
            elif key == "clickThrough":
                if isinstance(value, bool):
                    self.set_click_through(value)
            elif key == "runMode":
                if value in ("claude", "standalone"):
                    store.set_standalone(value == "standalone")
                    self.check_run_mode()
            elif key == "aura":
                if value in ("auto", "on", "off"):
                    store.settings["auraMode"] = value
                    store.save_settings()
                    self.js(f"setAuraMode({store.dumps(value)})")
            elif key in APPEARANCE_KEYS:   # 外观：颜色、透明度、白边。同滑块：只改内存、文件停下再写，这一页自己已经显示了新值
                if _appearance_accepts(key, value):
                    store.settings[key] = value
                    store.save_settings_soon()
                    self.js(f"setAppearance({store.dumps(self.appearance_values())})")
                return
        elif cmd == "resetPhysics":
            self.stop_motion()
            # Q 弹幅度（elasticity）2026-11-27 挪到「Q 弹」那组，不归「恢复默认手感」管
            for k in [k for k in PHYSICS_RANGES if k != "elasticity"] + ["physicsEnabled", "ceilingBounce"]:
                store.settings.pop(k, None)
            store.save_settings()
        elif cmd == "rename":
            cid = msg.get("id")
            if any(c[0] == cid for c in self.characters):
                name = str(msg.get("name") or "").strip()
                if name:
                    store.names()[cid] = name
                else:
                    store.names().pop(cid, None)
                store.save_settings()
                self.refresh_character_name(cid)
                self.js(f"setName({store.dumps(cid)}, {store.dumps(dict(self.characters)[cid])})")
                if self.hub:
                    self.hub.report()   # 这个名字也是「位置与多开」里这一只的名字
        elif cmd == "pet":
            self.handle_pet_command(msg)
        elif cmd == "integrate":
            target, action = msg.get("target"), msg.get("action")
            if target in ("plugin", "mcp", "gnome") and action in ("install", "uninstall"):
                self.integrate(target, action == "install")
        elif cmd == "action":
            name = msg.get("name")
            target = {"openCharacters": str(store.CHARACTERS), "openData": str(store.DATA),
                      "openUpstream": "https://github.com/lokicorvus/crosspet",
                      "openDshPet": "https://github.com/PC2005-cloud/dsh-pet",
                      "openAboutmePets": "https://github.com/hunmer/aboutme-pets"}.get(name)
            if name == "checkUpdate":   # 现在检查：负责人去问
                if self.is_leader:
                    self.check_update_now()
                elif self.hub:
                    self.hub.request("checkUpdate")
            elif name == "openRelease":   # 下载页：只开 GitHub 上的地址
                page = update.load().get("url")
                target = page if isinstance(page, str) and page.startswith("https://github.com/") else update.RELEASES_PAGE
            if target:
                self.open(target)
        self.push_settings()

    @staticmethod
    def open(target):
        try:
            from gi.repository import Gio
            uri = target if "://" in target else Path(target).as_uri()
            Gio.AppInfo.launch_default_for_uri(uri, None)
        except Exception as e:
            store.log("打开失败: " + str(e))

    def integrate(self, target, install):
        try:
            message = {"plugin": claude.set_plugin, "mcp": claude.set_mcp, "gnome": claude.set_gnome_extension}[target](install)
        except Exception as e:
            message = i18n.t("integration.failed", error=e)
            store.log(f"接入 {target} 失败: {e!r}")
        store.log(f"接入 {target} {'install' if install else 'uninstall'}：{message}".replace("\n", " "))
        parent = self.settings_window.window if self.settings_window else None
        QMessageBox.information(parent, i18n.t("title.integration", app=store.APP_NAME), message)

    def open_settings(self, tab=None):
        from .settings_window import SettingsWindow
        if self.settings_window is None:
            self.settings_window = SettingsWindow(self)
        self.settings_window.show()
        if tab:
            self.settings_window.show_tab(tab)

    def push_settings(self):
        if self.settings_window:
            self.settings_window.push()

    # ================= 多开 =================
    def on_desktop(self):
        return store.normalize_mode(store.settings.get("mode")) == "desktop"

    def on_terminal(self):
        return store.normalize_mode(store.settings.get("mode")) == "terminal"

    @staticmethod
    def pet_index():
        if store.is_main():
            return 0
        try:
            return max(1, int(store.pet_id) - 1)
        except ValueError:
            return 1

    @staticmethod
    def launch_pet(pid, mode=None, join=None):
        store.log(f"叫出 {pid} 号")
        ok, detail = claude.launch(["--pet", pid] + (["--mode", mode] if mode else []) + (["--join", join] if join else []))
        claude.log_launch(f"--pet {pid}", ok, detail)
        return ok

    # ---- 多开：每只平级，都经过 pethub（谁是负责人、怎么交接见 pethub.py 开头）----
    def leave(self):
        """挥手再走（退出、被送走、大家一起走）"""
        if self.leaving:
            return
        self.leaving = True
        self.js("farewell(null, 2000)")
        GLib.timeout_add(2000, lambda: (self.quit(), False)[1])

    def pet_list(self):
        return self.hub.roster() if self.hub else []

    def rename_self(self, name):
        name = (name or "").strip()[:20]
        if name:
            store.names()["claude"] = name
        else:
            store.names().pop("claude", None)
        store.save_settings()
        self.refresh_character_name("claude")
        shown = dict(self.characters).get("claude")
        if shown:
            self.js(f"setName('claude', {store.dumps(shown)})")
        if self.hub:
            self.hub.report()

    def set_mode(self, mode):
        if store.normalize_mode(store.settings.get("mode")) == mode:
            return
        store.settings["mode"] = mode
        store.save_settings()
        store.log({"desktop": "改成待在桌面上", "terminal": "改成待在终端机窗口里"}.get(mode, "改成待在 Claude 窗口里"))
        self.check_area()
        if self.hub:
            self.hub.report()

    def handle_pet_command(self, msg):
        """设置页「位置与多开」发来的 {cmd: pet, id, action, value}：改自己的名字 / 待在哪直接改，别的都交给负责人"""
        action, value, pid = msg.get("action"), msg.get("value"), msg.get("id")
        if action == "add":
            self.hub.request("add", value=store.normalize_mode(value))
        elif action in ("mode", "rename") and pid == store.pet_id:
            self.hub_apply(action, value)
        elif action in ("mode", "rename", "dismiss"):
            self.hub.request("pet", pid, action, value)

    # pethub 回调
    def hub_info(self):
        n = store.names().get("claude")
        return {"name": n if isinstance(n, str) else "", "mode": store.normalize_mode(store.settings.get("mode"))}

    def hub_apply(self, action, value):
        if action == "mode":
            self.set_mode(store.normalize_mode(value))
        elif action == "rename":
            self.rename_self(value if isinstance(value, str) else "")
        elif action == "dismiss":
            self.leave()

    def hub_roster_changed(self):
        self.push_settings()

    def hub_notice(self, text):
        """请求没成：设置页底部说一声，再整页刷新一次（「再来一只」之类按了以后变灰的按钮恢复可点）"""
        if self.settings_window:
            web.run_js(self.settings_window.view, f"notice({store.dumps(text)})")
        self.push_settings()

    def hub_launch(self, pid, mode, join=None):
        return self.launch_pet(pid, mode, join)

    def hub_signal(self, what):
        if what == "hide":
            self.apply_hidden(True)
        elif what == "show":
            self.apply_hidden(False)
        elif what == "quit":
            self.leave()

    def hub_sessions(self, states):
        """负责人发来的会话状态（变化，或者刚连上时的完整一份）"""
        self.receive_sessions(states)

    def hub_toggle(self):
        self.set_user_hidden(not self.user_hidden)

    def hub_app_changed(self):
        """共用设置（快捷键、通知、鼠标穿透、界面语言）重读一遍、照着来"""
        before = i18n.current()
        store.load_app()
        if i18n.current() != before:
            self.language_changed()
        self.applied_hit = None
        self.apply_input_shape(force_empty=not self.on_screen())
        self.update_yield()   # 待在桌面上时的层级
        if self.terminal_mode and not self.desktop_mode:
            self.follow_place()   # 「VS Code」换了算法：马上照新的跟
        if self.is_leader:
            self.register_hotkey()
            if self.tray:   # 托盘菜单是事先做好的：勾选状态跟着变
                GLib.idle_add(lambda: (self.tray.refresh(), False)[1] if self.tray else False)
        self.push_settings()

    def language_changed(self):
        """界面语言换了：网页、设置窗口标题换语言；右键菜单每次弹出时现建，托盘菜单在 hub_app_changed 里重填"""
        if self.ready:
            self.js(f"setLanguage({store.dumps(i18n.current())})")
        if self.settings_window:
            self.settings_window.retitle()

    def hub_user_quit(self):
        """从菜单退出过（最后一只也走了、全部退出）：之后 Claude 先不把她叫出来，见 claude.ensure"""
        try:
            claude.USER_QUIT_FLAG.write_text("")
        except OSError:
            pass

    def hub_leave_self(self):
        """负责人自己要走：先交出去，再挥手"""
        self.give_up_leading()
        self.leave()

    def hub_running(self, pid):
        return claude.pet_running(pid)

    def hub_leaving(self):
        return self.leaving

    def hub_main_lost(self):
        self.leaving = True
        self.quit()
