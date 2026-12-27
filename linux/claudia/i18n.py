"""界面语言：简体中文 zh-CN、繁體中文 zh-TW、English en（Windows 版是 app/src/Loc.cs，网页是 web/i18n.js，三边读同一份文件）。

文字都在 web/i18n/<语言>.json（扁平的键，{名字} 是占位符）。缺的键先用 zh-CN 的，再缺就显示键名本身。
设置 language（共用设置 app.json）：auto 跟随系统，或者直接写某种语言；没写见 store.language。不依赖 Qt。
"""
import os
import re
from pathlib import Path

LOCALES = ("zh-CN", "zh-TW", "en")
SETTINGS = ("auto",) + LOCALES
FALLBACK = "zh-CN"

_directory = None   # 测试用：指到别的语言文件夹
_tables = {}
_current = None


def resolve(tag):
    """系统 / 设置值的语言标签 → 支持的语言：繁体（台湾、香港、澳门、Hant）→ zh-TW，其他中文 → zh-CN，剩下都是 en。
    也认 zh_TW.UTF-8、zh_TW@modifier 这种环境变量写法（规则同 web/i18n.js 的 resolve）"""
    s = re.split(r"[.@]", str(tag or ""), maxsplit=1)[0].lower().replace("_", "-")
    if s == "zh" or s.startswith("zh-"):
        return "zh-TW" if re.search(r"(^|-)(tw|hk|mo|hant)(-|$)", s) else "zh-CN"
    return "en"


def system_locale(env=None):
    """LC_ALL、LC_MESSAGES、LANG、LANGUAGE 里第一个不空的（LANGUAGE 可以是 zh_TW:en 这样的列表，取第一项）。
    C / POSIX / 一个都没设：en"""
    env = os.environ if env is None else env
    for name in ("LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"):
        value = (env.get(name) or "").strip().split(":")[0]
        if value:
            return resolve(value)
    return "en"


def pick(setting, system=None):
    """设置值 → 实际用的语言；auto、缺项、不认识的值按系统语言"""
    return setting if setting in LOCALES else system or system_locale()


def reload():
    """重读设置里的 language（store.app）：load_app 之后、共用设置变了之后调。返回实际用的语言"""
    from . import store
    select(pick(store.language()))
    return _current


def select(locale):
    """直接指定语言（测试用，也是 reload 的落点）"""
    global _current
    _current = locale if locale in LOCALES or locale in _tables else FALLBACK


def current():
    if _current is None:
        reload()
    return _current


def define(locale, table):
    """测试用：直接给一张表（也可以是伪语言）"""
    _tables[locale] = table


def use_directory(directory):
    """测试用：从别的文件夹读语言文件，并丢掉已读的表；None = 回到安装目录的 web/i18n"""
    global _directory
    _directory = None if directory is None else Path(directory)
    _tables.clear()


def _table(locale):
    if locale not in _tables:
        from . import store
        base = _directory or store.INSTALL / "web" / "i18n"
        _tables[locale] = store.read_json(base / f"{locale}.json") or {}
    return _tables[locale]


def _text(key):
    for locale in (current(), FALLBACK):
        value = _table(locale).get(key)
        if isinstance(value, str):   # 数组（pet.localLines.*）只给网页用
            return value
    return None


def has(key):
    return _text(key) is not None


def t(key, /, **values):   # 「/」：文案里可以有叫 {key} 的占位（菜单里的快捷键）
    text = _text(key)
    if text is None:
        return key
    return re.sub(r"\{(\w+)\}", lambda m: str(values[m[1]]) if m[1] in values else m[0], text) if values else text
