#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Обратная проверка: Python открывает файл и совпадает с JS по производному id.
Плюс проверки отказов addcode.py: короткий код, перезапись без --force,
невалидный M3U и невалидная ссылка.
Запуск: python3 test/addcode_test.py"""
import base64
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import addcode  # noqa: E402

ADDCODE = os.path.join(os.path.dirname(__file__), "..", "tools", "addcode.py")


def run_addcode(out_dir, *extra):
    return subprocess.run(
        [sys.executable, ADDCODE, "--name", "Тест", "--out-dir", out_dir] + list(extra),
        capture_output=True, text=True)


# Известный вектор: JS deriveCode("TestCode12345").id
file_id, key = addcode.derive("TestCode12345")
assert file_id == "2028358aa8148532b5a2b43af8c618fd", file_id

with tempfile.TemporaryDirectory() as td:
    subprocess.run([sys.executable, ADDCODE,
                    "--name", "Тест", "--url", "http://example.com/list.m3u",
                    "--code", "TestCode12345", "--out-dir", td],
                   check=True, capture_output=True)
    path = os.path.join(td, file_id + ".txt")
    raw = base64.b64decode(open(path).read())
    plain = addcode.decrypt(key, raw).decode("utf-8")
    assert plain.startswith("VEE1")
    data = json.loads(plain[4:])
    assert data["n"] == "Тест" and data["u"] == "http://example.com/list.m3u"
print("Python: id совпадает с JS, файл открывается. OK")

with tempfile.TemporaryDirectory() as td:
    # Короткий код без флага — отказ, файл не создан.
    r = run_addcode(td, "--url", "http://example.com/list.m3u", "--code", "Short123")
    assert r.returncode != 0, "короткий код должен отклоняться"
    assert "--allow-short-code" in r.stderr, r.stderr
    assert os.listdir(td) == [], "при отказе файл не должен создаваться"
    # Тот же код с явным флагом — разрешён.
    r = run_addcode(td, "--url", "http://example.com/list.m3u", "--code", "Short123",
                    "--allow-short-code")
    assert r.returncode == 0, r.stderr
    short_id, _ = addcode.derive("Short123")
    assert os.path.exists(os.path.join(td, short_id + ".txt"))
print("Короткий код: без --allow-short-code отказ, с флагом — создан. OK")

with tempfile.TemporaryDirectory() as td:
    args = ("--url", "http://example.com/list.m3u", "--code", "TestCode12345")
    r = run_addcode(td, *args)
    assert r.returncode == 0, r.stderr
    path = os.path.join(td, file_id + ".txt")
    before = open(path).read()
    # Повторный запуск с тем же кодом без --force — отказ, файл не тронут.
    r = run_addcode(td, *args)
    assert r.returncode != 0, "существующий файл не должен перезаписываться молча"
    assert "--force" in r.stderr, r.stderr
    assert open(path).read() == before, "файл изменён несмотря на отказ"
    # С --force — перезапись разрешена.
    r = run_addcode(td, *(args + ("--force",)))
    assert r.returncode == 0, r.stderr
print("Существующий файл: без --force отказ и файл цел, с --force перезаписан. OK")

with tempfile.TemporaryDirectory() as td:
    bad = os.path.join(td, "bad.m3u")
    with open(bad, "w", encoding="utf-8") as f:
        f.write("это вообще не плейлист\nhttp://example.com/stream.m3u8\n")
    out = os.path.join(td, "out")
    r = run_addcode(out, "--m3u-file", bad, "--code", "TestCode12345")
    assert r.returncode != 0, "M3U без #EXTINF должен отклоняться"
    assert "#EXTINF" in r.stderr, r.stderr
    assert not os.path.exists(os.path.join(out, file_id + ".txt"))

    good = os.path.join(td, "good.m3u")
    with open(good, "w", encoding="utf-8") as f:
        f.write('#EXTM3U\n#EXTINF:-1,Канал\nhttp://example.com/s.m3u8\n')
    r = run_addcode(out, "--m3u-file", good, "--code", "TestCode12345")
    assert r.returncode == 0, r.stderr
    raw = base64.b64decode(open(os.path.join(out, file_id + ".txt")).read())
    data = json.loads(addcode.decrypt(key, raw).decode("utf-8")[4:])
    assert "#EXTINF" in data["m"]
print("M3U-копия: без #EXTINF отказ, валидная принята и лежит внутри. OK")

with tempfile.TemporaryDirectory() as td:
    for bad_url in ("ftp://example.com/list.m3u", "example.com/list.m3u",
                    "javascript:alert(1)"):
        r = run_addcode(td, "--url", bad_url, "--code", "TestCode12345")
        assert r.returncode != 0, "ссылка %r должна отклоняться" % bad_url
    assert os.listdir(td) == []
print("Ссылка: не http/https отклоняется. OK")

print("Все тесты addcode пройдены.")
