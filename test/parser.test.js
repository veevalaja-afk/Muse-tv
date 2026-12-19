// Тесты чистых функций Muse TV. Запуск: node test/parser.test.js [путь-к-efir.m3u]
"use strict";
const fs = require("fs");
const assert = require("assert");
const app = require("../msx/js/app.js");

// --- Синтетический плейлист ---
const sample = [
    "#EXTM3U",
    "#PLAYLIST:Тестовый",
    '#EXTINF:-1 tvg-id="1" tvg-logo="http://x/logo.png" group-title="Новости" catchup="default" catchup-days="3" catchup-source="http://x/arc?utc={utc}&end={end}",Первый HD',
    "http://x/stream1.m3u8?token=AAA",
    "#EXTGRP:Спорт",
    '#EXTINF:-1 tvg-id="2",Футбол',
    "http://x/stream2.m3u8",
    '#EXTINF:-1 group-title="Новости",Второй',
    "http://x/stream3.m3u8"
].join("\n");
const p = app.parseM3u(sample);
assert.strictEqual(p.name, "Тестовый");
assert.strictEqual(p.channels.length, 3);
assert.strictEqual(p.channels[0].group, "Новости");
assert.strictEqual(p.channels[0].logo, "http://x/logo.png");
assert.strictEqual(p.channels[1].group, "Спорт", "#EXTGRP применён");
assert.strictEqual(p.channels[0].catchupDays, 3);

// Стабильный ключ не зависит от URL/токена
const p2 = app.parseM3u(sample.replace("token=AAA", "token=BBB"));
assert.strictEqual(p.channels[0].key, p2.channels[0].key, "ключ стабилен при смене токена");

// Категории и поиск
const groups = app.groupChannels(p.channels);
assert.deepStrictEqual(groups.map(g => [g.name, g.count]), [["Новости", 2], ["Спорт", 1]]);
assert.deepStrictEqual(app.searchChannels(p.channels, "первый"), [0]);
assert.deepStrictEqual(app.searchChannels(p.channels, "ФУТ"), [1]);

// Архив
assert.strictEqual(app.archiveUrl(p.channels[0], 1000, 3600), "http://x/arc?utc=1000&end=4600");

// EPG now/next
const nn = app.nowNext([[100, 60, "A"], [160, 30, "B"]], 120);
assert.strictEqual(nn.cur[2], "A"); assert.strictEqual(nn.next[2], "B");
assert.strictEqual(app.nowNext([[100, 60, "A"]], 200), null);

// --- Большой плейлист: 5000 каналов, скорость и постраничность ---
let big = "#EXTM3U\n";
for (let i = 0; i < 5000; i++) {
    big += '#EXTINF:-1 tvg-id="' + i + '" group-title="Группа ' + (i % 25) + '",Канал ' + i + "\nhttp://x/" + i + ".m3u8\n";
}
const t0 = Date.now();
const bp = app.parseM3u(big);
const parseMs = Date.now() - t0;
assert.strictEqual(bp.channels.length, 5000);
const idx = bp.channels.map((_, i) => i);
const pg = app.paginate(idx, 49);
assert.strictEqual(pg.pages, 50);
assert.strictEqual(pg.items.length, 100);
assert.strictEqual(app.paginate(idx, 999).page, 49, "страница зажимается");
console.log("5000 каналов: разбор за " + parseMs + " мс, страниц " + pg.pages + " по " + app.PAGE_SIZE);

// --- SHA-256 / код плейлиста ---
assert.strictEqual(app.sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "SHA-256(abc)");
const t1 = Date.now();
const d = app.deriveCode("TestCode12345");
console.log("deriveCode: " + (Date.now() - t1) + " мс, id=" + d.id);
assert.strictEqual(d.id.length, 32);
assert.strictEqual(d.key.length, 16);

// --- Реальный плейлист «Эфирные», если передан путь ---
if (process.argv[2]) {
    const text = fs.readFileSync(process.argv[2], "utf8");
    const ep = app.parseM3u(text);
    console.log("Эфирные: название «" + ep.name + "», каналов " + ep.channels.length +
        ", категорий " + app.groupChannels(ep.channels).map(g => g.name + ":" + g.count).join(", "));
    assert.ok(ep.channels.length >= 10, "в Эфирных есть каналы");
    assert.ok(ep.channels.every(c => c.url && c.name), "у всех каналов есть имя и ссылка");
}
console.log("Все тесты парсера пройдены.");
