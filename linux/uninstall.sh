#!/bin/sh
# 卸载 claudia-pet Linux 版：撤销接入（插件、桌面端 MCP、GNOME 扩展）和隐藏快捷键，删除程序；加 --keep-data 保留 ~/.claudia（设置、日志、立绘）。
set -eu

# ---- 提示语言 ----
# 按 $LC_ALL、$LC_MESSAGES、$LANG（第一个不空的）：zh_TW / zh_HK / zh_MO / zh_Hant* 用繁體中文，其他 zh* 用简体中文，其余用英文。
# 规则同程序里的界面语言，但这里读不到程序设置里的「语言」，只看系统。msg 的第一个参数是带 %s 的模板，后面是填进去的值
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  zh_TW*|zh_HK*|zh_MO*|zh_Hant*|zh-TW*|zh-HK*|zh-MO*|zh-Hant*) LOCALE=zh-TW ;;
  zh*) LOCALE=zh-CN ;;
  *) LOCALE=en ;;
esac
msg() { fmt=$1; shift; printf "$fmt\n" "$@"; }
case "$LOCALE" in
  zh-CN)
    M_BADARG="不认识的参数：%s"
    M_REMOVED="已删除 %s"
    M_RUNTIME="已删除界面库运行环境 %s"
    M_DATA="已删除 ~/.claudia" ;;
  zh-TW)
    M_BADARG="不認識的參數：%s"
    M_REMOVED="已刪除 %s"
    M_RUNTIME="已刪除介面庫執行環境 %s"
    M_DATA="已刪除 ~/.claudia" ;;
  *)
    M_BADARG="Unknown option: %s"
    M_REMOVED="Removed %s"
    M_RUNTIME="Removed the UI library runtime %s"
    M_DATA="Removed ~/.claudia" ;;
esac

DST="${XDG_DATA_HOME:-$HOME/.local/share}/claudia-pet"
BIN="$HOME/.local/bin"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
KEEP=0
for a in "$@"; do
  case "$a" in
    --keep-data) KEEP=1 ;;
    *) msg "$M_BADARG" "$a" >&2; exit 2 ;;
  esac
done

EXE="$DST/linux/claudia-pet"
if [ -x "$EXE" ]; then
  "$EXE" --quit >/dev/null 2>&1 || true
  "$EXE" --disconnect all || true
  # 撤掉 GNOME 里加的自定义快捷键
  python3 -I -c "import sys; sys.path.insert(0, '$DST/linux'); from claudia import system; system.set_hotkey('off')" 2>/dev/null || true
fi
sleep 1
pkill -f " -I $DST/linux/claudia/main.py" 2>/dev/null || true

rm -f "$APPS/claudia-pet.desktop"
[ -L "$BIN/claudia-pet" ] && rm -f "$BIN/claudia-pet"
rm -rf "$DST"
msg "$M_REMOVED" "$DST"
RUNTIME="${XDG_DATA_HOME:-$HOME/.local/share}/claudia-pet-runtime"
if [ -d "$RUNTIME" ]; then rm -rf "$RUNTIME"; msg "$M_RUNTIME" "$RUNTIME"; fi
if [ "$KEEP" = 0 ]; then
  rm -rf "$HOME/.claudia"
  echo "$M_DATA"
fi
