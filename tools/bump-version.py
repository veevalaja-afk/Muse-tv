#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Синхронизация версии Muse TV во всех местах, где она записана текстом:

  msx/js/app.js     var VERSION = "X.Y.Z"; и шапка «Muse TV X.Y.Z — ...»
  msx/start.json    "version": "X.Y.Z" и plugin.html?v=X.Y.Z в параметре
  msx/plugin.html   js/app.js?v=X.Y.Z
  msx/video.html    js/video.js?v=X.Y.Z
  README.md         заголовок «# Muse TV X.Y.Z — ...»

Чужие ?v= не трогаются: например, js/lib/tvx-plugin.min.js?v=0.0.79 —
это версия библиотеки MSX, а не приложения.

Использование:
  python3 tools/bump-version.py 0.2.0           # проставить версию везде
  python3 tools/bump-version.py 0.2.0 --check   # только проверить, что везде 0.2.0
  python3 tools/bump-version.py --check         # только проверить согласованность

--check ничего не пишет и возвращает ненулевой код при рассинхроне
(используется в CI). Замена — точечная, regex по номеру версии: остальное
содержимое и форматирование файлов не трогается. Если хоть в одном месте
версия не нашлась, скрипт отказывает и ничего не записывает.
Только стандартная библиотека Python 3.
"""
import argparse
import os
import re
import sys

VERSION_RE = r"\d+\.\d+\.\d+"

# (относительный путь, [(описание места, regex с группами prefix/version/suffix)])
TARGETS = [
    ("msx/js/app.js", [
        ("VERSION", re.compile(r'(var VERSION\s*=\s*")(' + VERSION_RE + r')(")')),
        ("шапка", re.compile(r"(Muse TV )(" + VERSION_RE + r")( —)")),
    ]),
    ("msx/start.json", [
        ('"version"', re.compile(r'("version"\s*:\s*")(' + VERSION_RE + r')(")')),
        ("plugin.html?v=", re.compile(r"(plugin\.html\?v=)(" + VERSION_RE + r")()")),
    ]),
    ("msx/plugin.html", [
        ("app.js?v=", re.compile(r"(js/app\.js\?v=)(" + VERSION_RE + r")()")),
    ]),
    ("msx/video.html", [
        ("video.js?v=", re.compile(r"(js/video\.js\?v=)(" + VERSION_RE + r")()")),
    ]),
    ("README.md", [
        ("заголовок", re.compile(r"^(# Muse TV )(" + VERSION_RE + r")()", re.MULTILINE)),
    ]),
]


def collect(root):
    """Читает все файлы и находит версии. Возвращает (entries, errors).

    entries: список dict {rel, label, path, text, versions:[...]} по местам.
    """
    entries, errors = [], []
    texts = {}
    for rel, places in TARGETS:
        path = os.path.join(root, rel)
        if rel not in texts:
            try:
                with open(path, "r", encoding="utf-8", newline="") as f:
                    texts[rel] = f.read()
            except OSError as e:
                errors.append("%s: не удалось прочитать (%s)" % (rel, e))
                texts[rel] = None
        text = texts[rel]
        for label, pattern in places:
            if text is None:
                continue
            versions = [m.group(2) for m in pattern.finditer(text)]
            if not versions:
                errors.append("%s: версия не найдена (%s)" % (rel, label))
            entries.append({"rel": rel, "label": label, "path": path,
                            "pattern": pattern, "versions": versions})
    return entries, texts, errors


def main():
    ap = argparse.ArgumentParser(description="Синхронизация версии Muse TV")
    ap.add_argument("version", nargs="?", default="",
                    help="новая версия вида X.Y.Z (не нужна при --check без цели)")
    ap.add_argument("--check", action="store_true",
                    help="только проверить согласованность, ничего не писать")
    ap.add_argument("--root", default="",
                    help="корень репозитория (по умолчанию — папка над tools/)")
    args = ap.parse_args()

    if args.version and not re.fullmatch(VERSION_RE, args.version):
        ap.error("версия должна быть вида X.Y.Z, получено: %r" % args.version)
    if not args.version and not args.check:
        ap.error("укажите версию, например: python3 tools/bump-version.py 0.2.0 "
                 "(или --check для проверки)")

    root = args.root or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
    entries, texts, errors = collect(root)
    if errors:
        for e in errors:
            print("Ошибка: " + e, file=sys.stderr)
        return 2

    found = sorted({v for e in entries for v in e["versions"]})

    if args.check:
        target = args.version or (found[0] if len(found) == 1 else None)
        ok = len(found) == 1 and (not args.version or found[0] == args.version)
        for e in entries:
            for v in e["versions"]:
                mark = "ok " if ok or v == target else " != "
                print("%s %s (%s): %s" % (mark, e["rel"], e["label"], v))
        if ok:
            print("Версия согласована везде: %s" % found[0])
            return 0
        print("Ошибка: версии расходятся: %s%s"
              % (", ".join(found),
                 (" (ожидалась %s)" % args.version) if args.version else ""),
              file=sys.stderr)
        print("Исправить: python3 tools/bump-version.py %s"
              % (args.version or "<X.Y.Z>"), file=sys.stderr)
        return 1

    # Режим записи: сначала всё проверено выше, теперь точечные замены.
    changed = []
    for rel, places in TARGETS:
        text = texts[rel]
        new_text = text
        for label, pattern in places:
            olds = sorted({m.group(2) for m in pattern.finditer(new_text)})
            new_text = pattern.sub(lambda m: m.group(1) + args.version + m.group(3),
                                   new_text)
            for old in olds:
                if old != args.version:
                    changed.append("%s (%s): %s -> %s" % (rel, label, old, args.version))
                else:
                    changed.append("%s (%s): уже %s" % (rel, label, old))
        if new_text != text:
            path = os.path.join(root, rel)
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(new_text)
    for line in changed:
        print(line)
    print("Версия %s проставлена во всех местах." % args.version)
    return 0


if __name__ == "__main__":
    sys.exit(main())
