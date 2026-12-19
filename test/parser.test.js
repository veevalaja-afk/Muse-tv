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

// --- Новое в 0.2.0: парсер, ключи, поиск ---
const skipped = [];

// Имя канала с запятой (и запятая внутри значения атрибута)
const commaP = app.parseM3u([
    "#EXTM3U",
    '#EXTINF:-1 group-title="Новости, мир",Первый, главный',
    "http://x/c1.m3u8",
    "#EXTINF:-1,Второй, HD",
    "http://x/c2.m3u8"
].join("\n"));
assert.strictEqual(commaP.channels.length, 2);
assert.strictEqual(commaP.channels[0].name, "Первый, главный", "имя с запятой целиком");
assert.strictEqual(commaP.channels[0].group, "Новости, мир", "запятая в атрибуте не режет имя");
assert.strictEqual(commaP.channels[1].name, "Второй, HD");

// Атрибуты в одинарных кавычках
const sqP = app.parseM3u([
    "#EXTM3U",
    "#EXTINF:-1 tvg-id='7' tvg-logo='http://x/logo7.png' group-title='Спорт',Футбол",
    "http://x/sq.m3u8"
].join("\n"));
assert.strictEqual(sqP.channels[0].tvgId, "7", "tvg-id в одинарных кавычках");
assert.strictEqual(sqP.channels[0].logo, "http://x/logo7.png", "tvg-logo в одинарных кавычках");
assert.strictEqual(sqP.channels[0].group, "Спорт", "group-title в одинарных кавычках");

// #EXTVLCOPT: user-agent и referrer привязаны к своему каналу
const vlcP = app.parseM3u([
    "#EXTM3U",
    "#EXTINF:-1,Канал с заголовками",
    "#EXTVLCOPT:http-user-agent=Mozilla/5.0 (Test)",
    "#EXTVLCOPT:http-referrer=http://ref.example/",
    "http://x/v1.m3u8",
    "#EXTINF:-1,Обычный",
    "http://x/v2.m3u8"
].join("\n"));
function chanUa(c) {
    return c.userAgent || c.ua || c.httpUserAgent ||
        (c.headers && (c.headers["User-Agent"] || c.headers["user-agent"])) || "";
}
function chanRef(c) {
    return c.referrer || c.referer || c.httpReferrer || c.httpReferer ||
        (c.headers && (c.headers.Referer || c.headers.referer)) || "";
}
assert.strictEqual(chanUa(vlcP.channels[0]), "Mozilla/5.0 (Test)", "#EXTVLCOPT http-user-agent");
assert.strictEqual(chanRef(vlcP.channels[0]), "http://ref.example/", "#EXTVLCOPT http-referrer");
assert.strictEqual(chanUa(vlcP.channels[1]), "", "user-agent не протекает на следующий канал");
assert.strictEqual(chanRef(vlcP.channels[1]), "", "referrer не протекает на следующий канал");

// Дубли ключей HD/SD: ключи разные, первый сохраняет базовый
const dupText = [
    "#EXTM3U",
    '#EXTINF:-1 tvg-id="1",Первый HD',
    "http://x/hd.m3u8",
    '#EXTINF:-1 tvg-id="1",Первый SD',
    "http://x/sd.m3u8",
    '#EXTINF:-1 tvg-id="1",Первый',
    "http://x/plain.m3u8"
].join("\n");
const dupP = app.parseM3u(dupText);
const dupKeys = dupP.channels.map(c => c.key);
assert.strictEqual(new Set(dupKeys).size, 3, "у дублей HD/SD разные ключи: " + dupKeys.join(", "));
assert.strictEqual(dupKeys[0], app.channelKey(dupP.channels[0]),
    "первый канал сохраняет базовый ключ (избранное не ломается)");
// Ключи дублей стабильны между разборами одного плейлиста
assert.deepStrictEqual(app.parseM3u(dupText).channels.map(c => c.key), dupKeys,
    "ключи дублей детерминированы");

// Поиск с транслитерацией: pervy находит «Первый», кириллица по-прежнему работает
const searchP = app.parseM3u([
    "#EXTM3U",
    "#EXTINF:-1,Первый",
    "http://x/s1.m3u8",
    "#EXTINF:-1,Футбол",
    "http://x/s2.m3u8",
    "#EXTINF:-1,Новости 24",
    "http://x/s3.m3u8"
].join("\n"));
assert.deepStrictEqual(app.searchChannels(searchP.channels, "pervy"), [0],
    "транслит-поиск pervy -> Первый");
assert.deepStrictEqual(app.searchChannels(searchP.channels, "PERVY"), [0],
    "транслит-поиск не зависит от регистра");
assert.deepStrictEqual(app.searchChannels(searchP.channels, "первый"), [0],
    "обычный поиск по кириллице не сломан");

// sanitizeSettings / sanitizePlaylists — только если экспортированы
if (typeof app.sanitizeSettings === "function") {
    [null, undefined, "мусор", 42, []].forEach(bad => {
        const s = app.sanitizeSettings(bad);
        assert.ok(s && typeof s === "object" && !Array.isArray(s),
            "sanitizeSettings(" + JSON.stringify(bad) + ") даёт объект настроек");
    });
    const good = app.sanitizeSettings({ player: "hls", showHidden: true });
    if ("player" in good) assert.strictEqual(good.player, "hls", "валидный player сохранён");
    if ("showHidden" in good) assert.strictEqual(good.showHidden, true, "валидный showHidden сохранён");
    const fixed = app.sanitizeSettings({ player: "bogus-value", showHidden: "да" });
    if ("player" in fixed) {
        assert.strictEqual(typeof fixed.player, "string");
        assert.notStrictEqual(fixed.player, "bogus-value", "невалидный player заменён допустимым");
    }
    if ("showHidden" in fixed) {
        assert.strictEqual(typeof fixed.showHidden, "boolean", "showHidden приведён к boolean");
    }
} else {
    skipped.push("sanitizeSettings не экспортирована из app.js");
    console.log("ПРОПУЩЕНО: app.sanitizeSettings не экспортирована");
}

if (typeof app.sanitizePlaylists === "function") {
    [null, undefined, "мусор", 42, {}].forEach(bad => {
        assert.ok(Array.isArray(app.sanitizePlaylists(bad)),
            "sanitizePlaylists(" + JSON.stringify(bad) + ") даёт массив");
    });
    const cleaned = app.sanitizePlaylists([
        { id: "a", name: "Мой", url: "http://x/list.m3u" },
        null, 42, "строка",
        { name: 123, url: 456 }
    ]);
    assert.ok(Array.isArray(cleaned));
    assert.ok(cleaned.every(pl => pl && typeof pl === "object"),
        "в очищенном списке только объекты");
    assert.ok(cleaned.some(pl => pl.url === "http://x/list.m3u"),
        "валидный плейлист сохранён");
    cleaned.forEach(pl => {
        if ("name" in pl) assert.strictEqual(typeof pl.name, "string", "name — строка");
        if ("url" in pl) assert.strictEqual(typeof pl.url, "string", "url — строка");
    });
} else {
    skipped.push("sanitizePlaylists не экспортирована из app.js");
    console.log("ПРОПУЩЕНО: app.sanitizePlaylists не экспортирована");
}
if (skipped.length) console.log("Пропущено проверок: " + skipped.join("; "));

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
