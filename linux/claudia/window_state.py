"""扩展报来的窗口状态里，桌宠要跟的那个窗口的读法（不依赖 gi，方便单独测试）。

状态的写法见 claude_window.py：顶层是 Claude 主窗口（found、rect、visible、covers……），
terminal 是「最后点过的终端机窗口」，字段同 Claude 的那几个，再加 isCode（它是 VS Code）；
terminalNoCode 是「最后点过的、不是 VS Code 的终端机窗口」，字段同 terminal；
terminals 是点过的终端机，最近点过的在前，每项字段同 terminal，再加 id（窗口编号）。
"""


def pick_terminal(views, current):
    """从 views（最近点过的在前）里挑现在跟哪个终端机，给出它的 view；current 是上次跟的那个的 id（没有就 None）。
    队头又是前台、看得见，就跟它；不然上次跟的那个还看得见就不动（更近点过的那个自己又看得见了，不会跳回去，要等你再点它）；
    不然退到队里最近的、看得见的；一个都没有就留着上次那个（它回来了自己再出现），它也没了就是 None"""
    if not views:
        return None
    head = views[0]
    if head.get("focused") and visible_rect(head) and head.get("id") != current:
        return head
    cur = next((v for v in views if current is not None and v.get("id") == current), None)
    if cur is not None and visible_rect(cur):
        return cur
    return next((v for v in views if visible_rect(v)), cur)


def target_view(state, terminal, vscode="panel", current=None):
    """待在终端机窗口里取现在跟的终端机，不然取 Claude 主窗口（state 本身）；没有就 None。
    vscode 是设置里「VS Code」怎么算：只有 "window"（整个窗口）把 VS Code 当终端机；
    "panel"（只要终端机面板）在 Linux 上量不到面板的范围，和 "off"（不算）一样：队里的 VS Code 不参与。
    扩展报了 terminals 就按 pick_terminal 在里面挑（current 是上次跟的那个的 id）；
    旧版扩展只报 terminal / terminalNoCode：取 state["terminal"]，最后点的是 VS Code 就改取 terminalNoCode；
    更旧的扩展还没报 isCode，分不出 VS Code，照旧取 terminal"""
    if not isinstance(state, dict):
        return None
    if terminal and isinstance(state.get("terminals"), list):
        views = [v for v in state["terminals"] if isinstance(v, dict) and (vscode == "window" or not v.get("isCode"))]
        return pick_terminal(views, current)
    if terminal:
        view = state.get("terminal")
        if not isinstance(view, dict):
            return None
        if vscode != "window" and view.get("isCode"):
            other = state.get("terminalNoCode")
            return other if isinstance(other, dict) else None
        return view
    return state


def visible_rect(view):
    """窗口看得见时它的范围 (left, top, right, bottom)，看不见（没找到、最小化、在别的工作区）返回 None"""
    if not view or not view.get("found") or not view.get("visible"):
        return None
    try:
        x, y, w, h = (int(v) for v in view["rect"])
    except (KeyError, TypeError, ValueError):
        return None
    return (x, y, x + w, y + h) if w > 0 and h > 0 else None


def overlaps_any(view, body):
    """叠在窗口上面的窗口（view["covers"]，[x, y, w, h]）有没有碰到 body = (left, top, right, bottom)；碰到一点也算"""
    covers = view.get("covers") if view else None
    l, t, r, b = body
    for c in covers or []:
        try:
            x, y, w, h = (float(v) for v in c)
        except (TypeError, ValueError):
            continue
        if x < r and x + w > l and y < b and y + h > t:
            return True
    return False
