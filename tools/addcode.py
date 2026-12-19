#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Создание зашифрованного файла плейлиста по коду для Muse TV / IPTV Player.

Формат (совместимый с существующим приложением):
  код -> PBKDF2-HMAC-SHA256(соль "veeiptv-code-v1", 20000 итераций, 32 байта)
  первые 16 байт в hex — имя файла codes/<hex>.txt, вторые 16 — ключ;
  файл = base64(nonce16 || XOR(данные, поток SHA256(ключ||nonce||номер блока BE)));
  внутри "VEE1" + JSON {"n": название, "u": ссылка, "m": копия M3U}.

ВНИМАНИЕ: репозиторий публичный. Файл может скачать любой и перебирать коды
офлайн, поэтому код должен быть длинным и случайным (12+ символов).
Короткий код из слова или цифр подберут. Код короче 12 символов скрипт
отклоняет; осознанно обойти это можно флагом --allow-short-code.

Существующий файл молча не перезаписывается: для перезаписи нужен --force.
Ссылка (--url) должна быть http:// или https://, а копия M3U (--m3u-file)
должна содержать хотя бы один #EXTINF, иначе скрипт отказывает.

Примеры:
  python3 addcode.py --name "Мой плейлист" --url "http://example.com/list.m3u"
  python3 addcode.py --name "Мой плейлист" --url "http://..." --m3u-file list.m3u --code "Ab3dEf7hJk9m"
Файл пишется в msx/codes/ рядом с корнем проекта (или --out-dir).
Только стандартная библиотека Python 3.
"""
import argparse
import base64
import hashlib
import json
import os
import secrets
import string
import sys
from urllib.parse import urlparse

SALT = b"veeiptv-code-v1"
ITERATIONS = 20000
MIN_CODE_LEN = 12


def derive(code: str):
    dk = hashlib.pbkdf2_hmac("sha256", code.encode("utf-8"), SALT, ITERATIONS, dklen=32)
    return dk[:16].hex(), dk[16:]


def encrypt(key: bytes, plain: bytes) -> bytes:
    nonce = secrets.token_bytes(16)
    out = bytearray(nonce)
    for block in range((len(plain) + 31) // 32):
        stream = hashlib.sha256(key + nonce + block.to_bytes(4, "big")).digest()
        chunk = plain[block * 32:(block + 1) * 32]
        out.extend(bytes(a ^ b for a, b in zip(chunk, stream)))
    return bytes(out)


def decrypt(key: bytes, raw: bytes) -> bytes:
    nonce, data = raw[:16], raw[16:]
    out = bytearray()
    for block in range((len(data) + 31) // 32):
        stream = hashlib.sha256(key + nonce + block.to_bytes(4, "big")).digest()
        chunk = data[block * 32:(block + 1) * 32]
        out.extend(bytes(a ^ b for a, b in zip(chunk, stream)))
    return bytes(out)


def make_code(length=14):
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


def fail(message: str) -> int:
    print("Ошибка: " + message, file=sys.stderr)
    return 2


def main():
    ap = argparse.ArgumentParser(description="Зашифрованный плейлист по коду для Muse TV")
    ap.add_argument("--name", required=True, help="название плейлиста")
    ap.add_argument("--url", default="", help="ссылка на M3U (http:// или https://)")
    ap.add_argument("--m3u-file", default="", help="файл M3U для резервной копии внутри")
    ap.add_argument("--code", default="", help="код (если не задан — сгенерируется случайный)")
    ap.add_argument("--out-dir", default="", help="куда писать файл (по умолчанию msx/codes рядом с проектом)")
    ap.add_argument("--allow-short-code", action="store_true",
                    help="разрешить код короче %d символов (небезопасно: репозиторий публичный)" % MIN_CODE_LEN)
    ap.add_argument("--force", action="store_true",
                    help="перезаписать существующий файл с тем же кодом")
    args = ap.parse_args()

    if not args.url and not args.m3u_file:
        ap.error("нужна --url и/или --m3u-file")

    if args.url:
        parsed = urlparse(args.url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return fail("ссылка --url должна быть полным адресом http:// или https://, "
                        "получено: %r" % args.url)

    code = args.code or make_code()
    if len(code) < MIN_CODE_LEN and not args.allow_short_code:
        return fail("код короче %d символов (%d). Репозиторий публичный, такой код "
                    "можно перебрать офлайн. Задайте длинный случайный код (12+ символов, "
                    "буквы разного регистра и цифры) или, если понимаете риск, "
                    "повторите с флагом --allow-short-code." % (MIN_CODE_LEN, len(code)))
    if len(code) < MIN_CODE_LEN:
        print("ВНИМАНИЕ: используется короткий код (--allow-short-code). "
              "Его можно перебрать офлайн.", file=sys.stderr)

    m3u = ""
    if args.m3u_file:
        try:
            with open(args.m3u_file, "r", encoding="utf-8", errors="replace") as f:
                m3u = f.read()
        except OSError as e:
            return fail("не удалось прочитать --m3u-file %r: %s" % (args.m3u_file, e))
        if "#EXTINF" not in m3u:
            return fail("в файле %r нет ни одной строки #EXTINF — это не похоже на "
                        "плейлист M3U, копия не создана." % args.m3u_file)

    payload = "VEE1" + json.dumps({"n": args.name, "u": args.url, "m": m3u},
                                   ensure_ascii=False, separators=(",", ":"))
    file_id, key = derive(code)
    blob = base64.b64encode(encrypt(key, payload.encode("utf-8"))).decode("ascii")

    # Самопроверка круга шифрования перед записью.
    check = decrypt(key, base64.b64decode(blob)).decode("utf-8")
    assert check == payload, "внутренняя ошибка шифрования"

    out_dir = args.out_dir or os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                           "..", "msx", "codes")
    path = os.path.join(out_dir, file_id + ".txt")
    if os.path.exists(path) and not args.force:
        return fail("файл %s уже существует (такой код уже использован). "
                    "Молча не перезаписываю: задайте другой код или повторите "
                    "с флагом --force, если перезапись осознанная."
                    % os.path.normpath(path))
    os.makedirs(out_dir, exist_ok=True)
    with open(path, "w", encoding="ascii") as f:
        f.write(blob + "\n")

    print("Файл:  " + os.path.normpath(path))
    print("Код:   " + code)
    print("Введите этот код в Muse TV: Плейлисты -> Добавить по коду.")
    print("Код никому не показывайте: кто знает код, получит ссылку и копию плейлиста.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
