"""右键「动作」菜单的分组和名字：分组 id 和每组的姿态在 web/action-groups.json（Windows 版 Pet.Menu.cs 读同一份），
名字在语言文件里：menu.group.<分组 id>、menu.action.<姿态>"""
import json

from . import i18n, store

OTHER_GROUP = "other"

# 不进菜单的姿态：只在关掉动画时给「忙碌」当后备的左右两张静态图（2026-11-24 忙碌换成一整段动画）
HIDDEN = {'busy_left', 'busy_right', 'swamped_left', 'swamped_right'}


def groups():
    """[(分组 id, [姿态])]，菜单里的顺序；读不到返回空"""
    text = store.read_text(store.INSTALL / "web" / "action-groups.json")
    try:
        rows = json.loads(text) if text else []
    except ValueError:
        rows = []
    return [(g["id"], list(g["actions"])) for g in rows if isinstance(g, dict) and isinstance(g.get("id"), str)
            and isinstance(g.get("actions"), list)]


def group_title(group_id):
    return i18n.t("menu.group." + group_id)


def action_title(pose):
    """没有名字的姿态显示它自己的 id"""
    key = "menu.action." + pose
    return i18n.t(key) if i18n.has(key) else pose


def menu_data(have):
    """have：角色有的姿态。返回 [(分组名, [(姿态, 菜单上的名字)])]，空的分组不给；不在任何分组也不是 HIDDEN 的姿态按 id 排进最后的「其他」"""
    rows, used = [], set()
    for group_id, poses in groups():
        items = [(p, action_title(p)) for p in poses if p in have]
        used.update(p for p, _ in items)
        if items:
            rows.append((group_title(group_id), items))
    others = sorted(p for p in have if p not in used and p not in HIDDEN)
    if others:
        rows.append((group_title(OTHER_GROUP), [(p, p) for p in others]))
    return rows
