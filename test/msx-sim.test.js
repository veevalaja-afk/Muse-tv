// Симуляция MSX-окружения на стабах: меню, списки, долгое OK, панель EPG,
// клавиатура, настройки, действия плеера. Запуск: node test/msx-sim.test.js
"use strict";
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");

const nowMin = Math.floor(Date.now() / 60000);
const playlist = [
    "#EXTM3U",
    '#EXTINF:-1 tvg-id="pervy" group-title="Эфир" catchup="default" catchup-days="3",Первый HD',
    "#X-ALT:http://x/pervy2.m3u8",
    "#X-ALT:http://rutube.ru/pervy.m3u8",
    "http://x/pervy.m3u8",
    '#EXTINF:-1 group-title="Эфир",Второй',
    "http://x/vtoroy.m3u8",
    '#EXTINF:-1 group-title="Спорт",Футбол',
    "http://x/football.m3u8"
].join("\n");
const epgIndex = { n: { "первый": 10 }, i: {}, ic: { "10": "pervy.png" }, ip: "http://img/" };
const epgNow = { d: { "10": [[nowMin - 10, 60, "Новости"], [nowMin + 50, 30, "Далее"]] } };
const epgFull = [
    [nowMin - 130, 60, "Старая передача", "Описание старой"],
    [nowMin - 10, 60, "Новости", ""],
    [nowMin + 50, 30, "Далее", ""]
];

const storage = {};
const actions = [];
let handler = null;

function FakeXHR() {}
FakeXHR.prototype.open = function (method, url) { this.url = url; };
FakeXHR.prototype.send = function () {
    const self = this;
    setTimeout(() => {
        let body = null;
        if (self.url.indexOf("efir.m3u") >= 0) body = playlist;
        else if (self.url.indexOf("/epg/index.json") >= 0) body = JSON.stringify(epgIndex);
        else if (self.url.indexOf("/epg/now.json") >= 0) body = JSON.stringify(epgNow);
        else if (self.url.indexOf("/epg/c/10.json") >= 0) body = JSON.stringify(epgFull);
        self.readyState = 4;
        self.status = body == null ? 404 : 200;
        self.responseText = body || "";
        if (self.onreadystatechange) self.onreadystatechange();
    }, 0);
};

const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    atob: s => Buffer.from(s, "base64").toString("binary"),
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 11; TV) MediaStationX" },
    location: { href: "http://veemuse.duckdns.org/msx/plugin.html?v=0.3.0" },
    localStorage: {
        getItem: k => (k in storage ? storage[k] : null),
        setItem: (k, v) => { storage[k] = String(v); },
        removeItem: k => { delete storage[k]; },
        key: i => Object.keys(storage)[i] || null,
        get length() { return Object.keys(storage).length; }
    },
    XMLHttpRequest: FakeXHR,
    TVXInteractionPlugin: {
        setupHandler: h => { handler = h; },
        init: () => {},
        executeAction: (a, data) => actions.push({ a, data }),
        info: t => actions.push({ a: "info", data: t }),
        warn: t => actions.push({ a: "warn", data: t }),
        success: t => actions.push({ a: "success", data: t })
    },
    TVXPluginTools: { onReady: cb => cb() },
    TVXPropertyTools: {
        getNum: (info, key, def) => (info && info[key] != null ? Number(info[key]) : def)
    }
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + "/../msx/js/app.js", "utf8"), sandbox);
assert.ok(handler, "обработчик MSX зарегистрирован");

const sleep = ms => new Promise(r => setTimeout(r, ms));
function request(id) {
    return new Promise(resolve => handler.handleRequest(id, null, resolve));
}
function commit(data) { handler.handleData({ data }); }
function lastAction(name) {
    const found = actions.filter(x => x.a === name);
    return found[found.length - 1];
}

(async () => {
    handler.ready();
    await sleep(50);

    // Первый запуск: встроенные «Эфирные» обычным плейлистом
    const pls = JSON.parse(storage["musetv.playlists"]);
    assert.strictEqual(pls.length, 1);
    assert.strictEqual(pls[0].name, "Эфирные");
    assert.ok(pls[0].url.indexOf("efir.m3u") >= 0);

    // Меню: избранное (пока нет), все каналы, категории со счётчиками
    const menu = await request("start");
    const labels = menu.menu.map(m => m.label);
    assert.ok(labels.includes("Все каналы"), "меню: все каналы");
    assert.ok(labels.includes("Эфир") && labels.includes("Спорт"), "категории прямо в меню");
    assert.ok(labels.includes("Поиск") && labels.includes("Плейлисты") && labels.includes("Настройки"));
    assert.ok(!labels.includes("Недавние"), "нет недавних");
    assert.ok(!menu.menu.some(m => m.data && m.data.indexOf("cats") >= 0),
        "нет отдельного экрана категорий");
    const allItem = menu.menu.find(m => m.label === "Все каналы");
    assert.strictEqual(allItem.extensionLabel, "3");

    // Список целиком: карточки, колонка справа, EPG, действие плеера
    const list = await request("list.all");
    assert.strictEqual(list.items.length, 3, "список без пагинации");
    assert.strictEqual(list.template.layout, "0,0,7,1");
    assert.ok(list.underlay && list.underlay.items.length === 2, "колонка справа");
    assert.ok(list.items[0].title.indexOf("1. Первый HD") === 0);
    assert.ok(list.items[0].titleFooter.indexOf("Новости") >= 0, "сейчас в карточке");
    assert.ok(list.items[0].progress > 0 && list.items[0].progress < 1);
    assert.ok(list.items[0].play.indexOf("video:plugin:") === 0, "по умолчанию HLS.js плагин");
    assert.ok(list.items[0].play.indexOf("alt=") >= 0, "запасная линия передана");
    assert.ok(decodeURIComponent(list.items[0].play).indexOf("nat=http://rutube.ru") >= 0,
        "RuTube-линия во встроенный плеер MSX");
    assert.ok(list.items[0].play.indexOf("tl=1") >= 0, "шкала эфира передана");
    assert.strictEqual(list.items[0].properties["button:restart:icon"], "star-border");
    assert.strictEqual(list.items[0].properties["button:rewind:display"], "true");

    // Выбор канала обновляет колонку справа
    actions.length = 0;
    commit({ a: "sel", i: 2 });
    assert.ok(lastAction("update:content:underlay:side"), "колонка обновилась по selection");
    assert.strictEqual(lastAction("update:content:underlay:side").data.headline, "Футбол");

    // Короткое OK — playlist:data со всем списком
    actions.length = 0;
    commit({ a: "ok", i: 1, key: list.items[1].data.key });
    await sleep(900);
    const pl = lastAction("playlist:data");
    assert.ok(pl, "короткое OK играет");
    assert.strictEqual(pl.data.items.length, 3);
    assert.strictEqual(pl.data.items[1].focus, true);

    // Долгое OK (повторы) — избранное
    actions.length = 0;
    commit({ a: "ok", i: 0, key: list.items[0].data.key });
    await sleep(100);
    commit({ a: "ok", i: 0, key: list.items[0].data.key });
    await sleep(100);
    commit({ a: "ok", i: 0, key: list.items[0].data.key });
    await sleep(900);
    const fav = JSON.parse(storage["musetv.fav.efir"]);
    assert.strictEqual(fav.length, 1, "долгое OK добавило в избранное");
    assert.ok(!lastAction("playlist:data"), "долгое OK не запускает канал");

    // Панель программы по дням: архив, эфир, будущее, VLC, избранное
    const panel = await request("epg.0.0");
    const plabels = panel.items.map(i => i.label);
    assert.ok(plabels.some(l => l.indexOf("Смотреть во внешнем плеере") >= 0), "VLC на Android");
    assert.ok(plabels.some(l => l.indexOf("Всегда открывать этот канал в VLC") >= 0));
    assert.ok(plabels.some(l => l.indexOf("Убрать из избранного") >= 0));
    assert.ok(plabels.some(l => l.indexOf("Старая передача") >= 0), "запись архива в программе");
    assert.ok(plabels.some(l => l.indexOf("Скрыть канал") >= 0));
    const rec = panel.items.find(i => i.label.indexOf("Старая передача") >= 0);
    assert.ok(rec.action.indexOf("video:plugin:") === 0, "архив через видеоплагин");
    assert.ok(decodeURIComponent(rec.action).indexOf("utc=") >= 0, "архивная ссылка с utc");
    assert.ok(rec.action.indexOf("arc=1") >= 0, "перемотка записи кнопками");

    // Клавиатура поиска: русская раскладка, ввод, транслит-результат
    const kb = await request("kbd.search");
    assert.strictEqual(kb.headline, "Поиск канала");
    assert.ok(kb.pages[0].items.some(i => i.label === "й"), "русская клавиатура");
    for (const ch of "первый") commit({ k: ch, f: "k1_0" });
    actions.length = 0;
    commit({ k: "ok", f: "kok" });
    assert.ok(lastAction("content:request:interaction:list.search@http://veemuse.duckdns.org/msx/plugin.html"),
        "поиск открывает список результатов");
    const found = await request("list.search");
    assert.strictEqual(found.items.length, 1);
    assert.ok(found.items[0].title.indexOf("Первый") >= 0);

    // Клавиатура кода маскируется
    await request("kbd.code");
    commit({ k: "A", f: "k2_0" });
    commit({ k: "b", f: "k3_4" });
    const kv = lastAction("update:content:kv");
    assert.ok(kv.data.text.indexOf("••") >= 0 && kv.data.text.indexOf("Ab") < 0,
        "код маскируется точками");

    // Настройки: плеер по кругу, часы
    const settings = await request("settings");
    const slabels = settings.items.map(i => i.label);
    for (const need of ["Скрыть / показать категории", "Скрытые каналы",
            "Редактировать избранное", "Часы на экране плеера", "Видеоплеер",
            "Обновить плейлист", "Обновить программу передач", "О программе", "Сбросить всё"]) {
        assert.ok(slabels.includes(need), "настройки: " + need);
    }
    commit({ a: "player" });
    assert.strictEqual(JSON.parse(storage["musetv.settings"]).player, "native");
    commit({ a: "player" });
    assert.strictEqual(JSON.parse(storage["musetv.settings"]).player, "ext",
        "на Android третий режим — VLC");
    commit({ a: "player" });
    assert.strictEqual(JSON.parse(storage["musetv.settings"]).player, "hls");
    commit({ a: "clock" });
    assert.strictEqual(JSON.parse(storage["musetv.settings"]).clock, true);
    const list2 = await request("list.all");
    assert.ok(list2.items[0].play.indexOf("clk=tr") >= 0, "часы передаются видеоплагину");

    // Плейлисты: панель плейлиста
    const plsPage = await request("pls");
    assert.ok(plsPage.items.some(i => i.label === "Эфирные"));
    const plMenu = await request("plmenu.efir");
    const pmlabels = plMenu.items.map(i => i.label);
    for (const need of ["Обновить", "Переименовать", "Изменить ссылку", "Удалить"]) {
        assert.ok(pmlabels.includes(need), "меню плейлиста: " + need);
    }

    // Номер избранного: второй канал в избранное, затем задание номера 1
    commit({ a: "fav", i: 2 });
    await sleep(20);
    assert.strictEqual(JSON.parse(storage["musetv.fav.efir"]).length, 2);
    const favEdit = await request("favedit");
    assert.strictEqual(favEdit.items.length, 2);
    await request("kbd.favnum.2");
    commit({ k: "1", f: "n1" });
    commit({ k: "ok", f: "kok" });
    actions.length = 0;
    commit({ a: "favnum", i: 2, n: 1, o: 0 });
    await sleep(20);
    const favOrder = JSON.parse(storage["musetv.fav.efir"]);
    assert.ok(favOrder[0].indexOf("футбол") >= 0, "канал поставлен на №1: " + favOrder.join(","));
    assert.ok(favOrder[1].indexOf("первый") >= 0, "бывший №1 ушёл следующим");

    // Сообщения плеера: keep открывает последний список, bgexit стопит
    actions.length = 0;
    handler.handleData({ message: "keep" });
    assert.ok(actions.some(x => x.a.indexOf("content:request:interaction:list.") === 0),
        "▲ открывает список поверх видео");
    handler.handleData({ message: "bgexit" });
    assert.ok(!lastAction("player:eject"), "уход в фон под списком не стопит видео");
    handler.handleData({ message: "bgexit" });
    assert.ok(lastAction("player:eject"), "обычный уход в фон стопит видео");

    console.log("Симуляция MSX пройдена: меню, список, долгое OK, EPG-панель, клавиатура, настройки.");
    process.exit(0); // таймер EPG в приложении иначе держит node
})().catch(e => { console.error(e); process.exit(1); });
