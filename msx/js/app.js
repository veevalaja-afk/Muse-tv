/******************************************************************************
 * Muse TV 0.1.9 — IPTV-плеер для Media Station X (interaction plugin).
 * Написан с нуля, чистый ES5 для старых браузеров телевизоров.
 * Чистые функции (парсер M3U, ключи каналов, постраничность, поиск, EPG)
 * экспортируются для node-тестов; браузерная часть включается только в MSX.
 ******************************************************************************/
(function () {
    "use strict";

    var VERSION = "0.1.9";
    var PAGE_SIZE = 100;

    /* ============================ Чистые функции ============================ */

    function trim(s) { return String(s == null ? "" : s).replace(/^\s+|\s+$/g, ""); }

    /** Нормализация названия для поиска и сопоставления с EPG. */
    function normName(s) {
        return String(s == null ? "" : s).toLowerCase()
            .replace(/ё/g, "е")
            .replace(/\b(fhd|uhd|hd|sd|hevc|h\.?265|4k)\b/g, " ")
            .replace(/[^a-zа-я0-9+]+/g, "");
    }

    /** Стабильный ключ канала: tvg-id + название. НЕ зависит от URL потока,
        поэтому избранное переживает смену токенов провайдера. */
    function channelKey(ch) {
        return (ch.tvgId ? ch.tvgId + "|" : "") + normName(ch.name);
    }

    function parseAttrs(s) {
        var re = /([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/g, m, out = {};
        while ((m = re.exec(s)) !== null) out[m[1].toLowerCase()] = trim(m[2]);
        return out;
    }

    /**
     * Разбор M3U. Возвращает {name, channels:[{name,url,group,logo,tvgId,
     * catchup,catchupDays,catchupSource}]}. Поддерживаются group-title,
     * tvg-logo, tvg-id, #EXTGRP, catchup-атрибуты, #PLAYLIST (название).
     * Один проход, без квадратичных циклов: 5000 каналов разбираются быстро.
     */
    function parseM3u(text) {
        var lines = String(text || "").split(/\r?\n/), i, line, pending = null,
            group = "", name = "", channels = [];
        for (i = 0; i < lines.length; i++) {
            line = trim(lines[i]);
            if (!line) continue;
            if (line.indexOf("#EXTINF") === 0) {
                var comma = line.lastIndexOf(",");
                var attrs = parseAttrs(comma >= 0 ? line.substring(0, comma) : line);
                pending = {
                    name: comma >= 0 ? trim(line.substring(comma + 1)) : "Без названия",
                    group: attrs["group-title"] || group || "Без категории",
                    logo: attrs["tvg-logo"] || "",
                    tvgId: attrs["tvg-id"] || "",
                    catchup: attrs["catchup"] || "",
                    catchupDays: parseInt(attrs["catchup-days"], 10) || 0,
                    catchupSource: attrs["catchup-source"] || "",
                    url: ""
                };
            } else if (line.indexOf("#EXTGRP:") === 0) {
                group = trim(line.substring(8));
                if (pending && (!pending.group || pending.group === "Без категории")) pending.group = group;
            } else if (line.indexOf("#PLAYLIST:") === 0) {
                name = trim(line.substring(10));
            } else if (line.charAt(0) === "#") {
                continue; // служебные строки пропускаем
            } else if (pending) {
                pending.url = line;
                pending.key = channelKey(pending);
                channels.push(pending);
                pending = null;
            }
        }
        return { name: name, channels: channels };
    }

    /** Категории в порядке появления: [{name, count, indices}]. */
    function groupChannels(channels) {
        var order = [], byName = {}, i, g;
        for (i = 0; i < channels.length; i++) {
            g = channels[i].group || "Без категории";
            if (!byName[g]) { byName[g] = { name: g, count: 0, indices: [] }; order.push(byName[g]); }
            byName[g].count++;
            byName[g].indices.push(i);
        }
        return order;
    }

    /** Страница списка: {items, page, pages, total}. Страница зажимается в диапазон. */
    function paginate(list, page, size) {
        size = size || PAGE_SIZE;
        var pages = Math.max(1, Math.ceil(list.length / size));
        page = Math.min(Math.max(0, page || 0), pages - 1);
        return { items: list.slice(page * size, page * size + size), page: page, pages: pages, total: list.length };
    }

    /** Поиск по подстроке нормализованного названия. Возвращает индексы каналов. */
    function searchChannels(channels, query) {
        var q = normName(query), out = [], i;
        if (!q) return out;
        for (i = 0; i < channels.length; i++) {
            if (normName(channels[i].name).indexOf(q) >= 0) out.push(i);
        }
        return out;
    }

    /** Текущая и следующая передача из списка [[стартМин, длитМин, название], ...]. */
    function nowNext(entries, nowMin) {
        if (!entries || !entries.length) return null;
        var i, e;
        for (i = 0; i < entries.length; i++) {
            e = entries[i];
            if (nowMin >= e[0] && nowMin < e[0] + e[1]) {
                return { cur: e, next: entries[i + 1] || null };
            }
        }
        return null;
    }

    /** Ссылка на архивную запись: подстановка плейсхолдеров catchup-source. */
    function archiveUrl(ch, startUtcSec, durSec) {
        var tpl = ch.catchupSource || "";
        if (tpl) {
            return tpl.replace(/\{utc\}/g, startUtcSec)
                .replace(/\{timestamp\}/g, startUtcSec)
                .replace(/\{start\}/g, startUtcSec)
                .replace(/\{end\}/g, startUtcSec + durSec)
                .replace(/\{duration\}/g, durSec)
                .replace(/\{offset\}/g, Math.max(0, Math.floor(Date.now() / 1000) - startUtcSec));
        }
        var sep = ch.url.indexOf("?") >= 0 ? "&" : "?";
        return ch.url + sep + "utc=" + startUtcSec + "&lutc=" + Math.floor(Date.now() / 1000);
    }

    var Pure = {
        VERSION: VERSION, PAGE_SIZE: PAGE_SIZE, trim: trim, normName: normName,
        channelKey: channelKey, parseM3u: parseM3u, groupChannels: groupChannels,
        paginate: paginate, searchChannels: searchChannels, nowNext: nowNext,
        archiveUrl: archiveUrl
    };
    if (typeof module !== "undefined" && module.exports) module.exports = Pure;

    /* ===================== Плейлист по коду (крипто) =====================
     * Совместимый формат: код -> PBKDF2-HMAC-SHA256(соль "veeiptv-code-v1",
     * 20000 итераций, 32 байта). Первые 16 байт в hex — имя файла
     * codes/<hex>.txt, вторые 16 — ключ. Файл: base64(nonce16 || данные),
     * данные зашифрованы XOR с потоком SHA256(ключ||nonce||номер блока BE).
     * Внутри: "VEE1" + JSON {n: название, u: ссылка, m: копия M3U}.
     * Своя реализация SHA-256: по HTTP в WebView телевизора нет crypto.subtle.
     * ВНИМАНИЕ: репозиторий публичный, короткий код можно перебрать офлайн —
     * используйте длинные случайные коды (12+ символов). См. README. */
    var SHA_K = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
    var SHA_IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

    function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

    /** SHA-256 от массива байтов; st0/pre — для HMAC (уже обработан блок ключа). */
    function sha256(bytes, st0, pre) {
        var st = (st0 || SHA_IV).slice(), w = new Array(64), i, j, p;
        var n = bytes.length, total = n + (pre || 0);
        var len = ((n + 9 + 63) >> 6) << 6;
        for (p = 0; p < len; p += 64) {
            for (i = 0; i < 16; i++) {
                var v = 0;
                for (j = 0; j < 4; j++) {
                    var k = p + i * 4 + j;
                    v = (v << 8) | (k < n ? bytes[k] : (k === n ? 0x80 : 0));
                }
                w[i] = v;
            }
            if (p + 64 === len) { w[14] = Math.floor(total / 0x20000000); w[15] = (total * 8) | 0; }
            for (i = 16; i < 64; i++) {
                var s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
                var s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
                w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
            }
            var a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7];
            for (i = 0; i < 64; i++) {
                var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
                var ch = (e & f) ^ (~e & g);
                var t1 = (h + S1 + ch + SHA_K[i] + w[i]) | 0;
                var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
                var maj = (a & b) ^ (a & c) ^ (b & c);
                var t2 = (S0 + maj) | 0;
                h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
            }
            st[0] = (st[0] + a) | 0; st[1] = (st[1] + b) | 0; st[2] = (st[2] + c) | 0; st[3] = (st[3] + d) | 0;
            st[4] = (st[4] + e) | 0; st[5] = (st[5] + f) | 0; st[6] = (st[6] + g) | 0; st[7] = (st[7] + h) | 0;
        }
        return st;
    }
    function wordsToBytes(st) {
        var out = [], i;
        for (i = 0; i < st.length; i++) {
            out.push((st[i] >>> 24) & 255, (st[i] >>> 16) & 255, (st[i] >>> 8) & 255, st[i] & 255);
        }
        return out;
    }
    function utf8Bytes(s) {
        var u = unescape(encodeURIComponent(s)), out = [], i;
        for (i = 0; i < u.length; i++) out.push(u.charCodeAt(i));
        return out;
    }
    function hmacSha256(key, msg) {
        var k = key.length > 64 ? wordsToBytes(sha256(key)) : key.slice(), i, ip = [], op = [];
        while (k.length < 64) k.push(0);
        for (i = 0; i < 64; i++) { ip.push(k[i] ^ 0x36); op.push(k[i] ^ 0x5c); }
        // Состояния после блока ключа считаем один раз на вызов; для PBKDF2 ниже — своя оптимизация.
        var inner = sha256(ip.concat(msg));
        return sha256(op.concat(wordsToBytes(inner)));
    }
    /** PBKDF2-HMAC-SHA256, один блок (32 байта) — этого достаточно формату. */
    function pbkdf2(passBytes, saltBytes, iter) {
        var u = wordsToBytes(hmacSha256(passBytes, saltBytes.concat([0, 0, 0, 1]))), t = u.slice(), i, j;
        for (i = 1; i < iter; i++) {
            u = wordsToBytes(hmacSha256(passBytes, u));
            for (j = 0; j < 32; j++) t[j] ^= u[j];
        }
        return t;
    }
    function hexOf(bytes) {
        var s = "", i;
        for (i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
        return s;
    }
    /** Код -> {id: имя файла, key: ключ}. На телевизоре занимает около секунды. */
    function deriveCode(code) {
        var dk = pbkdf2(utf8Bytes(code), utf8Bytes("veeiptv-code-v1"), 20000);
        return { id: hexOf(dk.slice(0, 16)), key: dk.slice(16) };
    }
    /** Расшифровать содержимое файла кода. Бросает исключение при неверном ключе. */
    function openCodeData(key, base64Text) {
        var raw = atob(String(base64Text).replace(/\s+/g, "")), nonce = [], i, b, out = [], chunk = [];
        if (raw.length < 17) throw new Error("файл кода повреждён");
        for (i = 0; i < 16; i++) nonce.push(raw.charCodeAt(i));
        var prefix = key.concat(nonce), n = raw.length - 16;
        for (b = 0; b * 32 < n; b++) {
            var ks = wordsToBytes(sha256(prefix.concat([(b >>> 24) & 255, (b >>> 16) & 255, (b >>> 8) & 255, b & 255])));
            for (i = 0; i < 32 && b * 32 + i < n; i++) {
                chunk.push(String.fromCharCode(raw.charCodeAt(16 + b * 32 + i) ^ ks[i]));
            }
            if (chunk.length >= 8192) { out.push(chunk.join("")); chunk = []; }
        }
        out.push(chunk.join(""));
        var plain;
        try { plain = decodeURIComponent(escape(out.join(""))); }
        catch (e) { throw new Error("код не подошёл"); }
        if (plain.substring(0, 4) !== "VEE1") throw new Error("код не подошёл");
        return JSON.parse(plain.substring(4));
    }
    Pure.deriveCode = deriveCode;
    Pure.openCodeData = openCodeData;
    Pure.sha256Hex = function (s) { return hexOf(wordsToBytes(sha256(utf8Bytes(s)))); };
    if (typeof module !== "undefined" && module.exports) module.exports = Pure;
    if (typeof window === "undefined" || typeof TVXInteractionPlugin === "undefined") return;

    /* ============================ Хранилище ============================ */
    var SELF = window.location.href.replace(/#.*$/, "");
    var BASE = SELF.replace(/[^\/]*$/, "");
    var NS = "musetv.";

    var Store = {
        get: function (k, def) {
            try { var v = localStorage.getItem(NS + k); return v == null ? def : JSON.parse(v); }
            catch (e) { return def; }
        },
        set: function (k, v) {
            try { localStorage.setItem(NS + k, JSON.stringify(v)); return true; }
            catch (e) { return false; }
        },
        del: function (k) { try { localStorage.removeItem(NS + k); } catch (e) {} }
    };

    function req(id) { return "request:interaction:" + id + "@" + SELF; }
    function act(action, data) { TVXInteractionPlugin.executeAction(action, data); }
    function info(t) { TVXInteractionPlugin.info(t); }
    function warn(t) { TVXInteractionPlugin.warn(t); }
    function esc(s) { return String(s == null ? "" : s).replace(/[{}]/g, "").replace(/\|/g, "/"); }

    /* ============================ Состояние ============================ */
    var S = {
        playlists: Store.get("playlists", []),
        curId: Store.get("cur", null),
        settings: Store.get("settings", { player: "native", showHidden: false }),
        channels: [],          // каналы текущего плейлиста
        groups: [],
        byKey: {},             // ключ -> индекс канала (карта, без линейных поисков)
        fav: [],               // ключи избранного по порядку (номер = позиция+1)
        favSet: {},
        hidden: {},            // ключ -> true
        hiddenGroups: {},      // название категории -> true
        recent: [],            // ключи недавних, свежие первыми
        loaded: false,
        loading: false,
        loadError: "",
        epgIndex: null,        // {n:{нормНазвание:id}, i:{tvgId:id}}
        epgNow: null,          // {id:[[старт,длит,название],...]}
        listCtx: null,         // {title, indices} — текущий открытый список
        kb: null               // состояние клавиатуры
    };

    function curPlaylist() {
        var i;
        for (i = 0; i < S.playlists.length; i++) if (S.playlists[i].id === S.curId) return S.playlists[i];
        return S.playlists.length ? S.playlists[0] : null;
    }
    function savePlaylists() { Store.set("playlists", S.playlists); }
    function saveSettings() { Store.set("settings", S.settings); }
    function saveUserData() {
        var p = curPlaylist(); if (!p) return;
        Store.set("fav." + p.id, S.fav);
        Store.set("hid." + p.id, S.hidden);
        Store.set("hidg." + p.id, S.hiddenGroups);
        Store.set("rec." + p.id, S.recent);
    }
    function loadUserData() {
        var p = curPlaylist(), i;
        S.fav = p ? Store.get("fav." + p.id, []) : [];
        S.hidden = p ? Store.get("hid." + p.id, {}) : {};
        S.hiddenGroups = p ? Store.get("hidg." + p.id, {}) : {};
        S.recent = p ? Store.get("rec." + p.id, []) : [];
        S.favSet = {};
        for (i = 0; i < S.fav.length; i++) S.favSet[S.fav[i]] = i + 1;
    }

    /* ============================ Сеть ============================ */
    /** GET с одной повторной попыткой и понятными ошибками. */
    function http(url, timeout, cb) {
        var attempt = 0;
        function once() {
            attempt++;
            var done = false, x;
            function fin(err, text) {
                if (done) return; done = true;
                if (err && attempt < 2) { setTimeout(once, 700); return; }
                cb(err, text);
            }
            try {
                x = new XMLHttpRequest();
                x.open("GET", url, true);
                x.timeout = timeout;
                x.onreadystatechange = function () {
                    if (x.readyState !== 4) return;
                    if (x.status >= 200 && x.status < 300) fin(null, x.responseText);
                    else if (x.status === 404) fin("Сервер ответил: файл не найден (404). Проверьте ссылку.");
                    else if (x.status === 403) fin("Сервер запретил доступ (403). Возможно, ссылка устарела.");
                    else if (x.status) fin("Ошибка сервера " + x.status + ". Попробуйте ещё раз позже.");
                    else fin("Нет связи или провайдер запретил чтение плейлиста из браузера. Проверьте интернет и ссылку.");
                };
                x.ontimeout = function () { fin("Сервер не отвечает (тайм-аут). Попробуйте ещё раз."); };
                x.onerror = function () { fin("Нет связи или провайдер запретил чтение плейлиста из браузера. Проверьте интернет и ссылку."); };
                x.send();
            } catch (e) { fin("Не удалось выполнить запрос: " + e.message); }
        }
        once();
    }
    function httpJson(url, timeout, cb) {
        http(url, timeout, function (err, text) {
            if (err) return cb(err);
            try { cb(null, JSON.parse(text)); } catch (e) { cb("Некорректные данные"); }
        });
    }

    /* ===================== Загрузка плейлиста и EPG ===================== */
    function applyPlaylist(text) {
        var parsed = parseM3u(text), i;
        S.channels = parsed.channels;
        S.groups = groupChannels(S.channels);
        S.byKey = {};
        for (i = 0; i < S.channels.length; i++) {
            if (!(S.channels[i].key in S.byKey)) S.byKey[S.channels[i].key] = i;
        }
        S.loaded = true;
        S.loadError = "";
        return parsed;
    }

    /** Старт из кэша сразу, обновление — тихо в фоне. Старый кэш при неудачной
        записи нового НЕ удаляем (можно остаться вообще без копии). */
    function loadPlaylist(force, cb) {
        var p = curPlaylist();
        if (!p) { S.loaded = false; S.channels = []; S.groups = []; if (cb) cb("Плейлист не добавлен"); return; }
        loadUserData();
        var cached = Store.get("raw." + p.id, null);
        if (cached && !force && !S.loaded) {
            try { applyPlaylist(cached); } catch (e) { /* кэш битый — ждём сеть */ }
        }
        if (S.loading) { if (cb) cb(null); return; }
        S.loading = true;
        http(p.url, 20000, function (err, text) {
            S.loading = false;
            if (err || !/#EXTINF/i.test(text || "")) {
                var msg = err || "По этой ссылке не плейлист M3U.";
                if (!S.loaded) S.loadError = msg;
                else if (force) warn("Не удалось обновить плейлист: " + msg);
                if (cb) cb(S.loaded ? null : msg);
                return;
            }
            if (!Store.set("raw." + p.id, text)) {
                // Не влезло в localStorage: работаем из памяти, старый кэш не трогаем.
                if (force) warn("Плейлист большой и не помещается в память телевизора — кэш не обновлён, но каналы загружены.");
            }
            var wasLoaded = S.loaded;
            applyPlaylist(text);
            if (force || !wasLoaded) info("Плейлист «" + p.name + "»: каналов — " + S.channels.length);
            if (cb) cb(null);
        });
    }

    /** EPG — опционально и неблокирующе: меню и списки его не ждут.
        Сначала /epg/ своего хоста, при отсутствии — EPG существующего
        приложения (veeiptv.duckdns.org). Нет файлов — молча без программы. */
    function loadEpg() {
        var roots = [BASE + "../epg/", "http://veeiptv.duckdns.org/epg/"];
        function load(file, apply) {
            (function tryRoot(n) {
                if (n >= roots.length) return;
                httpJson(roots[n] + file, 12000, function (err, d) {
                    if (!err && d && apply(d)) return;
                    tryRoot(n + 1);
                });
            })(0);
        }
        load("index.json", function (d) { S.epgIndex = d; return true; });
        load("now.json", function (d) {
            if (!d.d) return false;
            S.epgNow = d.d;
            return true;
        });
    }
    function epgFor(ch) {
        if (!S.epgIndex || !S.epgNow) return null;
        var id = null;
        if (ch.tvgId && S.epgIndex.i && S.epgIndex.i[ch.tvgId]) id = S.epgIndex.i[ch.tvgId];
        else if (S.epgIndex.n) id = S.epgIndex.n[normName(ch.name)] || null;
        if (!id || !S.epgNow[id]) return null;
        return nowNext(S.epgNow[id], Math.floor(Date.now() / 60000));
    }
    function fmtTime(minEpoch) {
        var d = new Date(minEpoch * 60000);
        var h = d.getHours(), m = d.getMinutes();
        return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m;
    }

    /* ============================ Экраны ============================ */
    function visibleIndices(indices) {
        if (S.settings.showHidden) return indices;
        var out = [], i, ch;
        for (i = 0; i < indices.length; i++) {
            ch = S.channels[indices[i]];
            if (!S.hidden[ch.key] && !S.hiddenGroups[ch.group]) out.push(indices[i]);
        }
        return out;
    }
    function allIndices() {
        var out = [], i;
        for (i = 0; i < S.channels.length; i++) out.push(i);
        return visibleIndices(out);
    }
    function favIndices() {
        var out = [], i, idx;
        for (i = 0; i < S.fav.length; i++) {
            idx = S.byKey[S.fav[i]];
            if (idx != null) out.push(idx);
        }
        return out;
    }
    function recentIndices() {
        var out = [], i, idx;
        for (i = 0; i < S.recent.length; i++) {
            idx = S.byKey[S.recent[i]];
            if (idx != null) out.push(idx);
        }
        return out;
    }

    function channelItem(idx, number) {
        var ch = S.channels[idx], epg = epgFor(ch);
        var label = (number ? number + ". " : "") + (S.favSet[ch.key] ? "★ " : "") + ch.name;
        var sub = "";
        if (epg && epg.cur) {
            sub = fmtTime(epg.cur[0]) + " " + epg.cur[2];
            if (epg.next) sub += "  →  " + fmtTime(epg.next[0]) + " " + epg.next[2];
        } else sub = ch.group;
        var item = {
            label: esc(label),
            extensionLabel: esc(sub),
            icon: "live-tv",
            action: "interaction:commit",
            data: { a: "play", idx: idx },
            "button:yellow:icon": "more-vert",
            "button:yellow:action": "panel:" + req("chan:" + idx)
        };
        if (ch.logo) item.image = ch.logo;
        return item;
    }

    /** Постраничный список каналов: в MSX уходит не больше PAGE_SIZE пунктов. */
    function channelListPage(title, indices, page, numbered) {
        S.listCtx = { title: title, indices: indices.slice() };
        var pg = paginate(indices, page), items = [], i;
        if (pg.page > 0) items.push({ icon: "arrow-upward", label: "← Предыдущая страница (" + pg.page + " из " + pg.pages + ")",
            action: "content:" + req("listpage:" + (pg.page - 1)) });
        for (i = 0; i < pg.items.length; i++) {
            var num = numbered ? (pg.page * PAGE_SIZE + i + 1) : 0;
            items.push(channelItem(pg.items[i], num));
        }
        if (pg.page < pg.pages - 1) items.push({ icon: "arrow-downward", label: "Следующая страница → (" + (pg.page + 2) + " из " + pg.pages + ")",
            action: "content:" + req("listpage:" + (pg.page + 1)) });
        if (!items.length) items.push({ icon: "info", label: "Здесь пока пусто" });
        return {
            type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" },
            headline: esc(title) + " · " + pg.total + (pg.pages > 1 ? " · стр. " + (pg.page + 1) + "/" + pg.pages : "") + " · жёлтая кнопка — меню канала",
            items: items
        };
    }

    function messagePage(headline, text, retryId) {
        var items = [{ icon: "info", label: esc(text) }];
        if (retryId) items.push({ icon: "refresh", label: "Попробовать ещё раз", action: "content:" + req(retryId) });
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: esc(headline), items: items };
    }

    function menuData() {
        var p = curPlaylist();
        var menu = [
            { icon: "star", label: "Избранное", data: req("fav") },
            { icon: "history", label: "Недавние", data: req("recent") },
            { icon: "live-tv", label: "Все каналы", data: req("all") },
            { icon: "category", label: "Категории", data: req("cats") },
            { icon: "search", label: "Поиск", data: req("kbd:search") },
            { icon: "playlist-play", label: "Плейлисты", data: req("pls") },
            { icon: "settings", label: "Настройки", data: req("settings") },
            { icon: "info", label: "О программе", data: req("about") }
        ];
        return {
            name: "Muse TV", version: VERSION,
            headline: "Muse TV" + (p ? " · " + esc(p.name) : " · добавьте плейлист в разделе «Плейлисты»"),
            menu: menu
        };
    }

    function categoriesPage() {
        var items = [], i, g, cnt;
        for (i = 0; i < S.groups.length; i++) {
            g = S.groups[i];
            if (!S.settings.showHidden && S.hiddenGroups[g.name]) continue;
            cnt = visibleIndices(g.indices).length;
            items.push({
                icon: "folder", label: esc(g.name), extensionLabel: cnt + " каналов",
                action: "content:" + req("cat:" + encodeURIComponent(g.name) + ":0"),
                "button:yellow:icon": "visibility-off",
                "button:yellow:action": "panel:" + req("catmenu:" + encodeURIComponent(g.name))
            });
        }
        if (!items.length) items.push({ icon: "info", label: "Категорий нет" });
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: "Категории · жёлтая кнопка — скрыть категорию", items: items };
    }

    function playlistsPage() {
        var items = [], i, p, cur = curPlaylist();
        for (i = 0; i < S.playlists.length; i++) {
            p = S.playlists[i];
            items.push({
                icon: cur && p.id === cur.id ? "check-circle" : "playlist-play",
                label: esc(p.name),
                extensionLabel: cur && p.id === cur.id ? "текущий" : "",
                action: "interaction:commit", data: { a: "plselect", id: p.id },
                "button:yellow:icon": "more-vert",
                "button:yellow:action": "panel:" + req("plmenu:" + p.id)
            });
        }
        items.push({ icon: "add", label: "Добавить по ссылке", action: "content:" + req("kbd:add") });
        items.push({ icon: "vpn-key", label: "Добавить по коду", action: "content:" + req("kbd:code") });
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: "Плейлисты · жёлтая кнопка — меню плейлиста", items: items };
    }

    function settingsPage() {
        var playerName = S.settings.player === "hls" ? "HLS-плагин (hls.js)" : "Встроенный плеер MSX";
        return {
            type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: "Настройки",
            items: [
                { icon: "play-circle-filled", label: "Плеер", extensionLabel: playerName, action: "content:" + req("setplayer") },
                { icon: "visibility", label: "Показывать скрытые каналы и категории",
                  extensionLabel: S.settings.showHidden ? "да" : "нет",
                  action: "interaction:commit", data: { a: "togglehidden" } },
                { icon: "refresh", label: "Обновить текущий плейлист", action: "interaction:commit", data: { a: "plreload" } },
                { icon: "delete", label: "Сбросить всё (плейлисты, избранное, настройки)", action: "content:" + req("resetconfirm") }
            ]
        };
    }
    function playerSettingsPage() {
        function row(val, label, sub) {
            return { icon: S.settings.player === val ? "check-circle" : "radio-button-unchecked",
                label: label, extensionLabel: sub, action: "interaction:commit", data: { a: "setplayer", v: val } };
        }
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: "Плеер", items: [
            row("native", "Встроенный плеер MSX", "аппаратный декодер телевизора"),
            row("hls", "HLS-плагин (hls.js)", "если встроенный не открывает потоки провайдера")
        ]};
    }
    function aboutPage() {
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: "Muse TV " + VERSION, items: [
            { icon: "info", label: "IPTV-плеер для Media Station X: плейлисты по ссылке и по коду, категории, поиск, избранное, недавние, программа передач (если есть на сервере)." },
            { icon: "info", label: "OK — смотреть канал. Стрелки ◄ ► в плеере — соседние каналы. Жёлтая кнопка в списке — меню канала: избранное, скрыть, архив." },
            { icon: "info", label: "Избранное привязано к названию канала, а не к ссылке, поэтому не теряется при обновлении плейлиста." }
        ]};
    }

    /* ============================ Клавиатура ============================ */
    var KB_LAYOUTS = {
        en: ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm"],
        ru: ["1234567890", "йцукенгшщзхъ", "фывапролджэ", "ячсмитьбю"],
        sym: [":/.-_~?&=%", "+#@!$*()[]", ";,'\"<>|\\^`"]
    };
    function kbTitle() {
        if (!S.kb) return "";
        return { add: "Новый плейлист: ссылка M3U", code: "Код плейлиста (регистр важен)",
                 rename: "Название плейлиста", search: "Поиск канала" }[S.kb.mode] || "";
    }
    function keyboardPage() {
        var kb = S.kb, rows = KB_LAYOUTS[kb.layout], items = [], r, c, ch;
        items.push({ id: "kv", type: "space", layout: "0,0,12,1", color: "msx-black-soft",
            text: "{col:msx-white}" + esc(kb.value) + "{col}{txt:msx-white-soft:▏}" });
        for (r = 0; r < rows.length; r++) {
            for (c = 0; c < rows[r].length; c++) {
                ch = rows[r].charAt(c);
                if (kb.upper) ch = ch.toUpperCase();
                items.push({ id: "k" + r + "_" + c, type: "button", layout: c + "," + (r + 1) + ",1,1",
                    label: esc(ch), action: "interaction:commit", data: { a: "key", k: ch } });
            }
        }
        function ctl(id, layout, icon, label, a, k) {
            items.push({ id: id, type: "button", layout: layout, icon: icon || null, label: label || null,
                action: "interaction:commit", data: { a: a, k: k } });
        }
        ctl("kupper", "0,5,1,1", kb.upper ? "keyboard-capslock" : "keyboard-arrow-up", "", "kbupper");
        ctl("klang", "1,5,2,1", "", kb.layout === "ru" ? "EN" : "РУС", "kblayout");
        ctl("ksym", "3,5,1,1", "", "#+=", "kbsym");
        ctl("kspace", "4,5,3,1", "space-bar", "", "key", " ");
        ctl("kback", "7,5,1,1", "backspace", "", "kbback");
        ctl("kclear", "8,5,2,1", "", "Очистить", "kbclear");
        ctl("kdone", "10,5,2,1", "", "Готово", "kbdone");
        if (items[1]) items[1].focus = true;
        return { type: "pages", headline: kbTitle(), cache: false, reuse: false, restore: false,
            pages: [{ items: items }] };
    }
    function openKeyboard(mode, initial, layout) {
        S.kb = { mode: mode, value: initial || "", layout: layout || "en", upper: false, plId: null };
        return keyboardPage();
    }
    function refreshKeyboard() {
        if (S.kb) act("update:content:kv", { text: "{col:msx-white}" + esc(S.kb.value) + "{col}{txt:msx-white-soft:▏}" });
    }
    function refreshKeyboardFull() { act("content:data", keyboardPage()); }

    /* ============================ Действия ============================ */
    function playAction(ch, urlOverride) {
        var url = urlOverride || ch.url;
        if (S.settings.player === "hls") {
            return "video:plugin:" + BASE + "video.html?url=" + encodeURIComponent(url);
        }
        return "video:" + url;
    }
    function rememberRecent(ch) {
        var i = S.recent.indexOf(ch.key);
        if (i >= 0) S.recent.splice(i, 1);
        S.recent.unshift(ch.key);
        if (S.recent.length > 20) S.recent.length = 20;
        saveUserData();
    }
    /** Играть канал с соседями по текущему списку (страница целиком, до 100). */
    function playChannel(idx) {
        var ch = S.channels[idx];
        if (!ch) return;
        rememberRecent(ch);
        var indices = (S.listCtx && S.listCtx.indices.indexOf(idx) >= 0) ? S.listCtx.indices : [idx];
        var pos = indices.indexOf(idx);
        var pageStart = Math.floor(pos / PAGE_SIZE) * PAGE_SIZE;
        var slice = indices.slice(pageStart, pageStart + PAGE_SIZE);
        var items = [], i, c;
        for (i = 0; i < slice.length; i++) {
            c = S.channels[slice[i]];
            items.push({ title: esc(c.name), playerLabel: esc(c.name), action: playAction(c) });
        }
        act("playlist:data", { items: items, index: pos - pageStart, startIndex: pos - pageStart });
    }
    function toggleFav(idx) {
        var ch = S.channels[idx], i;
        if (!ch) return;
        i = S.fav.indexOf(ch.key);
        if (i >= 0) { S.fav.splice(i, 1); info("Убрано из избранного: " + ch.name); }
        else { S.fav.push(ch.key); info("В избранном №" + S.fav.length + ": " + ch.name); }
        S.favSet = {};
        for (i = 0; i < S.fav.length; i++) S.favSet[S.fav[i]] = i + 1;
        saveUserData();
    }
    function moveFav(idx, dir) {
        var ch = S.channels[idx], i = S.fav.indexOf(ch.key), j = i + dir, t;
        if (i < 0 || j < 0 || j >= S.fav.length) return;
        t = S.fav[i]; S.fav[i] = S.fav[j]; S.fav[j] = t;
        S.favSet = {};
        for (i = 0; i < S.fav.length; i++) S.favSet[S.fav[i]] = i + 1;
        saveUserData();
        act("content:data", channelListPage("Избранное", favIndices(), 0, true));
    }

    function channelPanel(idx) {
        var ch = S.channels[idx], items = [], epg = epgFor(ch);
        if (!ch) return messagePage("Канал", "Канал не найден");
        items.push({ icon: "play-arrow", label: "Смотреть", action: "interaction:commit", data: { a: "play", idx: idx } });
        items.push({ icon: "star", label: S.favSet[ch.key] ? "Убрать из избранного" : "В избранное",
                     action: "interaction:commit", data: { a: "fav", idx: idx } });
        if (S.favSet[ch.key]) {
            items.push({ icon: "arrow-upward", label: "В избранном выше", action: "interaction:commit", data: { a: "favup", idx: idx } });
            items.push({ icon: "arrow-downward", label: "В избранном ниже", action: "interaction:commit", data: { a: "favdown", idx: idx } });
        }
        items.push({ icon: S.hidden[ch.key] ? "visibility" : "visibility-off",
                     label: S.hidden[ch.key] ? "Показать канал" : "Скрыть канал",
                     action: "interaction:commit", data: { a: "hide", idx: idx } });
        if (ch.catchup || ch.catchupSource) {
            var offsets = [1, 3, 6, 12, 24], i;
            for (i = 0; i < offsets.length; i++) {
                if (ch.catchupDays && offsets[i] > ch.catchupDays * 24) continue;
                items.push({ icon: "history", label: "Архив: " + offsets[i] + " ч назад",
                             action: "interaction:commit", data: { a: "archive", idx: idx, hours: offsets[i] } });
            }
        }
        if (epg && epg.cur) {
            items.push({ icon: "schedule", label: "Сейчас: " + fmtTime(epg.cur[0]) + " " + esc(epg.cur[2]) });
            if (epg.next) items.push({ icon: "schedule", label: "Далее: " + fmtTime(epg.next[0]) + " " + esc(epg.next[2]) });
        }
        items.push({ icon: "folder", label: "Категория: " + esc(ch.group) });
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: esc(ch.name), items: items };
    }

    function addPlaylist(name, url, m3uCopy) {
        var id = "pl" + new Date().getTime().toString(36);
        S.playlists.push({ id: id, name: name || "Плейлист", url: url });
        S.curId = id;
        Store.set("cur", id);
        savePlaylists();
        if (m3uCopy) Store.set("raw." + id, m3uCopy);
        S.loaded = false; S.channels = []; S.groups = [];
        loadUserData();
        if (m3uCopy) { try { applyPlaylist(m3uCopy); } catch (e) {} }
        loadPlaylist(false, null);
        act("menu:data", menuData());
        act("content:data", messagePage("Плейлист добавлен", "«" + (name || "Плейлист") + "» — теперь текущий. Каналы в разделах меню слева."));
    }

    function addByUrl(url) {
        url = trim(url);
        if (!/^https?:\/\/\S+\.\S+/i.test(url)) { warn("Ссылка должна начинаться с http:// или https://"); return; }
        info("Загрузка плейлиста…");
        http(url, 20000, function (err, text) {
            if (err || !/#EXTINF/i.test(text || "")) {
                warn("Не удалось загрузить плейлист: " + (err || "по ссылке не M3U"));
                return;
            }
            var parsed = parseM3u(text);
            addPlaylist(parsed.name || "Плейлист", url, text);
        });
    }

    /** Добавление по коду: сначала свой msx/codes/, затем msx/codes/
        существующего приложения — чтобы старые коды продолжали работать. */
    function addByCode(code) {
        code = trim(code);
        if (!code) { warn("Введите код"); return; }
        info("Проверка кода…");
        setTimeout(function () {
            var k;
            try { k = deriveCode(code); } catch (e) { warn("Не удалось проверить код"); return; }
            var urls = [BASE + "codes/" + k.id + ".txt",
                "http://veeiptv.duckdns.org/msx/codes/" + k.id + ".txt"];
            (function tryNext(n) {
                if (n >= urls.length) { warn("Код не найден. Проверьте код и регистр букв."); return; }
                http(urls[n] + "?t=" + new Date().getTime(), 15000, function (err, text) {
                    if (err) { tryNext(n + 1); return; }
                    var data;
                    try { data = openCodeData(k.key, text); }
                    catch (e) { warn("Код не подошёл или файл повреждён."); return; }
                    if (!data.u && !data.m) { warn("В файле кода нет плейлиста."); return; }
                    addPlaylist(data.n || "Плейлист по коду", data.u || "", data.m || null);
                });
            })(0);
        }, 50);
    }

    function handleCommit(d) {
        if (!d || !d.a) return;
        var kb = S.kb;
        switch (d.a) {
            case "play": playChannel(d.idx); break;
            case "fav": toggleFav(d.idx); act("close"); break;
            case "favup": moveFav(d.idx, -1); break;
            case "favdown": moveFav(d.idx, 1); break;
            case "hide": {
                var ch = S.channels[d.idx];
                if (ch) {
                    if (S.hidden[ch.key]) delete S.hidden[ch.key]; else S.hidden[ch.key] = true;
                    saveUserData();
                    info(S.hidden[ch.key] ? "Канал скрыт: " + ch.name : "Канал снова виден: " + ch.name);
                }
                act("close");
                break;
            }
            case "archive": {
                var c2 = S.channels[d.idx];
                if (c2) {
                    var start = Math.floor(Date.now() / 1000) - d.hours * 3600;
                    rememberRecent(c2);
                    act(playAction(c2, archiveUrl(c2, start, 3600)));
                }
                break;
            }
            case "plselect":
                S.curId = d.id; Store.set("cur", d.id);
                S.loaded = false; S.channels = []; S.groups = [];
                loadPlaylist(false, null);
                act("menu:data", menuData());
                act("content:data", playlistsPage());
                break;
            case "plreload":
                loadPlaylist(true, function () { act("content:data", settingsPage()); });
                break;
            case "pldelete": {
                var i;
                for (i = S.playlists.length - 1; i >= 0; i--) {
                    if (S.playlists[i].id === d.id) S.playlists.splice(i, 1);
                }
                Store.del("raw." + d.id); Store.del("fav." + d.id);
                Store.del("hid." + d.id); Store.del("hidg." + d.id); Store.del("rec." + d.id);
                if (S.curId === d.id) {
                    S.curId = S.playlists.length ? S.playlists[0].id : null;
                    Store.set("cur", S.curId);
                    S.loaded = false; S.channels = []; S.groups = [];
                    loadPlaylist(false, null);
                }
                savePlaylists();
                act("menu:data", menuData());
                act("content:data", playlistsPage());
                break;
            }
            case "hidecat":
                if (S.hiddenGroups[d.name]) delete S.hiddenGroups[d.name];
                else S.hiddenGroups[d.name] = true;
                saveUserData();
                act("close");
                act("content:data", categoriesPage());
                break;
            case "togglehidden":
                S.settings.showHidden = !S.settings.showHidden;
                saveSettings();
                act("content:data", settingsPage());
                break;
            case "setplayer":
                S.settings.player = d.v; saveSettings();
                act("content:data", settingsPage());
                break;
            case "resetall":
                try {
                    var keys = [], i2;
                    for (i2 = 0; i2 < localStorage.length; i2++) {
                        var kk = localStorage.key(i2);
                        if (kk && kk.indexOf(NS) === 0) keys.push(kk);
                    }
                    for (i2 = 0; i2 < keys.length; i2++) localStorage.removeItem(keys[i2]);
                } catch (e) {}
                S.playlists = []; S.curId = null; S.channels = []; S.groups = []; S.loaded = false;
                S.settings = { player: "native", showHidden: false };
                loadUserData();
                act("menu:data", menuData());
                act("content:data", messagePage("Сброшено", "Все данные Muse TV удалены с телевизора."));
                break;
            case "key": if (kb) { kb.value += d.k; refreshKeyboard(); } break;
            case "kbback": if (kb) { kb.value = kb.value.slice(0, -1); refreshKeyboard(); } break;
            case "kbclear": if (kb) { kb.value = ""; refreshKeyboard(); } break;
            case "kbupper": if (kb) { kb.upper = !kb.upper; refreshKeyboardFull(); } break;
            case "kblayout": if (kb) { kb.layout = kb.layout === "ru" ? "en" : "ru"; refreshKeyboardFull(); } break;
            case "kbsym": if (kb) { kb.layout = kb.layout === "sym" ? "en" : "sym"; refreshKeyboardFull(); } break;
            case "kbdone": {
                if (!kb) break;
                var mode = kb.mode, value = kb.value, plId = kb.plId;
                S.kb = null;
                if (mode === "add") addByUrl(value);
                else if (mode === "code") addByCode(value);
                else if (mode === "search") {
                    var found = visibleIndices(searchChannels(S.channels, value));
                    act("content:data", channelListPage("Поиск: " + value, found, 0, false));
                } else if (mode === "rename") {
                    var i3;
                    for (i3 = 0; i3 < S.playlists.length; i3++) {
                        if (S.playlists[i3].id === plId && trim(value)) S.playlists[i3].name = trim(value);
                    }
                    savePlaylists();
                    act("menu:data", menuData());
                    act("content:data", playlistsPage());
                }
                break;
            }
        }
    }

    /* ============================ Обработчик MSX ============================ */
    function needChannels(cb, makePage) {
        if (!curPlaylist()) {
            cb({ type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: "Нет плейлиста · добавьте первый", items: [
                { icon: "vpn-key", label: "Добавить плейлист по коду", action: "content:" + req("kbd:code") },
                { icon: "add", label: "Добавить плейлист по ссылке", action: "content:" + req("kbd:add") }
            ] });
            return;
        }
        if (S.loaded) { cb(makePage()); return; }
        loadPlaylist(false, function (err) {
            if (S.loaded) cb(makePage());
            else cb(messagePage("Плейлист не загрузился", S.loadError || err || "Неизвестная ошибка", "all"));
        });
    }

    function Handler() {
        this.init = function () {};
        this.ready = function () {
            // Меню не ждёт ни плейлист, ни EPG: всё грузится параллельно в фоне.
            loadPlaylist(false, null);
            loadEpg();
        };
        this.handleEvent = function () {};
        this.handleData = function (data) { handleCommit(data && data.data ? data.data : data); };
        this.handleRequest = function (dataId, data, callback) {
            dataId = String(dataId).replace(/^kbd\./, "kbd:"); // старые кэшированные экраны
            var parts = dataId.split(":");
            var head = parts[0];
            if (dataId === "start") { callback(menuData()); return; }
            if (head === "fav") return needChannels(callback, function () {
                return channelListPage("Избранное", favIndices(), 0, true);
            });
            if (head === "recent") return needChannels(callback, function () {
                return channelListPage("Недавние", recentIndices(), 0, false);
            });
            if (head === "all") return needChannels(callback, function () {
                return channelListPage("Все каналы", allIndices(), 0, true);
            });
            if (head === "listpage") {
                var page = parseInt(parts[1], 10) || 0;
                if (S.listCtx) {
                    var numbered = S.listCtx.title === "Все каналы" || S.listCtx.title === "Избранное";
                    callback(channelListPage(S.listCtx.title, S.listCtx.indices, page, numbered));
                } else callback(messagePage("Список", "Список устарел, откройте раздел заново."));
                return;
            }
            if (head === "cats") return needChannels(callback, categoriesPage);
            if (head === "cat") {
                var gname = decodeURIComponent(parts.slice(1, -1).join(":"));
                var gpage = parseInt(parts[parts.length - 1], 10) || 0;
                return needChannels(callback, function () {
                    var i, indices = [];
                    for (i = 0; i < S.groups.length; i++) {
                        if (S.groups[i].name === gname) indices = visibleIndices(S.groups[i].indices);
                    }
                    return channelListPage(gname, indices, gpage, false);
                });
            }
            if (head === "catmenu") {
                var cn = decodeURIComponent(parts.slice(1).join(":"));
                callback({ type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: esc(cn), items: [
                    { icon: S.hiddenGroups[cn] ? "visibility" : "visibility-off",
                      label: S.hiddenGroups[cn] ? "Показать категорию" : "Скрыть категорию",
                      action: "interaction:commit", data: { a: "hidecat", name: cn } }
                ]});
                return;
            }
            if (head === "chan") { callback(channelPanel(parseInt(parts[1], 10))); return; }
            if (head === "pls") { callback(playlistsPage()); return; }
            if (head === "plmenu") {
                var pid = parts[1], pl = null, i;
                for (i = 0; i < S.playlists.length; i++) if (S.playlists[i].id === pid) pl = S.playlists[i];
                callback({ type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: pl ? esc(pl.name) : "Плейлист", items: [
                    { icon: "check-circle", label: "Сделать текущим", action: "interaction:commit", data: { a: "plselect", id: pid } },
                    { icon: "edit", label: "Переименовать", action: "content:" + req("kbd:rename:" + pid) },
                    { icon: "refresh", label: "Обновить", action: "interaction:commit", data: { a: "plreload" } },
                    { icon: "delete", label: "Удалить", action: "interaction:commit", data: { a: "pldelete", id: pid } }
                ]});
                return;
            }
            if (head === "settings") { callback(settingsPage()); return; }
            if (head === "setplayer") { callback(playerSettingsPage()); return; }
            if (head === "about") { callback(aboutPage()); return; }
            if (head === "resetconfirm") {
                callback({ type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: "Сбросить всё?", items: [
                    { icon: "warning", label: "Будут удалены плейлисты, избранное, скрытые каналы и настройки на этом телевизоре." },
                    { icon: "delete", label: "Да, сбросить", action: "interaction:commit", data: { a: "resetall" } },
                    { icon: "arrow-back", label: "Отмена", action: "content:" + req("settings") }
                ]});
                return;
            }
            if (head === "kbd") {
                var mode = parts[1];
                if (mode === "add") { callback(openKeyboard("add", "http://", "en")); return; }
                if (mode === "code") { callback(openKeyboard("code", "", "en")); return; }
                if (mode === "search") {
                    return needChannels(callback, function () { return openKeyboard("search", "", "ru"); });
                }
                if (mode === "rename") {
                    var rid = parts[2], rpl = null, j;
                    for (j = 0; j < S.playlists.length; j++) if (S.playlists[j].id === rid) rpl = S.playlists[j];
                    var page2 = openKeyboard("rename", rpl ? rpl.name : "", "ru");
                    S.kb.plId = rid;
                    callback(page2);
                    return;
                }
            }
            callback(messagePage("Muse TV", "Неизвестный экран: " + dataId));
        };
        this.onError = function (message) { warn("Ошибка: " + message); };
    }

    TVXPluginTools.onReady(function () {
        TVXInteractionPlugin.setupHandler(new Handler());
        TVXInteractionPlugin.init();
    });
})();
