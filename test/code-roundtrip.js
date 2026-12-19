// Круг: файл от tools/addcode.py открывается JS-расшифровкой.
// Использование: node test/code-roundtrip.js <код> <файл.txt>
"use strict";
const fs = require("fs");
const assert = require("assert");
const app = require("../msx/js/app.js");
const code = process.argv[2], file = process.argv[3];
const d = app.deriveCode(code);
assert.ok(file.indexOf(d.id + ".txt") >= 0, "имя файла совпадает с производным от кода");
const data = app.openCodeData(d.key, fs.readFileSync(file, "utf8"));
console.log("Расшифровано JS: n=" + data.n + " u=" + data.u + " m=" + (data.m ? data.m.length + " симв." : "нет"));
assert.ok(data.n && (data.u || data.m));
try {
    app.openCodeData(app.deriveCode("WrongCode999").key, fs.readFileSync(file, "utf8"));
    assert.fail("неверный код должен бросать исключение");
} catch (e) { console.log("Неверный код корректно отклонён: " + e.message); }
console.log("Круг addcode.py -> JS пройден.");
