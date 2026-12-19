#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Обратная проверка: Python открывает файл и совпадает с JS по производному id.
Запуск: python3 test/addcode_test.py"""
import base64
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import addcode  # noqa: E402

# Известный вектор: JS deriveCode("TestCode12345").id
file_id, key = addcode.derive("TestCode12345")
assert file_id == "2028358aa8148532b5a2b43af8c618fd", file_id

with tempfile.TemporaryDirectory() as td:
    subprocess.run([sys.executable,
                    os.path.join(os.path.dirname(__file__), "..", "tools", "addcode.py"),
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
