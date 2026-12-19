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
console.log("5000 каналов: разбор за " + parseMs + " мс");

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
    const good = app.sanitizeSettings({ player: "hls", showHidden: true, v: 3 });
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


// --- Новое в 0.3.0 ---
// #X-ALT запасные линии, #X-SOURCE-URL, #X-FAV, catchup из заголовка
const altP = app.parseM3u([
    "#EXTM3U catchup-days=5",
    "#PLAYLIST:Перенос",
    "#X-SOURCE-URL:http://prov/list.m3u",
    "#X-FAV:http://x/a.m3u8",
    '#EXTINF:-1 group-title="Эфир",Канал А',
    "#X-ALT:http://x/a2.m3u8",
    "#X-ALT:http://rutube.ru/a.m3u8",
    "http://x/a.m3u8",
    '#EXTINF:-1 catchup="flussonic",Канал Б',
    "http://x/b/index.m3u8?token=1"
].join("\n"));
assert.strictEqual(altP.sourceUrl, "http://prov/list.m3u");
assert.deepStrictEqual(altP.favUrls, ["http://x/a.m3u8"]);
assert.deepStrictEqual(altP.channels[0].alt, ["http://x/a2.m3u8", "http://rutube.ru/a.m3u8"]);
assert.strictEqual(altP.channels[0].catchupDays, 5, "catchup-days из заголовка");
assert.strictEqual(altP.channels[1].catchupDays, 5);
assert.ok(app.webBlocked("http://rutube.ru/a.m3u8"));
assert.ok(app.webBlocked("https://www.ntv.ru/x.m3u8"));
assert.ok(!app.webBlocked("http://x/a.m3u8"));

// catchup по умолчанию 7 дней, tvg-rec
const cuP = app.parseM3u([
    "#EXTM3U",
    '#EXTINF:-1 catchup="default",А',
    "http://x/a.m3u8",
    '#EXTINF:-1 tvg-rec="3",Б',
    "http://x/b.m3u8",
    "#EXTINF:-1,В",
    "http://x/c.m3u8"
].join("\n"));
assert.strictEqual(cuP.channels[0].catchupDays, 7);
assert.strictEqual(cuP.channels[1].catchupDays, 3);
assert.strictEqual(cuP.channels[2].catchupDays, 0);

// archiveUrl: flussonic, append-шаблон, utc/lutc
assert.strictEqual(
    app.archiveUrl({ url: "http://x/b/index.m3u8?token=1", catchup: "flussonic", catchupSource: "" }, 1000, 3600, 5000),
    "http://x/b/index-1000-3600.m3u8?token=1");
assert.strictEqual(
    app.archiveUrl({ url: "http://x/a.m3u8", catchup: "append", catchupSource: "?utc={utc}&lutc={lutc}" }, 1000, 3600, 5000),
    "http://x/a.m3u8?utc=1000&lutc=5000");
assert.strictEqual(
    app.archiveUrl({ url: "http://x/a.m3u8?t=1", catchup: "", catchupSource: "" }, 1000, 3600, 5000),
    "http://x/a.m3u8?t=1&utc=1000&lutc=5000");
assert.strictEqual(
    app.archiveUrl({ url: "http://x/a.m3u8", catchup: "", catchupSource: "http://y/{Y}-{m}-{d}_{H}{M}{S}" }, 0, 60, 10),
    "http://y/1970-01-01_000000");

// epgNorm: скобки, качество, сдвиг +N; ключи избранного не затронуты
assert.strictEqual(app.epgNorm("Первый канал FHD"), "первыйканал");
assert.strictEqual(app.epgNorm("Россия 1 (+2)"), "россия1+2");
assert.strictEqual(app.epgNorm("НТВ [HD]"), "нтв");
assert.strictEqual(app.epgNorm("Матч ТВ 25fps"), "матчтв");

// Настройки: миграция 0.2.0 -> HLS.js, явный выбор 0.3.0 сохраняется
assert.strictEqual(app.sanitizeSettings(null).player, "hls");
assert.strictEqual(app.sanitizeSettings({ player: "native" }).player, "hls",
    "старый дефолт native один раз переводится на hls");
assert.strictEqual(app.sanitizeSettings({ player: "native", v: 3 }).player, "native");
assert.strictEqual(app.sanitizeSettings({ player: "ext", v: 3 }).player, "ext");
assert.strictEqual(app.sanitizeSettings({ clock: true, clockPos: "bl", v: 3 }).clockPos, "bl");
assert.strictEqual(app.sanitizeSettings({ clockPos: "xx", v: 3 }).clockPos, "tr");

// nowNext: следующая передача до начала первой
const nn2 = app.nowNext([[200, 30, "B"]], 150);
assert.strictEqual(nn2.cur, null);
assert.strictEqual(nn2.next[2], "B");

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
