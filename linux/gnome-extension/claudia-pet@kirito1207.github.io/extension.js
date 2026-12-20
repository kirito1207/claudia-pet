// claudia-pet 的 GNOME Shell 扩展：只负责「看」Claude 桌面端的窗口，把看到的告诉桌宠。
//
// Wayland 下普通程序读不到别的窗口的位置，桌宠（XWayland 里的一个窗口）自己找不到 Claude；GNOME Shell 是窗口管理器，看得到。
// 这里盯着 Claude 的主窗口：位置、大小、最小化、在不在当前工作区，以及叠在它上面的那些窗口的范围，
// 一有变化就在会话总线上广播 io.github.kirito1207.ClaudiaPet.StateChanged(JSON)。桌宠收到后自己挪、自己藏。
// 「待在终端机窗口里」的桌宠跟的是最后点过（获得焦点）的终端机窗口：同样的字段放在状态的 terminal 里，没点过 / 关了就是 {found: false}。
// 点过的终端机按「最近点过」排成一队，状态的 terminals 按这个顺序报每个窗口（字段同 terminal，再加 id）：桌宠跟的那个看不见了（关了、最小化、在别的工作区）就由桌宠退到队里下一个。
// 扩展启用时队是空的，就按此刻开着的终端机的层叠顺序排进去（_seedTerminals），之后只按前台排。
// 不改 Claude、不动任何窗口、不拦输入。
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const BUS_NAME = 'io.github.kirito1207.ClaudiaPet';
const OBJECT_PATH = '/io/github/kirito1207/ClaudiaPet';
const PROTOCOL = 1;
const IFACE_XML = `<node>
  <interface name="io.github.kirito1207.ClaudiaPet">
    <method name="GetState"><arg type="s" direction="out" name="state"/></method>
    <signal name="StateChanged"><arg type="s" name="state"/></signal>
    <property name="Protocol" type="u" access="read"/>
  </interface>
</node>`;

// Claude 桌面端：.desktop 叫 com.anthropic.Claude.desktop，窗口类名 com.anthropic.Claude
const CLAUDE_APP_IDS = ['com.anthropic.Claude.desktop', 'claude-desktop.desktop'];
const CLAUDE_CLASSES = ['com.anthropic.Claude', 'claude-desktop', 'Claude'];
const CLAUDE_EXES = ['claude-desktop'];   // 进程的可执行文件名：类名对不上时的兜底
const PET_CLASS = 'claudia-pet';
// 终端机（和 Windows 版 Pet.Follow.cs 的 TerminalExes 对应：常见终端机加 VS Code）：.desktop 的编号、窗口类名、可执行文件名，各自去掉大小写和 .desktop 再比
const TERMINAL_IDS = [
    'org.gnome.terminal', 'org.gnome.console', 'org.gnome.ptyxis', 'org.kde.konsole', 'xterm', 'uxterm', 'com.gexperts.tilix',
    'kitty', 'alacritty', 'org.alacritty.alacritty', 'org.wezfurlong.wezterm', 'foot', 'org.codeberg.dnkl.foot', 'terminator',
    'xfce4-terminal', 'code', 'com.visualstudio.code', 'code-oss', 'codium', 'com.vscodium.codium',
];
const TERMINAL_CLASSES = [
    'gnome-terminal-server', 'gnome-terminal', 'org.gnome.terminal', 'kgx', 'org.gnome.console', 'org.gnome.ptyxis', 'ptyxis', 'konsole',
    'xterm', 'uxterm', 'tilix', 'com.gexperts.tilix', 'kitty', 'alacritty', 'org.wezfurlong.wezterm', 'wezterm-gui', 'foot', 'terminator',
    'xfce4-terminal', 'code', 'code-oss', 'vscodium', 'codium',
];
const TERMINAL_EXES = [
    'gnome-terminal-server', 'kgx', 'ptyxis', 'konsole', 'xterm', 'uxterm', 'tilix', 'kitty', 'alacritty', 'wezterm-gui', 'foot', 'terminator',
    'xfce4-terminal', 'code', 'code-oss', 'codium',
];
// 终端机里的 VS Code（上面三张表里那几项）：桌宠按设置里的「VS Code」决定算不算终端机，状态里的 terminal 带 isCode，另外报一份不含 VS Code 的 terminalNoCode
const CODE_IDS = ['code', 'com.visualstudio.code', 'code-oss', 'codium', 'com.vscodium.codium'];
const CODE_CLASSES = ['code', 'code-oss', 'vscodium', 'codium'];
const CODE_EXES = ['code', 'code-oss', 'codium'];
// 会把 Claude 盖住的窗口类型（菜单、提示、通知这些一闪而过的不算）
const COVER_TYPES = new Set([
    Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY, Meta.WindowType.TOOLBAR, Meta.WindowType.SPLASHSCREEN,
]);

function rectOf(r) {
    return [r.x, r.y, r.width, r.height];
}

export default class ClaudiaPetExtension extends Extension {
    enable() {
        this._handlers = [];           // [对象, 信号 id]：关掉扩展时一个个断开
        this._windowHandlers = new Map();   // MetaWindow → [信号 id]
        this._last = '';
        this._pending = 0;
        this._terminals = [];          // 点过的终端机窗口（MetaWindow），最近点过的在前；窗口关了就去掉

        this._tracker = Shell.WindowTracker.get_default();
        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE_XML, this);
        this._dbus.export(Gio.DBus.session, OBJECT_PATH);
        this._nameId = Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME, Gio.BusNameOwnerFlags.NONE, null, null, null);

        const display = global.display;
        this._connect(display, 'window-created', (_d, w) => { this._watchWindow(w); this._queue(); });
        this._connect(display, 'restacked', () => this._queue());
        this._connect(display, 'notify::focus-window', () => this._queue());
        this._connect(display, 'in-fullscreen-changed', () => this._queue());
        this._connect(global.workspace_manager, 'active-workspace-changed', () => this._queue());
        for (const actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);
        this._seedTerminals();
        this._emit();
    }

    disable() {
        if (this._pending) {
            GLib.source_remove(this._pending);
            this._pending = 0;
        }
        for (const [w, ids] of this._windowHandlers)
            for (const id of ids) w.disconnect(id);
        this._windowHandlers.clear();
        for (const [obj, id] of this._handlers) obj.disconnect(id);
        this._handlers = [];
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }
        this._dbus?.unexport();
        this._dbus = null;
        this._exeCache = null;
        this._terminals = [];
        this._tracker = null;
    }

    // ---- D-Bus ----
    GetState() {
        return this._state();
    }

    get Protocol() {
        return PROTOCOL;
    }

    // ---- 盯窗口 ----
    _connect(obj, signal, fn) {
        this._handlers.push([obj, obj.connect(signal, fn)]);
    }

    _watchWindow(w) {
        if (!w || this._windowHandlers.has(w))
            return;
        // Claude（和点过的终端机）的位置在拖动时每一帧都在变：马上报，不等空闲（桌宠跟得越紧越好）。别的窗口攒一下再报
        const now = () => (this._isClaude(w) || this._terminals.includes(w) ? this._emit() : this._queue());
        const ids = [
            w.connect('position-changed', now),
            w.connect('size-changed', now),
            w.connect('notify::minimized', () => this._queue()),
            w.connect('workspace-changed', () => this._queue()),
            w.connect('notify::fullscreen', () => this._queue()),
            w.connect('unmanaged', () => {
                this._terminals = this._terminals.filter(t => t !== w);
                const list = this._windowHandlers.get(w);
                if (list) for (const id of list) w.disconnect(id);
                this._windowHandlers.delete(w);
                this._queue();
            }),
        ];
        this._windowHandlers.set(w, ids);
    }

    _isClaude(w) {
        if (!w || w.is_override_redirect() || w.get_window_type() !== Meta.WindowType.NORMAL)
            return false;
        const app = this._tracker?.get_window_app(w);
        if (app && CLAUDE_APP_IDS.includes(app.get_id()))
            return true;
        if (CLAUDE_CLASSES.includes(w.get_wm_class()) || CLAUDE_CLASSES.includes(w.get_gtk_application_id()))
            return true;
        return this._claudeExe(w.get_pid());
    }

    _claudeExe(pid) {
        return this._exeIn(pid, CLAUDE_EXES);
    }

    // 进程的可执行文件名在不在 names 里（按 pid 缓存可执行文件名）
    _exeIn(pid, names) {
        if (!(pid > 0))
            return false;
        this._exeCache ??= new Map();
        if (!this._exeCache.has(pid)) {
            let exe = '';
            try {
                exe = GLib.file_read_link(`/proc/${pid}/exe`);
            } catch (_e) {}
            this._exeCache.set(pid, GLib.path_get_basename(exe));
        }
        return names.includes(this._exeCache.get(pid));
    }

    _isTerminal(w) {
        if (!w || w.is_override_redirect() || w.get_window_type() !== Meta.WindowType.NORMAL)
            return false;
        const norm = s => (s || '').toLowerCase().replace(/\.desktop$/, '');
        const app = this._tracker?.get_window_app(w);
        if (app && TERMINAL_IDS.includes(norm(app.get_id())))
            return true;
        if (TERMINAL_CLASSES.includes(norm(w.get_wm_class())) || TERMINAL_CLASSES.includes(norm(w.get_gtk_application_id())))
            return true;
        return this._exeIn(w.get_pid(), TERMINAL_EXES);
    }

    _isCode(w) {
        if (!w)
            return false;
        const norm = s => (s || '').toLowerCase().replace(/\.desktop$/, '');
        const app = this._tracker?.get_window_app(w);
        if (app && CODE_IDS.includes(norm(app.get_id())))
            return true;
        if (CODE_CLASSES.includes(norm(w.get_wm_class())) || CODE_CLASSES.includes(norm(w.get_gtk_application_id())))
            return true;
        return this._exeIn(w.get_pid(), CODE_EXES);
    }

    _isPet(w) {
        return w.get_wm_class() === PET_CLASS || w.get_wm_class_instance() === PET_CLASS;
    }

    // 启用时队是空的：按层叠顺序把现在开着的终端机排进去（最上面的在队头），不然桌宠要等你点一下终端机才出来。
    // 最小化的、在别的工作区的不排（和 Windows 版一样，她只去看得见的那个）；只在启用时做一次，之后照旧只按前台排
    _seedTerminals() {
        const ws = global.workspace_manager.get_active_workspace();
        const open = global.get_window_actors().map(a => a.meta_window)
            .filter(w => w && this._isTerminal(w) && !w.minimized && w.located_on_workspace(ws));
        this._terminals = global.display.sort_windows_by_stacking(open).reverse();   // sort_windows_by_stacking：最下面的在前
    }

    // ---- 报告 ----
    _queue() {
        if (this._pending)
            return;
        this._pending = GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
            this._pending = 0;
            this._emit();
            return GLib.SOURCE_REMOVE;
        });
    }

    _emit() {
        if (!this._dbus)
            return;
        const json = this._state();
        if (json === this._last)
            return;
        this._last = json;
        this._dbus.emit_signal('StateChanged', new GLib.Variant('(s)', [json]));
    }

    // 一个窗口现在的样子：范围、最小化、在不在当前工作区、叠在它上面的窗口的范围（Claude 主窗口和最后点过的终端机都用这个）
    _describe(w, windows, ws) {
        const onWorkspace = w.located_on_workspace(ws);
        const view = {
            rect: rectOf(w.get_frame_rect()),
            minimized: w.minimized,
            onWorkspace,
            visible: onWorkspace && !w.minimized,
            fullscreen: w.is_fullscreen(),
            focused: global.display.focus_window === w,
            scale: global.display.get_monitor_scale(w.get_monitor()),
        };
        // 叠在窗口上面的窗口（桌宠和一闪而过的菜单、提示不算）：桌宠落在这些范围里就藏起来
        const covers = [];
        const i = windows.indexOf(w);
        if (i >= 0) {
            for (const other of windows.slice(i + 1)) {
                if (other.minimized || other.is_override_redirect() || this._isPet(other) || !COVER_TYPES.has(other.get_window_type()))
                    continue;
                if (!other.get_compositor_private()?.visible)
                    continue;
                covers.push(rectOf(other.get_frame_rect()));
            }
        }
        view.covers = covers;
        return view;
    }

    _state() {
        const ws = global.workspace_manager.get_active_workspace();
        // 当前工作区里（包括所有工作区都显示的）按层叠顺序排好，最下面的在前
        const windows = global.display.sort_windows_by_stacking(
            global.get_window_actors().map(a => a.meta_window).filter(w => w && w.located_on_workspace(ws)));
        // Claude 主窗口：没最小化的里面挑最大的；都最小化了就报最大的那个（桌宠据此知道 Claude 还开着、只是收起来了）
        const claudes = windows.filter(w => this._isClaude(w));
        const all = global.get_window_actors().map(a => a.meta_window).filter(w => this._isClaude(w));
        const area = w => { const r = w.get_frame_rect(); return r.width * r.height; };
        const pick = list => list.reduce((a, b) => (area(b) > area(a) ? b : a), list[0]);
        const shown = claudes.filter(w => !w.minimized);
        const main = shown.length ? pick(shown) : all.length ? pick(all) : null;
        const state = {protocol: PROTOCOL, found: !!main};
        // 前台窗口全屏时报它的范围（桌面模式「全屏时让开」用；Wayland 原生窗口桌宠那边用 X11 看不到）
        const fw = global.display.focus_window;
        state.focusFullscreen = fw && fw.is_fullscreen() && !fw.minimized && !this._isPet(fw) ? rectOf(fw.get_frame_rect()) : null;
        if (main)
            Object.assign(state, this._describe(main, windows, ws));
        // 点过的终端机：前台是终端机就排到队头；前台是别的就不动（关了的在 unmanaged 里已经去掉）
        if (this._isTerminal(fw))
            this._terminals = [fw, ...this._terminals.filter(t => t !== fw)];
        const describeTerminal = w => ({found: true, isCode: this._isCode(w), ...this._describe(w, windows, ws)});
        // terminal / terminalNoCode：最后点过的终端机、最后点过的不是 VS Code 的终端机（旧版桌宠只认这两个）
        const term = this._terminals[0];
        state.terminal = term ? describeTerminal(term) : {found: false};
        const plain = this._terminals.find(w => !this._isCode(w));
        state.terminalNoCode = plain ? describeTerminal(plain) : {found: false};
        state.terminals = this._terminals.map(w => ({id: w.get_id(), ...describeTerminal(w)}));
        return JSON.stringify(state);
    }
}
