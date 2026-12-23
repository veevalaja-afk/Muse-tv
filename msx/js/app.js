/******************************************************************************
 * IPTV Player для Media Station X
 * Плагин взаимодействия (interaction plugin): строит меню, списки каналов,
 * программу передач и клавиатуру; MSX их показывает и проигрывает видео.
 * Только ES5 — так работает на старых браузерах телевизоров.
 ******************************************************************************/
(function () {
    "use strict";

    var VERSION = "0.23.1";
    var BASE = window.location.href.replace(/[?#].*$/, "").replace(/[^\/]*$/, "");
    var SELF = window.location.href.replace(/[?#].*$/, ""); // plugin.html (или тестовая копия)
    // Адрес, с которым MSX загрузил плагин (стартовый — с «?v=…»). Все запросы шлём на него же: другой адрес
    // MSX считает другим плагином и загружает заново — тот забывает, что открыт телегид, меню ▲ и т.п.
    var ME = window.location.href.replace(/#.*$/, "");
    /* Оформление как в Android-версии: тёмно-синий фон, карточки #262E42, акцент красный. */
    // ?v= — MSX запоминает картинки (в 0.4.0–0.6.0 они были битыми), с версией в адресе берёт заново.
    var IMGV = "?v=" + VERSION;
    var BG = BASE + "img/bg.png" + IMGV;
    var C = { card: "#262E42", logo: "#1B2233", panel: "rgba(22,29,46,0.92)", bar: "#DDE2EE", barBack: "#4A5470", accent: "#E53935" };
    var NO_IMG = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"; // прозрачная картинка
    var EPG = "https://veeiptv.duckdns.org/epg/";
    // Хранилище настроек плейлистов (Firebase Realtime Database, без «/» на конце); пусто — выключено.
    var SYNC_URL = "https://iptv-settings-default-rtdb.europe-west1.firebasedatabase.app";
    var CLOCK = "{ico:access-time} {now:time:hh:mm}";
    var DAY = 1440; // минут в сутках

    function req(id) { return "request:interaction:" + id + "@" + ME; }
    function act(action, data) { TVXInteractionPlugin.executeAction(action, data); }
    function info(t) { TVXInteractionPlugin.info(t); }
    function warn(t) { TVXInteractionPlugin.warn(t); }
    function ok(t) { TVXInteractionPlugin.success(t); }
    /** Фигурные скобки в MSX — служебные: убираем их из названий. */
    function esc(s) { return String(s == null ? "" : s).replace(/[{}]/g, "").replace(/\|/g, "/"); }
    /**
     * Действие воспроизведения. По умолчанию — плагин hls.js от MSX: встроенный плеер
     * Android-приставок HLS-потоки провайдеров не открывает. В настройках можно вернуть встроенный.
     */
    // Свой видеоплагин рядом с этой страницей: hls.js 1.7 (HEVC/AC-3 в TS) + запасной встроенный плеер ТВ.
    var HLS_PLUGIN = window.location.href.replace(/[?#].*$/, "").replace(/[^\/]*$/, "") + "video.html?url=";
    /** Внешний плеер (VLC и т. п.) запускается только на Android: там MSX умеет system:tvx:launch. */
    var ANDROID = /Android/i.test(navigator.userAgent);
    var PLAYERS = ANDROID ? ["hls", "native", "ext"] : ["hls", "native"];
    var PLAYER_NAMES = { hls: "HLS.js", native: "встроенный", ext: "внешний (VLC)" };
    function playerMode() {
        var m = Store.get("player", "hls");
        return PLAYERS.indexOf(m) < 0 ? "hls" : m;
    }
    function extLaunch(it, url) {
        it.action = "system:tvx:launch:org.videolan.vlc"; // без пакета Android показывает выбор плеера
        // Просим сразу экран видео VLC (MSX 0.1.168 component игнорирует и открывает StartActivity —
        // VLC тогда может показать просьбу о доступе к файлам, но поток всё равно запускает).
        it.data = { uri: url, type: "video/*", component: { "package": "org.videolan.vlc", "class": "org.videolan.vlc.gui.video.VideoPlayerActivity" } };
        return it;
    }
    /** Часы поверх видео (рисует наш видеоплагин, т.е. только с плеером HLS.js). */
    var CLOCK_POS = ["tl", "tr", "bl", "br"];
    var CLOCK_NAMES = { tl: "слева вверху", tr: "справа вверху", bl: "слева внизу", br: "справа внизу" };
    function clockOn() { return Store.get("clock", false) === true; }
    function clockPos() { var p = Store.get("clockpos", "tr"); return CLOCK_POS.indexOf(p) < 0 ? "tr" : p; }
    function clockParam() { return clockOn() ? "&clk=" + clockPos() : ""; }
    /**
     * Управление «телефон»: MSX не отдаёт плагинам касания, на любой тап и свайп поверх видео он показывает
     * свою панель. Поэтому на телефоне панель не прячем, а «Список» (▲) и «Программу» (▼) даём её кнопками.
     * Пока не выбрано в настройках — определяем сами: мобильный браузер, сенсорный экран, маленький экран.
     */
    function touchMode() {
        var v = Store.get("touch", null), scr = window.screen || {};
        if (v === true || v === false) return v;
        return /Mobile/i.test(navigator.userAgent) && navigator.maxTouchPoints > 0 && Math.min(scr.width, scr.height) <= 500;
    }
    /** Панель плеера на телефоне: вместо «Скрыть канал» (он есть и в программе канала) — список каналов. */
    function touchButtons(p) {
        if (!touchMode()) return;
        p["button:speed:icon"] = "list";
        p["button:speed:action"] = "interaction:commit:message:keep";
        p["control:timeout"] = "6"; // пальцем до кнопок дольше, чем пультом
    }
    /** Записывает в пункт действие воспроизведения выбранным плеером. */
    function setPlay(it, url, ch, tl) {
        var m = playerMode();
        if (m === "ext" || (ch && isExt(ch))) return extLaunch(it, url);
        var web = [url], nat = [], i, all;
        if (m === "hls" && ch && url === ch.u) {
            // Эфир: линии, которые браузер не загрузит (нет CORS), — встроенному плееру MSX.
            all = [url].concat(ch.x || []); web = [];
            for (i = 0; i < all.length; i++) (webBlocked(all[i]) ? nat : web).push(all[i]);
        }
        if (m !== "hls" || !web.length) { it.action = "video:" + (web.length ? url : nat[0]); return it; }
        it.action = "video:plugin:" + HLS_PLUGIN + encodeURIComponent(web[0]) + clockParam() + keysParam(tl) + (tl ? seekParam(ch, tl) : "") +
            // Запасные линии: видеоплагин переключается на них сам; последняя — встроенным плеером MSX.
            (web.length > 1 ? "&alt=" + encodeURIComponent(web.slice(1).join(" ")) : "") +
            (nat.length ? "&nat=" + encodeURIComponent(nat[0]) : "");
        return it;
    }
    /** RuTube и НТВ отдают поток только своим сайтам: hls.js в браузере его не загрузит, встроенный плеер MSX — да. */
    function webBlocked(u) { return /^https?:\/\/([^\/]*\.)?(rutube|ntv)\.ru\//i.test(u); }
    /** Можно ли перематывать: канал с архивом и наш видеоплагин (он перезапускает поток с нужного момента). */
    function canSeek(ch) { return ch && ch.a > 0 && playerMode() === "hls" && !isExt(ch); }
    /**
     * Перемотка в видеоплагине: шкала от ts до te (минуты). live=1 — сейчас эфир.
     * Плагину передаём, как строить ссылку на архив (u/ct/cs), — сам перезапускает поток с utc=… .
     */
    /** Кнопки пульта в нашем видеоплагине: ◄► — соседние каналы (в записи — перемотка), ▲ — список, ▼ — программа, цифры — номер канала. */
    /** app — адрес плагина: по нему видеоплагин сам запрашивает программу передач (▼) и показывает её поверх видео. */
    function keysParam(tl) { return "&keys=1" + (touchMode() ? "&touch=1" : "") + (tl && !tl.live ? "&arc=1" : "") + "&app=" + encodeURIComponent(ME); }
    function seekParam(ch, tl) {
        if (!canSeek(ch)) return "";
        var ts = Math.max(tl.ts, oldest(ch));
        return "&tl=1&ts=" + ts * 60 + "&te=" + tl.te * 60 + (tl.live ? "&live=1" : "") + (tl.start ? "&tb=" + tl.start : "") +
            "&lu=" + encodeURIComponent(ch.u) + (ch.ct ? "&ct=" + encodeURIComponent(ch.ct) : "") + (ch.cs ? "&cs=" + encodeURIComponent(ch.cs) : "");
    }
    /** ⏪ ⏩ — шаг 1 минута (у MSX по умолчанию ~10 секунд). Нажатия подряд складываются, поток перезапускается один раз. */
    function seekButtons(p) {
        p["button:rewind:icon"] = "fast-rewind"; p["button:rewind:action"] = "player:seek:-60";
        p["button:forward:icon"] = "fast-forward"; p["button:forward:action"] = "player:seek:+60";
    }
    /** Шкала эфира: текущая передача (без программы — последний час). */
    function liveLine(ch) {
        var nn = nowNext(ch), t = nowMin();
        return nn.cur ? { ts: nn.cur[0], te: nn.cur[0] + nn.cur[1], live: 1 } : { ts: t - 60, te: t, live: 1 };
    }

    /* ------------------------------ Хранилище ------------------------------ */
    /**
     * Отдельное приложение «Эфир ТВ» (msx/efir.html, стартовый адрес veeiptv.duckdns.org/efir):
     * один встроенный плейлист бесплатных эфирных каналов, без ввода и списка плейлистов,
     * своё хранилище (избранное и настройки не смешиваются с IPTV Player).
     */
    var EFIR_APP = /\/efir\.html$/.test(SELF);
    var APP_NAME = EFIR_APP ? "Эфир ТВ" : "Muse TV";
    var NS = EFIR_APP ? "efir." : "iptv.";
    var Store = {
        get: function (k, def) {
            try { var v = localStorage.getItem(NS + k); return v == null ? def : JSON.parse(v); } catch (e) { return def; }
        },
        set: function (k, v) {
            try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch (e) { return false; }
            Sync.touch(k);
            return true;
        },
        del: function (k) { try { localStorage.removeItem(NS + k); } catch (e) { } }
    };

    // Замеры скорости (0.7–0.9) убраны: стереть их записи, если остались.
    Store.del("perf");
    try { localStorage.removeItem("perf.video"); } catch (e) { }

    function playlists() { return EFIR_APP ? [EFIR] : Store.get("playlists", []); }
    function savePlaylists(list) { if (!EFIR_APP) Store.set("playlists", list); }
    function currentId() {
        var list = playlists(), id = Store.get("cur", null), i;
        for (i = 0; i < list.length; i++) if (list[i].id === id) return id;
        return list.length ? list[0].id : null;
    }
    function playlistById(id) {
        var list = playlists(), i;
        for (i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
        return null;
    }
    function per(key) { return key + "." + currentId(); }
    /** Плейлист «Эфирные» (открытые трансляции: каналы RuTV + ETV/ETV2/ETV+) — с этого же сайта. */
    var EFIR = { id: "efir", name: "Эфирные", url: "https://veeiptv.duckdns.org/efir/efir.m3u" };
    /** Раньше «Эфирные» сами добавлялись в IPTV Player; теперь это отдельное приложение — убираем их оттуда (один раз). */
    function dropOldEfir() {
        var list, i;
        if (EFIR_APP || Store.get("efir.moved", false)) return;
        Store.set("efir.moved", true);
        if (!Store.get("efir.added", false)) return;
        list = playlists();
        for (i = list.length - 1; i >= 0; i--) if (list[i].id === EFIR.id) list.splice(i, 1);
        savePlaylists(list);
        Store.del("raw." + EFIR.id);
        if (Store.get("cur", null) === EFIR.id) Store.del("cur");
    }

    /* ------------------------- Плейлист по коду ---------------------------
     * Код (с учётом регистра) → PBKDF2-SHA256(соль "veeiptv-code-v1", 20000) → 32 байта:
     * 16 — имя файла msx/codes/<hex>.txt, 16 — ключ. Файл = base64(nonce16 || данные XOR
     * SHA256(ключ||nonce||номер блока)), внутри "VEE1" + JSON {n: название, u: ссылка, m: копия M3U}.
     * Создаётся tools/addcode.py. Всё на чистом JS: по http:// в WebView нет crypto.subtle. */
    var Code = (function () {
        var K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
            0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
            0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
            0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
            0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
            0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
            0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
            0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
        var IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
        var W = new Array(64);
        /** Один блок SHA-256: st (8 слов) меняется, w — 16 слов блока. */
        function block(st, w) {
            var a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7], i, t1, t2, x, y;
            for (i = 0; i < 16; i++) W[i] = w[i] | 0;
            for (i = 16; i < 64; i++) {
                x = W[i - 15]; y = W[i - 2];
                W[i] = (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) + W[i - 16] +
                    (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)) + W[i - 7] | 0;
            }
            for (i = 0; i < 64; i++) {
                t1 = h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + W[i] | 0;
                t2 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c)) | 0;
                h = g; g = f; f = e; e = d + t1 | 0; d = c; c = b; b = a; a = t1 + t2 | 0;
            }
            st[0] = st[0] + a | 0; st[1] = st[1] + b | 0; st[2] = st[2] + c | 0; st[3] = st[3] + d | 0;
            st[4] = st[4] + e | 0; st[5] = st[5] + f | 0; st[6] = st[6] + g | 0; st[7] = st[7] + h | 0;
        }
        /** SHA-256 от байтов (массив чисел 0..255), начиная с состояния st0 (уже обработано pre байт). */
        function sha(bytes, st0, pre) {
            var st = (st0 || IV).slice(), n = bytes.length, total = n + (pre || 0), len = ((n + 9 + 63) >> 6) << 6,
                w = new Array(16), i, j, p, v;
            for (p = 0; p < len; p += 64) {
                for (j = 0; j < 16; j++) {
                    v = 0;
                    for (i = 0; i < 4; i++) {
                        var k = p + j * 4 + i, byte = k < n ? bytes[k] : k === n ? 0x80 : 0;
                        v = (v << 8) | byte;
                    }
                    w[j] = v;
                }
                if (p + 64 === len) { w[14] = Math.floor(total / 0x20000000); w[15] = (total * 8) | 0; }
                block(st, w);
            }
            return st;
        }
        function wordsToBytes(st) {
            var out = [], i;
            for (i = 0; i < st.length; i++) out.push((st[i] >>> 24) & 255, (st[i] >>> 16) & 255, (st[i] >>> 8) & 255, st[i] & 255);
            return out;
        }
        function strBytes(s) { var b = [], i; s = unescape(encodeURIComponent(s)); for (i = 0; i < s.length; i++) b.push(s.charCodeAt(i)); return b; }
        /** PBKDF2-HMAC-SHA256, один блок (32 байта). Внутренний цикл — прямо на словах, без лишних массивов. */
        function pbkdf2(pass, salt, iter) {
            var key = pass.length > 64 ? wordsToBytes(sha(pass)) : pass, ip = [], op = [], i, j, u, t, inner, outer, wb = new Array(16);
            for (i = 0; i < 64; i++) { ip.push((key[i] || 0) ^ 0x36); op.push((key[i] || 0) ^ 0x5c); }
            inner = IV.slice(); block(inner, bw(ip)); outer = IV.slice(); block(outer, bw(op)); // состояние после блока ключа
            u = sha(wordsToBytes(sha(salt.concat([0, 0, 0, 1]), inner, 64)), outer, 64);
            t = u.slice();
            for (i = 1; i < iter; i++) {
                for (j = 0; j < 8; j++) wb[j] = u[j];
                wb[8] = 0x80000000; wb[9] = wb[10] = wb[11] = wb[12] = wb[13] = wb[14] = 0; wb[15] = 768;
                var s1 = inner.slice(); block(s1, wb);
                for (j = 0; j < 8; j++) wb[j] = s1[j];
                var s2 = outer.slice(); block(s2, wb);
                u = s2;
                for (j = 0; j < 8; j++) t[j] ^= u[j];
            }
            return wordsToBytes(t);
        }
        function bw(b) { var w = [], i; for (i = 0; i < 16; i++) w.push((b[i * 4] << 24) | (b[i * 4 + 1] << 16) | (b[i * 4 + 2] << 8) | b[i * 4 + 3]); return w; }
        function hex(b) { var s = "", i; for (i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16); return s; }
        function random16() {
            var r = [], i, a;
            try { a = new Uint8Array(16); window.crypto.getRandomValues(a); for (i = 0; i < 16; i++) r.push(a[i]); return r; } catch (e) { }
            return wordsToBytes(sha(strBytes(new Date().getTime() + "|" + Math.random() + "|" + Math.random() + "|" + Math.random()))).slice(0, 16);
        }
        return {
            /** Код → {id: имя файла, key: ключ} (~20000 повторов: на телевизоре около секунды). */
            derive: function (code, salt) {
                var dk = pbkdf2(strBytes(code), strBytes(salt || "veeiptv-code-v1"), 20000);
                return { id: hex(dk.slice(0, 16)), key: dk.slice(16) };
            },
            /** Расшифровать содержимое файла; не тот ключ — исключение. */
            open: function (key, text) {
                var raw = atob(text.replace(/\s+/g, "")), nonce = [], pre = key.slice(), out = [], i, b, ks, n, chunk = [];
                for (i = 0; i < 16; i++) nonce.push(raw.charCodeAt(i));
                pre = pre.concat(nonce);
                n = raw.length - 16;
                for (b = 0; b * 32 < n; b++) {
                    ks = wordsToBytes(sha(pre.concat([(b >>> 24) & 255, (b >>> 16) & 255, (b >>> 8) & 255, b & 255])));
                    for (i = 0; i < 32 && b * 32 + i < n; i++) chunk.push(String.fromCharCode(raw.charCodeAt(16 + b * 32 + i) ^ ks[i]));
                    if (chunk.length >= 8192) { out.push(chunk.join("")); chunk = []; }
                }
                out.push(chunk.join(""));
                var plain = decodeURIComponent(escape(out.join("")));
                if (plain.substring(0, 4) !== "VEE1") throw new Error("код не подошёл");
                return JSON.parse(plain.substring(4));
            },
            /** Обратное к open: объект → base64. */
            seal: function (key, obj) {
                var plain = unescape(encodeURIComponent("VEE1" + JSON.stringify(obj))), n = plain.length, nonce = random16(),
                    pre = key.concat(nonce), out = [], i, b, ks;
                for (i = 0; i < 16; i++) out.push(String.fromCharCode(nonce[i]));
                for (b = 0; b * 32 < n; b++) {
                    ks = wordsToBytes(sha(pre.concat([(b >>> 24) & 255, (b >>> 16) & 255, (b >>> 8) & 255, b & 255])));
                    for (i = 0; i < 32 && b * 32 + i < n; i++) out.push(String.fromCharCode(plain.charCodeAt(b * 32 + i) ^ ks[i]));
                }
                return btoa(out.join(""));
            }
        };
    })();

    /* -------------------------------- Сеть -------------------------------- */
    var NO_LINK = "нет связи с сервером";
    function http(url, timeout, cb, put) {
        var done = false, x;
        function fin(err, text) { if (!done) { done = true; cb(err, text); } }
        try {
            x = new XMLHttpRequest();
            x.open(put == null ? "GET" : "PUT", url, true);
            x.timeout = timeout;
            x.onreadystatechange = function () {
                if (x.readyState === 4) {
                    if (x.status >= 200 && x.status < 300) fin(null, x.responseText);
                    else fin(x.status ? "ошибка сервера " + x.status : NO_LINK);
                }
            };
            x.ontimeout = function () { fin("сервер не отвечает"); };
            x.send(put == null ? null : put);
        } catch (e) { fin(e.message); }
    }
    /**
     * Плейлист по ссылке. Некоторые провайдеры по http:// присылают Access-Control-Allow-Origin дважды —
     * браузер такой ответ отбрасывает («нет связи с сервером»), а по https:// всё в порядке. Список тот же,
     * только ссылки каналов с https:// — возвращаем http://, иначе собьются избранное и скрытые каналы.
     */
    function httpM3u(url, cb) {
        http(url, 40000, function (err, text) {
            if (err !== NO_LINK || !/^http:\/\//i.test(url)) return cb(err, text);
            http(url.replace(/^http:/i, "https:"), 40000, function (err2, t2) {
                if (err2 || !/#EXTINF/i.test(t2 || "")) return cb(err);
                cb(null, t2.replace(/^(\s*)https:\/\//gmi, "$1http://"));
            });
        });
    }
    function httpJson(url, timeout, cb) {
        http(url, timeout, function (err, text) {
            if (err) return cb(err);
            var d;
            try { d = JSON.parse(text); } catch (e) { return cb("неверные данные"); }
            cb(null, d);
        });
    }

    /* ---------------- Настройки плейлиста на всех устройствах --------------
     * Избранное (порядок = номера), папки избранного, скрытые категории и каналы хранятся ещё и в SYNC_URL.
     * Ссылка плейлиста → PBKDF2 (соль "veeiptv-sync-v1") → имя записи и ключ шифра, поэтому вход
     * по ссылке и по коду (в нём та же ссылка) находит одни и те же настройки, а хранилище видит
     * только шифр. Перед записью всегда читаем и сливаем: syncbase.<id> — что было общим в прошлый раз,
     * по нему видно, что изменили здесь, а что — на другом устройстве. */
    var Sync = (function () {
        var KEYS = ["fav", "favg", "hg", "hc"], running = false, quiet = false, timers = {}, pulled = {}, st = {};
        function on() { return !!SYNC_URL && !EFIR_APP; }
        function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
        function isMap(k) { return k === "favg"; }
        /** Только наши поля правильного вида: чужие или битые данные не должны ломать плеер. */
        function clean(d) {
            var r = {}, i, k, v;
            for (i = 0; i < KEYS.length; i++) {
                k = KEYS[i]; v = d && d[k];
                r[k] = isMap(k) ? (v && typeof v === "object" && !(v instanceof Array) ? v : {}) : (v instanceof Array ? v : []);
            }
            return r;
        }
        function local(id) {
            var r = {}, i;
            for (i = 0; i < KEYS.length; i++) r[KEYS[i]] = Store.get(KEYS[i] + "." + id, null);
            return clean(r);
        }
        function same(a, b) {
            var k;
            if (a instanceof Array) return JSON.stringify(a) === JSON.stringify(b);
            for (k in a) if (has(a, k) && a[k] !== b[k]) return false;
            for (k in b) if (has(b, k) && !has(a, k)) return false;
            return true;
        }
        function sameAll(a, b) { for (var i = 0; i < KEYS.length; i++) if (!same(a[KEYS[i]], b[KEYS[i]])) return false; return true; }
        function setOf(l) { var r = {}, i; for (i = 0; i < l.length; i++) r[l[i]] = 1; return r; }
        function mergeList(base, loc, rem) {
            var out, sb, sl, sr, i;
            if (base && same(loc, base)) return rem;
            if (base && same(rem, base)) return loc;
            sl = setOf(loc); sr = setOf(rem); out = [];
            if (!base) { // первая встреча: порядок общий, здешние добавки — в конец
                out = rem.slice();
                for (i = 0; i < loc.length; i++) if (!has(sr, loc[i])) out.push(loc[i]);
                return out;
            }
            sb = setOf(base);
            for (i = 0; i < loc.length; i++) if (has(sr, loc[i]) || !has(sb, loc[i])) out.push(loc[i]);
            for (i = 0; i < rem.length; i++) if (!has(sl, rem[i]) && !has(sb, rem[i])) out.push(rem[i]);
            return out;
        }
        function mergeMap(base, loc, rem) {
            var out = {}, all = {}, k, src;
            for (k in loc) if (has(loc, k)) all[k] = 1;
            for (k in rem) if (has(rem, k)) all[k] = 1;
            for (k in all) {
                if (!base) src = has(rem, k) ? rem : loc;
                else src = has(loc, k) === has(base, k) && loc[k] === base[k] ? rem : loc;
                if (has(src, k)) out[k] = src[k];
            }
            return out;
        }
        function merge(base, loc, rem) {
            var r = {}, i, k;
            for (i = 0; i < KEYS.length; i++) { k = KEYS[i]; r[k] = (isMap(k) ? mergeMap : mergeList)(base && base[k], loc[k], rem[k]); }
            return r;
        }
        /** Ключ считается около секунды — один раз на ссылку. */
        function secret(pl) {
            var s = Store.get("synckey." + pl.id, null);
            if (!s || s.u !== pl.url) { s = Code.derive(pl.url, "veeiptv-sync-v1"); s.u = pl.url; Store.set("synckey." + pl.id, s); }
            return s;
        }
        function later(id, ms) {
            clearTimeout(timers[id]);
            timers[id] = setTimeout(function () { var pl = playlistById(id); if (pl) run(pl, refresh(id)); }, ms);
        }
        function refresh(id) { return function (err, changed) { if (changed && id === currentId()) replaceMenu(); }; }
        /** Забрать общие настройки, слить со здешними и записать. cb(ошибка, изменились ли здешние). */
        function run(pl, cb) {
            var s;
            if (!on()) return cb(null, false);
            if (running) return setTimeout(function () { run(pl, cb); }, 300);
            running = true;
            function fin(err, changed) {
                running = false;
                st[pl.id] = { err: err, at: new Date() };
                if (err && playlistById(pl.id)) later(pl.id, 120000);
                cb(err, !!changed);
            }
            try { s = secret(pl); } catch (e) { return fin(e.message); }
            http(SYNC_URL + "/s/" + s.id + ".json", 8000, function (err, text) {
                var rem = null, loc, base, res, changed, i, k, good = true;
                if (err) return fin(err);
                try { text = JSON.parse(text); if (text !== null) rem = clean(Code.open(s.key, text)); } catch (e) { return fin("настройки не прочитались"); }
                if (!playlistById(pl.id)) return fin(null); // плейлист тем временем удалили
                loc = local(pl.id);
                if (!rem && sameAll(loc, clean(null))) return fin(null);
                base = Store.get("syncbase." + pl.id, null);
                base = rem && base && base.id === s.id ? clean(base.d) : null;
                res = rem ? merge(base, loc, rem) : loc;
                changed = !sameAll(res, loc);
                if (changed) {
                    quiet = true;
                    for (i = 0; i < KEYS.length; i++) { k = KEYS[i]; if (!same(res[k], loc[k])) good = Store.set(k + "." + pl.id, res[k]) && good; }
                    quiet = false;
                    if (!good) return fin("нет места в памяти телевизора");
                }
                if (rem) Store.set("syncbase." + pl.id, { id: s.id, d: rem });
                if (rem && sameAll(res, rem)) return fin(null, changed);
                http(SYNC_URL + "/s/" + s.id + ".json", 15000, function (err2) {
                    if (!err2) Store.set("syncbase." + pl.id, { id: s.id, d: res });
                    fin(err2, changed);
                }, JSON.stringify(Code.seal(s.key, res)));
            });
        }
        return {
            on: on, run: run,
            /** Store.set сообщает о каждой записи: поменялось избранное или скрытое — через 3 с отправить. */
            touch: function (k) {
                var m = quiet || !on() ? null : /^(?:fav|favg|hg|hc)\.(.+)$/.exec(k);
                if (m) later(m[1], 3000);
            },
            /** Меню открыто: не чаще раза в минуту проверить, не изменилось ли что на другом устройстве. */
            pull: function () {
                var id = currentId(), t = new Date().getTime();
                if (!on() || !id || t - (pulled[id] || 0) < 60000) return;
                pulled[id] = t;
                later(id, 800);
            },
            forget: function (id) { clearTimeout(timers[id]); Store.del("synckey." + id); Store.del("syncbase." + id); },
            label: function () {
                var s = st[currentId()], m;
                if (!s) return "";
                if (s.err) return "не сохранено";
                m = s.at.getMinutes();
                return "сохранено в " + s.at.getHours() + ":" + (m < 10 ? "0" : "") + m;
            }
        };
    })();

    /* ---------------------------- Разбор M3U ------------------------------ */
    var ATTR = /([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/g;
    function attrs(s) {
        var m, r = {};
        ATTR.lastIndex = 0;
        while ((m = ATTR.exec(s)) !== null) r[m[1].toLowerCase()] = m[2].replace(/^\s+|\s+$/g, "");
        return r;
    }
    function titleComma(line) {
        var q = false, i, c;
        for (i = 0; i < line.length; i++) {
            c = line.charAt(i);
            if (c === '"') q = !q; else if (c === "," && !q) return i;
        }
        return -1;
    }
    function parseM3u(text) {
        var lines = text.replace(/^﻿/, "").split(/\r?\n/), out = [], groups = [], seen = {};
        var head = {}, a = {}, title = null, grp = null, alt = [], i, line, c, url, name, g, days, v;
        function attr(k) { var x = a[k] != null && a[k] !== "" ? a[k] : head[k]; return x != null && x !== "" ? x : null; }
        for (i = 0; i < lines.length; i++) {
            line = lines[i].replace(/^\s+|\s+$/g, "");
            if (!line) continue;
            if (/^#EXTM3U/i.test(line)) { head = attrs(line); continue; }
            if (/^#EXTINF/i.test(line)) {
                c = titleComma(line);
                a = attrs(c >= 0 ? line.substring(0, c) : line);
                title = c >= 0 ? line.substring(c + 1).replace(/^\s+|\s+$/g, "") : "";
                continue;
            }
            if (/^#EXTGRP:/i.test(line)) { grp = line.substring(8).replace(/^\s+|\s+$/g, "") || null; continue; }
            // #X-ALT:<ссылка> — запасная линия канала (плейлист «Эфирные»).
            if (/^#X-ALT:/i.test(line)) { if (line.length > 7) alt.push(line.substring(7).replace(/^\s+|\s+$/g, "")); continue; }
            if (line.charAt(0) === "#") continue;
            url = line.split("|")[0].replace(/^\s+|\s+$/g, "");
            if (url) {
                name = title || a["tvg-name"] || url.replace(/^.*\//, "");
                g = a["group-title"] || grp || "Без группы";
                v = attr("catchup-days") || attr("tvg-rec") || attr("timeshift");
                days = v ? Math.max(0, Math.min(60, parseInt(v, 10) || 0)) : (attr("catchup") || attr("catchup-source") ? 7 : 0);
                if (!seen.hasOwnProperty(g)) { seen[g] = groups.length; groups.push(g); }
                out.push({
                    n: name, u: url, g: seen[g], l: a["tvg-logo"] || null, t: a["tvg-id"] || null,
                    a: days, ct: (attr("catchup") || "").toLowerCase() || null, cs: attr("catchup-source"),
                    x: alt.length ? alt : null
                });
            }
            a = {}; title = null; grp = null; alt = [];
        }
        return { channels: out, groups: groups };
    }

    /* ----------------------- Плейлист (загрузка, кэш) ---------------------- */
    var PL = null; // { id, channels, groups }
    var refreshed = {};

    /**
     * Избранное и скрытое хранятся ссылками каналов. Провайдер может сменить сервер или ключ в ссылках:
     * http://сервер/iptv/КЛЮЧ/НОМЕР/index.m3u8 — тогда узнаём канал по НОМЕРУ (если он в плейлисте один).
     */
    function linkId(u) {
        var m = /^https?:\/\/[^\/]+\/(?:[^?]*\/)?(\d+)(\.\w+|\/[^\/?]+)(?:\?|$)/i.exec(u);
        return m ? m[1] + m[2] : null;
    }
    function indexLinks(p) {
        var i, u, k;
        p.byUrl = {}; p.byId = {};
        for (i = 0; i < p.channels.length; i++) {
            u = p.channels[i].u; k = linkId(u);
            if (p.byUrl[u] == null) p.byUrl[u] = i;
            if (k) p.byId[k] = p.byId[k] == null || p.channels[p.byId[k]].u === u ? i : -1;
        }
    }
    /** Сохранённая ссылка → нынешняя ссылка того же канала (не нашли — как была). */
    function nowLink(u) {
        var k, i;
        if (!PL || PL.byUrl[u] != null) return u;
        k = linkId(u); i = k ? PL.byId[k] : null;
        return i != null && i >= 0 ? PL.channels[i].u : u;
    }
    /** Список ссылок из хранилища (fav, hc, ext) — нынешними ссылками, без повторов. */
    function links(key) {
        var l = Store.get(per(key), []), r = [], seen = {}, i, u;
        for (i = 0; i < l.length; i++) { u = nowLink(l[i]); if (!seen[u]) { seen[u] = 1; r.push(u); } }
        return r;
    }

    function setPlaylist(id, text) {
        var p = parseM3u(text);
        p.id = id;
        indexLinks(p);
        PL = p;
        Epg.bind();
        return p;
    }
    function loadPlaylist(force, cb) {
        var id = currentId(), meta = playlistById(id), cached;
        if (!meta) { PL = null; return cb(null); }
        if (PL && PL.id === id && !force) return cb(null);
        cached = force ? null : Store.get("raw." + id, null);
        if (cached) {
            setPlaylist(id, cached);
            cb(null);
            if (!refreshed[id]) { refreshed[id] = true; download(meta, true); }
            return;
        }
        download(meta, false, cb);
    }
    /** Свежая копия плейлиста. В фоне — без сообщений, сохраняется к следующему запуску. */
    function download(meta, background, cb) {
        httpM3u(meta.url, function (err, text) {
            if (err || !/#EXTINF/i.test(text || "")) {
                if (!background) cb(err || "это не плейлист M3U");
                return;
            }
            Store.set("raw." + meta.id, text); // не влез — остаётся прежняя копия
            if (background) return;
            if (meta.id === currentId()) setPlaylist(meta.id, text); // пока грузился, могли переключить плейлист
            cb(null);
        });
    }

    /* ------------------------- Избранное и скрытое ------------------------- */
    function favs() { return links("fav"); }
    function isFav(ch) { return favs().indexOf(ch.u) >= 0; }
    /** Каналы, которые всегда открываются в VLC (например, HEVC: в HLS.js у них нет картинки). */
    function isExt(ch) { return ANDROID && links("ext").indexOf(ch.u) >= 0; }
    /**
     * Папки избранного. Канал лежит в своей категории плейлиста; в «Редактировать избранное» её можно
     * сменить — тогда в per("favg") запоминается { ссылка: название категории }.
     */
    function favGroupMap() { var m = Store.get(per("favg"), {}), r = {}, u; for (u in m) if (m.hasOwnProperty(u)) r[nowLink(u)] = m[u]; return r; }
    function favFolder(i, map) {
        var g = (map || favGroupMap())[PL.channels[i].u], k = g == null ? -1 : PL.groups.indexOf(g);
        return k >= 0 ? k : PL.channels[i].g;
    }
    /**
     * Избранное текущего плейлиста по порядку: индексы каналов (номер в избранном = позиция + 1).
     * Порядок — по папкам (как категории в плейлисте), внутри папки — как сохранено.
     */
    function favIds() {
        var fl = favs(), map = favGroupMap(), r = [], i, x;
        for (i = 0; i < fl.length; i++) { x = indexByUrl(fl[i]); if (x >= 0) r.push({ i: x, f: favFolder(x, map), k: i }); }
        // Пока избранных мало (без папок) — порядок как сохранён, иначе — по папкам.
        if (r.length > FAV_FLAT) r.sort(function (a, b) { return a.f - b.f || a.k - b.k; });
        for (i = 0; i < r.length; i++) r[i] = r[i].i;
        return r;
    }
    /** Сохранить избранное в порядке ids (каналы, которых нет в плейлисте, — в конце). */
    function favStore(ids) {
        var fl = favs(), out = [], k;
        for (k = 0; k < ids.length; k++) out.push(PL.channels[ids[k]].u);
        for (k = 0; k < fl.length; k++) if (indexByUrl(fl[k]) < 0) out.push(fl[k]);
        Store.set(per("fav"), out);
    }
    /** Папки избранного по порядку: [{ g: категория, ids: каналы, from: номер первого канала }]. */
    function favFolders() {
        var ids = favIds(), map = favGroupMap(), r = [], k, f, last = null;
        for (k = 0; k < ids.length; k++) {
            f = favFolder(ids[k], map);
            if (!last || last.g !== f) { last = { g: f, ids: [], from: k + 1 }; r.push(last); }
            last.ids.push(ids[k]);
        }
        return r;
    }
    /** Папки показываем, если избранных больше FAV_FLAT и они из разных категорий; иначе — один список. */
    var FAV_FLAT = 10;
    var FAV_ALL = -2; // папка «Все каналы»: всё избранное одним списком
    function favUseFolders(ff) { var n = 0, k; for (k = 0; k < ff.length; k++) n += ff[k].ids.length; return ff.length > 1 && n > FAV_FLAT; }
    function favFolderOf(ff, i) { for (var k = 0; k < ff.length; k++) if (ff[k].ids.indexOf(i) >= 0) return ff[k]; return null; }
    /**
     * Ставит канал i на номер n в избранном. Если номер занят каналом other — other встаёт сразу
     * следующим (№ n+1), остальные сдвигаются, сохраняя порядок. Каналы, которых нет в плейлисте, — в конце.
     */
    function favSetNumber(i, n, other) {
        var ids = favIds(), rest = [], fl = favs(), u = PL.channels[i].u, k, order;
        for (k = 0; k < ids.length; k++) if (ids[k] !== i && ids[k] !== other) rest.push(ids[k]);
        order = [i]; if (other != null && other >= 0 && other !== i) order.push(other);
        n = Math.max(1, Math.min(n, rest.length + 1));
        rest.splice.apply(rest, [n - 1, 0].concat(order));
        favStore(rest);
        return favIds().indexOf(i) + 1; // папки держат канал в своей папке — номер мог сдвинуться
    }
    function hiddenGroups() { return Store.get(per("hg"), []); }
    function hiddenChannels() { return links("hc"); }
    function groupHidden(gi) { return hiddenGroups().indexOf(PL.groups[gi]) >= 0; }
    function visible() {
        var hg = hiddenGroups(), hc = hiddenChannels(), r = [], i, ch;
        for (i = 0; i < PL.channels.length; i++) {
            ch = PL.channels[i];
            if (hg.indexOf(PL.groups[ch.g]) < 0 && hc.indexOf(ch.u) < 0) r.push(i);
        }
        return r;
    }
    function indexByUrl(u) {
        var i = PL.byUrl[u];
        return i == null ? -1 : i;
    }
    function toggleList(key, value) {
        var l = key === "hg" ? hiddenGroups() : links(key), p = l.indexOf(value), map;
        if (p >= 0) l.splice(p, 1); else l.push(value);
        Store.set(per(key), l);
        // Убрали из избранного — забыть и выбранную для него папку.
        if (key === "fav" && p >= 0) { map = favGroupMap(); if (map[value] != null) { delete map[value]; Store.set(per("favg"), map); } }
        return p < 0;
    }

    /* ---------------------- Программа передач (EPG) ----------------------- */
    var QUALITY = { fhd: 1, uhd: 1, hd: 1, sd: 1, "4k": 1, "8k": 1, hevc: 1, h265: 1, orig: 1, original: 1 };
    var JUNK = /[\s!-*,-\/:-@\[-`{-~ -¿ -⁯←-⯿　-〿]+/;
    /** «Первый канал FHD» → «первыйканал». Должно совпадать с norm() в tools/epg.py. */
    function norm(name) {
        var s = String(name || "").toLowerCase().replace(/ё/g, "е"), parts, r = "", i, p;
        s = s.replace(/\((\+\d{1,2})\)/g, "$1").replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
        parts = s.split(JUNK);
        for (i = 0; i < parts.length; i++) {
            p = parts[i];
            if (p && !QUALITY[p] && !/^\d+fps$/.test(p)) r += p;
        }
        return r;
    }

    var Epg = {
        index: null, now: null, nowAt: 0, full: {}, fullOrder: [], loading: false, waiters: [],
        /** Загрузка индекса и «сейчас/далее» (раз в 2 часа). */
        ensure: function (cb) {
            var self = this, age = new Date().getTime() - this.nowAt;
            if (this.index && this.now && age < 2 * 3600000) return cb();
            this.waiters.push(cb);
            if (this.loading) return;
            this.loading = true;
            function done() {
                var w = self.waiters; self.waiters = []; self.loading = false;
                self.bind();
                for (var i = 0; i < w.length; i++) w[i]();
            }
            function loadNow() {
                httpJson(EPG + "now.json", 30000, function (err, d) {
                    if (!err && d && d.d) { self.now = d.d; self.nowAt = new Date().getTime(); }
                    done();
                });
            }
            if (this.index) loadNow();
            else httpJson(EPG + "index.json", 30000, function (err, d) {
                if (!err && d && d.n) self.index = d;
                loadNow();
            });
        },
        /** Сопоставление каналов плейлиста с программой: tvg-id, название, «Канал +2». */
        bind: function () {
            var ix = this.index, i, ch, k, m;
            if (!ix || !PL || PL.bound === ix) return;
            for (i = 0; i < PL.channels.length; i++) {
                ch = PL.channels[i];
                ch.e = null; ch.sh = 0;
                if (ch.t && ix.i[ch.t.toLowerCase()]) { ch.e = ix.i[ch.t.toLowerCase()]; continue; }
                k = norm(ch.n);
                if (ix.n[k]) { ch.e = ix.n[k]; continue; }
                m = /^(.+?)\+(\d{1,2})$/.exec(k);
                if (m && ix.n[m[1]]) { ch.e = ix.n[m[1]]; ch.sh = parseInt(m[2], 10) * 60; }
            }
            PL.bound = ix;
        },
        logo: function (ch) {
            if (ch.l) return ch.l;
            var ix = this.index;
            return ch.e && ix && ix.ic[ch.e] ? ix.ip + ix.ic[ch.e] : null;
        },
        /** Передачи «сейчас/далее» из короткого файла: [начало, длительность, название]. */
        brief: function (ch) {
            var l = ch.e && this.now ? this.now[ch.e] : null;
            return l ? shift(l, ch.sh) : null;
        },
        /** Полная программа канала (с описаниями) — по запросу. */
        loadFull: function (ch, cb) {
            var self = this, id = ch.e;
            if (!id) return cb(null);
            if (this.full[id]) return cb(shift(this.full[id], ch.sh));
            httpJson(EPG + "c/" + encodeURIComponent(id) + ".json", 30000, function (err, d) {
                if (err || !d) return cb(null);
                self.full[id] = d;
                self.fullOrder.push(id);
                if (self.fullOrder.length > 12) delete self.full[self.fullOrder.shift()];
                cb(shift(d, ch.sh));
            });
        }
    };
    function shift(list, sh) {
        if (!sh) return list;
        var r = [], i;
        for (i = 0; i < list.length; i++) r.push([list[i][0] + sh].concat(list[i].slice(1)));
        return r;
    }
    function nowMin() { return Math.floor(new Date().getTime() / 60000); }
    /** Индекс передачи, идущей в момент t (список отсортирован). */
    function progAt(list, t) {
        var lo = 0, hi = list.length - 1, mid, p;
        while (lo <= hi) {
            mid = (lo + hi) >> 1; p = list[mid];
            if (t < p[0]) hi = mid - 1; else if (t >= p[0] + p[1]) lo = mid + 1; else return mid;
        }
        return -1;
    }

    /* ------------------------------- Время -------------------------------- */
    var WD = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
    var MON = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
    function two(n) { return n < 10 ? "0" + n : "" + n; }
    /** Обрезать до n символов с «…» (по границе слова, если она недалеко). */
    var FOOTER_MAX = 42;
    function oneLine(t, n) {
        t = String(t).replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
        if (t.length <= n) return t;
        var cut = t.substring(0, n - 1), sp = cut.lastIndexOf(" ");
        if (sp > n * 0.6) cut = cut.substring(0, sp);
        return cut.replace(/[\s.,:;–—-]+$/, "") + "…";
    }
    function hm(min) { var d = new Date(min * 60000); return two(d.getHours()) + ":" + two(d.getMinutes()); }
    function dur(min) { return min >= 60 ? Math.floor(min / 60) + " ч " + (min % 60 ? (min % 60) + " мин" : "") : min + " мин"; }
    /** Полночь (в минутах) дня со сдвигом off от сегодняшнего. */
    function midnight(off) {
        var d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + off);
        return Math.floor(d.getTime() / 60000);
    }
    function dayLabel(off) {
        if (off === 0) return "Сегодня";
        if (off === -1) return "Вчера";
        if (off === 1) return "Завтра";
        var d = new Date(midnight(off) * 60000);
        return WD[d.getDay()] + ", " + d.getDate() + " " + MON[d.getMonth()];
    }

    /* ------------------------------- Архив -------------------------------- */
    /** Самый ранний момент в архиве: провайдер хранит календарные дни (сегодня + N−1 дней). */
    function oldest(ch) { return ch.a > 0 ? Math.max(midnight(-(ch.a - 1)), nowMin() - ch.a * DAY) + 1 : nowMin(); }
    function hasRecord(ch, p) { var n = nowMin(); return ch.a > 0 && p[0] < n - 1 && p[0] >= oldest(ch) - 1; }
    function archiveUrl(ch, startMin, durMin) { return archiveUrlS(ch, startMin * 60, durMin * 60); }
    /** То же в секундах: запись с любого места (продолжить после программы передач). */
    function archiveUrlS(ch, start, dur) {
        var now = Math.floor(new Date().getTime() / 1000), d = Math.max(60, dur), u = ch.u;
        if (ch.cs) {
            var f = fill(ch.cs, start, now, d);
            return ch.ct === "append" || (f.indexOf("http") !== 0 && f.charAt(0) !== "/") ? u + f : f;
        }
        if (/^(flussonic|flussonic-hls|fs|flussonic-ts)$/.test(ch.ct || "")) return flussonic(u, start, d);
        return u + (u.indexOf("?") >= 0 ? "&" : "?") + "utc=" + start + "&lutc=" + now;
    }
    function flussonic(url, start, d) {
        var q = url.indexOf("?") >= 0 ? url.substring(url.indexOf("?")) : "", path = url.replace(/\?.*$/, "");
        var base = path.replace(/\/[^\/]*$/, ""), file = path.replace(/^.*\//, ""), nf, name;
        if (/\.m3u8$/.test(file)) {
            name = file.replace(/\.m3u8$/, "");
            nf = (/^(index|mono|video)$/.test(name) ? name : "index") + "-" + start + "-" + d + ".m3u8";
        } else if (/\.ts$/.test(file)) nf = "timeshift_abs-" + start + ".ts";
        else nf = file + "/index-" + start + "-" + d + ".m3u8";
        return base + "/" + nf + q;
    }
    function fill(t, start, now, d) {
        var c = new Date(start * 1000), map = {
            "${start}": start, "${end}": start + d, "${timestamp}": now, "${offset}": now - start, "${duration}": d,
            "{utc}": start, "{start}": start, "{utcend}": start + d, "{end}": start + d, "{lutc}": now, "{now}": now,
            "{timestamp}": now, "{duration}": d, "{offset}": now - start, "{Y}": c.getUTCFullYear(),
            "{m}": two(c.getUTCMonth() + 1), "{d}": two(c.getUTCDate()), "{H}": two(c.getUTCHours()),
            "{M}": two(c.getUTCMinutes()), "{S}": two(c.getUTCSeconds())
        }, k;
        for (k in map) if (map.hasOwnProperty(k)) t = t.split(k).join(String(map[k]));
        return t;
    }

    /* ------------------------- Каналы и плеер ----------------------------- */
    function nowNext(ch) {
        var l = Epg.brief(ch), t = nowMin(), i, r = { cur: null, next: null };
        if (!l) return r;
        i = progAt(l, t);
        if (i >= 0) { r.cur = l[i]; r.next = l[i + 1] || null; }
        else for (i = 0; i < l.length; i++) if (l[i][0] > t) { r.next = l[i]; break; }
        return r;
    }
    function nowNextText(ch) {
        var nn = nowNext(ch), s = "";
        if (nn.cur) s += "{col:msx-white}Сейчас " + hm(nn.cur[0]) + "–" + hm(nn.cur[0] + nn.cur[1]) + "{col}  " + esc(nn.cur[2]);
        if (nn.next) s += (s ? "{br}" : "") + "{col:msx-white}Далее " + hm(nn.next[0]) + "{col}  " + esc(nn.next[2]);
        return s || "Нет программы передач";
    }
    /** Свойства плеера для прямого эфира канала i. */
    function liveProps(ch, i) {
        var logo = Epg.logo(ch), p = {
            "iptv:ch": String(i),
            "iptv:live": "1",
            "control:type": "extended",
            "control:load": "silent", // панель плеера не всплывает при запуске и переключении — только по OK
            "control:transparent": "true", // меню ▲ поверх канала — без затемнения, чтобы окошко видео было видно
            // «Назад» из плеера — остановить видео. На месте «скорости» (рядом с ⏏) — «Скрыть канал»; список каналов — стрелкой ▲. ⏏ в MSX не настраивается.
            "trigger:background": "interaction:commit:message:bgexit", "trigger:active": "interaction:commit:message:tact",
            // Видеоплагину: что сейчас на экране — только видео (fg) или панель плеера MSX (pl). Нужно для кнопок пульта.
            "trigger:foreground": "player:commit:message:fg", "trigger:player": "player:commit:message:pl", "trigger:inactive": "player:commit:message:bg",
            "button:speed:display": "true", "button:speed:icon": "visibility-off", "button:speed:action": "interaction:commit:message:hide." + i,
            "info:headline": esc(ch.n),
            "info:text": nowNextText(ch),
            "label:extension": "{ico:msx-red:fiber-manual-record} Эфир",
            "button:content:icon": "event-note",
            "button:content:action": "panel:" + req("epg." + i + ".0"),
            // Кнопка «перезапуск» в эфире не нужна — на её месте ★ избранное.
            "button:restart:icon": isFav(ch) ? "star" : "star-border",
            "button:restart:action": "interaction:commit:message:fav." + i,
            // Перемотка в эфире — только у каналов с архивом (через наш видеоплагин).
            "button:rewind:display": canSeek(ch) ? "true" : "false",
            "button:forward:display": canSeek(ch) ? "true" : "false",
            "button:play_pause:display": "true"
        };
        seekButtons(p);
        touchButtons(p);
        if (logo) { p["info:image"] = logo; p["info:size"] = "small"; p["info:round"] = "false"; }
        return p;
    }
    function channelItem(i, num, last) {
        var ch = PL.channels[i], nn = nowNext(ch), t = nowMin(), logo = Epg.logo(ch);
        var it = {
            id: "c" + i,
            title: num + ". " + esc(ch.n) + (isFav(ch) ? " {ico:msx-yellow:star}" : ""),
            // Одна строка: длинное название передачи переносилось на 2-ю строку, и номер с названием канала
            // уезжали за верхний край карточки (MSX прижимает текст к низу). Полное название — в колонке справа.
            titleFooter: nn.cur ? "{col:msx-white-soft}" + hm(nn.cur[0]) + "{col} " + oneLine(esc(nn.cur[2]), FOOTER_MAX) : (ch.a > 0 ? "{ico:history} архив " + ch.a + " дн." : ""),
            image: logo || null,
            imageFiller: "fit",
            // Кнопки плеера (properties) и ссылку на поток в карточку не кладём: они нужны только
            // при OK, и playFromList строит их сам. Так список в несколько раз меньше.
            // В фокусе — программа канала в колонке справа (как в Android-версии).
            selection: { action: "interaction:commit", data: { a: "sel", i: i } }
        };
        if (isExt(ch) && playerMode() !== "ext") it.title += " {ico:msx-white-soft:open-in-new}";
        if (!logo) it.icon = "live-tv";
        if (nn.cur) it.progress = Math.max(0, Math.min(1, (t - nn.cur[0]) / nn.cur[1]));
        if (last) it.focus = true;
        // OK сначала приходит к нам (см. okPress): короткое — смотреть, долгое — избранное.
        it.action = "interaction:commit"; it.data = { a: "ok", i: i };
        return it;
    }
    /**
     * Долгое OK на канале в списке — добавить / убрать из избранного.
     * MSX сам долгое нажатие не различает, но пульт при удержании повторяет OK, и каждый повтор
     * приходит сюда. Ждём OK_WAIT мс: были повторы — избранное, нет — запускаем канал
     * (playlist:data со всем списком, как при обычном OK: в плеере работают соседние каналы и «N/M»).
     */
    var OK_WAIT = 750, okState = { i: -1, n: 0, until: 0 }, shownList = [];
    function okPress(i) {
        var now = new Date().getTime();
        if (okState.i === i && now < okState.until) { okState.n++; okState.until = now + 400; return; } // повтор удержания
        okState = { i: i, n: 1, until: now + OK_WAIT };
        setTimeout(function () {
            if (okState.i !== i) return;
            if (okState.n > 1) favToggleFromList(i); else playFromList(i);
        }, OK_WAIT);
    }
    function favToggleFromList(i) {
        var ch = PL && PL.channels[i], on;
        if (!ch) return;
        on = toggleList("fav", ch.u);
        act("update:content:c" + i, { title: channelTitle(i) });
        ok((on ? "Добавлено в избранное: " : "Убрано из избранного: ") + ch.n);
        replaceMenu();
    }
    function playFromList(i) {
        var items = [], k, src, it, start = null;
        overOpen = false;
        // Этот канал уже играет (в окошке под меню ▲) — просто вернуть его на весь экран.
        if (i === playingCh) return act("player:show");
        guideFrom = null;
        for (k = 0; k < shownList.length; k++) {
            src = shownList[k];
            if (!/^c\d+$/.test(src.id || "")) continue;
            if (src.id === "c" + i) { it = playItem(src); it.focus = true; start = it; }
            else it = lazyItem(src);
            items.push(it);
        }
        if (!start) return;
        if (!/^(video|audio):/.test(start.action)) return act(start.action, start.data); // VLC и т.п.
        sendPlaylist(items);
    }
    /** Плейлист в плеер; запоминаем его — «Назад» из телегида (▼) снова включит канал среди тех же соседей. */
    var lastItems = null;
    function sendPlaylist(items) {
        guideWin = -1;
        lastItems = items;
        act("playlist:data", { items: items });
    }
    function itemCh(it) {
        var m = /play\.(\d+)@/.exec(it.action || "");
        return m ? parseInt(m[1], 10) : it.properties ? parseInt(it.properties["iptv:ch"], 10) : -1;
    }
    /** Снова эфир канала i (после телегида с окошком). */
    function replayLive(i) {
        var ch = PL && PL.channels[i], items = [], k, it, cur = null, src;
        if (!ch) return;
        function full(t) {
            return setPlay({ title: t.title, playerLabel: t.playerLabel, image: t.image, icon: t.icon, properties: liveProps(ch, i), focus: true }, ch.u, ch, liveLine(ch));
        }
        for (k = 0; lastItems && k < lastItems.length; k++) {
            src = lastItems[k];
            if (itemCh(src) === i && !cur) { cur = full(src); items.push(cur); continue; }
            it = {}; for (var key in src) if (src.hasOwnProperty(key) && key !== "focus") it[key] = src[key];
            items.push(it);
        }
        if (!cur) items = [cur = full({ title: esc(ch.n), playerLabel: esc(ch.n) })];
        if (!/^(video|audio):/.test(cur.action)) return act(cur.action, cur.data);
        lastItems = items;
        act("playlist:data", { items: items });
    }
    /** Пункт для плеера из карточки списка: кнопки плеера и ссылка — по свежей программе. */
    function playItem(src) {
        var i = parseInt(src.id.substring(1), 10), ch = PL.channels[i], num = src.title.replace(/\..*$/, "");
        var it = { title: src.title, playerLabel: num + ". " + esc(ch.n), image: src.image, icon: src.icon, properties: liveProps(ch, i) };
        return setPlay(it, ch.u, ch, liveLine(ch));
    }
    /**
     * Соседний канал для плеера — без ссылки и кнопок: MSX спросит их у нас (resolve), только когда
     * на этот канал переключатся. Раньше на категорию в 554 канала в плеер уходило ~785 КБ.
     * Каналы «во внешнем плеере» (VLC) — целиком: resolve умеет только видео.
     */
    function lazyItem(src) {
        var i = parseInt(src.id.substring(1), 10), ch = PL.channels[i];
        if (playerMode() === "ext" || isExt(ch)) return playItem(src);
        return { title: src.title, playerLabel: src.title.replace(/\..*$/, "") + ". " + esc(ch.n), image: src.image, icon: src.icon, action: "video:resolve:" + req("play." + i) };
    }
    /** Ответ на resolve: ссылка (то, что после «video:») и кнопки плеера по свежей программе. */
    function resolvePlay(i) {
        var ch = PL && PL.channels[i], it;
        if (!ch) return { error: "Канал не найден — откройте список заново" };
        it = setPlay({ properties: liveProps(ch, i) }, ch.u, ch, liveLine(ch));
        if (!/^video:/.test(it.action)) return { error: "Этот канал открывается во внешнем плеере" };
        return { url: it.action.substring(6), properties: it.properties };
    }
    /** Программа пришла позже списка — обновить колонку справа у выбранного канала. */
    var EPG_WAIT = 2500, lastSel = -1;
    function epgLate() { if (lastSel >= 0 && PL && PL.channels[lastSel]) sideInfo(lastSel); }
    function channelTitle(i) {
        var ch = PL.channels[i], it = null, k;
        for (k = 0; k < shownList.length; k++) if (shownList[k].id === "c" + i) it = shownList[k];
        var num = it ? it.title.replace(/\..*$/, "") : String(i + 1);
        var t = num + ". " + esc(ch.n) + (isFav(ch) ? " {ico:msx-yellow:star}" : "");
        if (isExt(ch) && playerMode() !== "ext") t += " {ico:msx-white-soft:open-in-new}";
        if (it) it.title = t;
        return t;
    }
    function channelList(title, ids, emptyText, firstNum) {
        var last = Store.get(per("last"), null), items = [], i, focusIdx = -1;
        shownList = items;
        for (i = 0; i < ids.length; i++) {
            items.push(channelItem(ids[i], (firstNum || 1) + i, PL.channels[ids[i]].u === last));
            if (PL.channels[ids[i]].u === last) focusIdx = ids[i];
        }
        if (!items.length) items.push({ type: "button", icon: "info", title: emptyText || "Каналов нет", action: "back" });
        return {
            type: "list", headline: title, extension: CLOCK, cache: false,
            template: {
                layout: "0,0,7,1", color: C.card, imageWidth: 1.3, imageFiller: "fit",
                progressColor: C.bar, progressBackColor: C.barBack, progress: -1
            },
            underlay: { items: sideItems(focusIdx >= 0 ? focusIdx : ids[0]) },
            items: items
        };
    }
    /** Колонка справа (подложка списка): логотип канала и программа. */
    function sideItems(i) {
        var d = sideData(i) || { headline: "", text: "", image: null };
        return [
            { id: "sidelogo", type: "space", layout: "7,0,5,2", offset: "0.2,0,-0.2,0", color: overOpen ? "transparent" : C.logo, image: overOpen ? NO_IMG : d.image || BG, imageFiller: "fit" },
            { id: "side", type: "space", layout: "7,2,5,4", offset: "0.2,0,-0.2,0", color: C.panel, headline: d.headline, text: d.text }
        ];
    }
    function sideInfo(i) {
        var d = sideData(i);
        if (!d) return;
        // Элементы подложки MSX адресует с приставкой «underlay:».
        sideWindow(overOpen);
        act("update:content:underlay:side", { headline: d.headline, text: d.text });
    }
    /** Место логотипа справа: в меню ▲ — прозрачное окно, сквозь него видно играющий канал (video.html). */
    var sideHole = false;
    function sideWindow(on) {
        sideHole = on;
        var d = on ? null : sideData(lastSel);
        act("update:content:underlay:sidelogo", on ? { color: "transparent", image: NO_IMG } : { color: C.logo, image: d && d.image || BG });
    }
    function sideData(i) {
        var ch = PL && PL.channels[i], nn, t = nowMin(), s = [], logo, el;
        if (!ch) return null;
        nn = nowNext(ch); logo = Epg.logo(ch);
        s.push("{col:msx-white-soft}" + esc(PL.groups[ch.g] || "") + "{col}");
        if (nn.cur) {
            el = t - nn.cur[0];
            s.push("{br}{ico:msx-red:fiber-manual-record} {col:msx-white}Сейчас " + hm(nn.cur[0]) + "–" + hm(nn.cur[0] + nn.cur[1]) + "{col}");
            s.push("{br}" + esc(nn.cur[2]));
            s.push("{br}{col:msx-white-soft}идёт " + dur(el) + " из " + dur(nn.cur[1]) + "{col}");
        }
        if (nn.next) s.push("{br}{br}{col:msx-white}Далее " + hm(nn.next[0]) + "{col}{br}" + esc(nn.next[2]));
        if (!nn.cur && !nn.next) s.push("{br}{br}Нет программы передач");
        if (ch.a > 0) s.push("{br}{br}{ico:history} Архив " + ch.a + " дн. — кнопка программы в плеере");
        return { headline: esc(ch.n), text: s.join(""), image: logo };
    }

    /* ----------------------------- Экраны --------------------------------- */
    function errorContent(text) {
        return {
            type: "list", headline: "Ошибка", extension: CLOCK,
            template: { type: "control", layout: "0,0,12,1" },
            items: [
                { icon: "error", label: esc(text) },
                { icon: "refresh", label: "Повторить", action: "interaction:commit", data: { a: "menu" } }
            ].concat(EFIR_APP ? [] : [{ icon: "playlist-play", label: "Плейлисты", action: "content:" + req("pls") }])
        };
    }

    function menu() {
        var list = playlists(), cur = playlistById(currentId()), m = [], i, cnt = {}, vis, hg, f;
        if (!cur) {
            return {
                transparent: 2, logo: BASE + "img/logo.png" + IMGV, logoSize: "large", headline: APP_NAME, extension: CLOCK, flag: "iptv", background: BG, style: "flat-separator", menu: [
                    { icon: "add", label: "Добавить плейлист", data: req("kbd.add") },
                    { icon: "vpn-key", label: "Или ввести код", data: req("kbd.code") },
                    { icon: "help-outline", label: "О программе", data: req("about") }
                ]
            };
        }
        Sync.pull();
        if (PL) {
            vis = visible(); hg = hiddenGroups(); f = favIds().length;
            for (i = 0; i < vis.length; i++) cnt[PL.channels[vis[i]].g] = (cnt[PL.channels[vis[i]].g] || 0) + 1;
            if (f) m.push({ icon: "star", label: "Избранное", extensionLabel: String(f), data: req("list.fav") });
            // Поиск — сразу после избранного (без избранного — первым).
            m.push({ icon: "search", label: "Поиск", data: req("kbd.search") });
            m.push({ icon: "event-note", label: "Программа передач", data: req("guidepage") });
            m.push({ type: "separator", label: "Категории" });
            for (i = 0; i < PL.groups.length; i++) {
                if (!cnt[i] || hg.indexOf(PL.groups[i]) >= 0) continue;
                m.push({ icon: "folder", label: esc(PL.groups[i]), extensionLabel: String(cnt[i]), data: req("list.g" + i) });
            }
            m.push({ type: "separator" });
        }
        if (!EFIR_APP) m.push({ icon: "playlist-play", label: "Плейлисты", extensionLabel: esc(cur.name), data: req("pls") });
        m.push({ icon: "settings", label: "Настройки", data: req("settings") });
        if (!PL) m.unshift({ icon: "error", label: "Плейлист не загружен", data: errorContent(loadError || "нет связи") });
        for (i = 0; i < m.length; i++) if (typeof m[i].data === "string") m[i].id = menuItemId(m[i].data);
        return { transparent: 2, logo: BASE + "img/logo.png" + IMGV, logoSize: "large", headline: EFIR_APP ? APP_NAME : esc(cur.name), extension: CLOCK, flag: EFIR_APP ? "efirtv" : "iptv", background: BG, style: "flat-separator", menu: m };
    }

    /**
     * Обновить меню на месте. reload:menu не действует на меню, с которым MSX запущен (оно передано
     * данными, а не адресом), поэтому replace — он работает всегда. Выделение остаётся на том же пункте.
     */
    var menuAt = null; // раздел меню, открытый последним
    function menuItemId(data) { return "m-" + data.replace(/^request:interaction:|@.*$/g, "").replace(/\W/g, "-"); }
    function menuAction() {
        var m = menu().menu, focus = "item:default", i;
        for (i = 0; i < m.length; i++) if (menuAt && m[i].id === menuItemId(menuAt)) focus = m[i].id;
        return "replace:menu:" + (EFIR_APP ? "efirtv" : "iptv") + ":" + req("menu") + ">" + focus;
    }
    function replaceMenu() { act(menuAction()); }
    /** Назад и обновить меню. Плейлист мог смениться — меню строим по уже загруженному. */
    function backToMenu() { loadPlaylist(false, function (err) { loadError = err; act("[back|" + menuAction() + "]"); }); }

    /* ------------------ Телегид избранного (msx/guide.html) ---------------- */
    var guideFrom = null;   // канал запущен из телегида: { i: канал, at: начало записи или 0 } — ▲ вернёт туда
    var guideOn = false, guideOffAt = 0;
    var guideWin = -1;      // телегид открыт ▼ из эфира этого канала: он идёт окошком, «Назад» — снова на весь экран
    var guideOver = false;  // программа открыта ▼ поверх видео (video.js): плеер не трогаем, «Назад» просто её убирает
    var guideArc = null;    // …или ▼ из записи: { i, ts, te, pos: секунда записи, t0: когда открыли } — «Назад» продолжит её
    /** Страница пункта меню: переход на неё (► или OK) сразу открывает телегид. */
    function guidePage() {
        if (!PL) return errorContent(loadError || "Плейлист не загружен");
        if (!favIds().length) return {
            type: "list", headline: "Программа передач", extension: CLOCK, cache: false, template: { type: "control", layout: "0,0,12,1" },
            items: [{ icon: "info", label: "Здесь программа каналов из избранного. Добавить: долгое OK на канале в списке" }]
        };
        if (touchMode()) return guideList();
        return {
            type: "pages", headline: "Программа передач", extension: CLOCK, cache: false,
            pages: [{ items: [{
                type: "button", layout: "0,0,7,1", label: "{ico:event-note} Открыть программу",
                action: "interaction:commit", data: { a: "guide" },
                selection: { action: "interaction:commit", data: { a: "guide", s: 1 } }
            }, {
                type: "space", layout: "0,1,7,4",
                text: "{col:msx-white}◄ ►{col} — передачи{br}{col:msx-white}▲ ▼{col} — каналы избранного{br}{col:msx-white}OK{col} — смотреть эфир или запись из архива{br}" +
                    "{col:msx-white}▲{col} с первой строки — папка и день{br}{col:msx-white}Назад{col} — закрыть{br}{br}При просмотре: {col:msx-white}▼{col} — программа, {col:msx-white}▲{col} — список каналов, «Назад» — снова к просмотру."
            }] }]
        };
    }
    /** Телефон: сетку телегида пальцем не листать (касания до неё не доходят) — каналы списком, тап — программа канала. */
    function guideList() {
        var q = channelList("Программа передач", favIds()), k;
        for (k = 0; k < q.items.length; k++) {
            q.items[k].action = "panel:" + req("epg." + q.items[k].id.substring(1) + ".0");
            delete q.items[k].data;
        }
        return q;
    }
    function openGuide(win) {
        guideOn = true;
        guideWin = win >= 0 ? win : -1;
        if (guideWin < 0) guideArc = null;
        act("video:plugin:" + BASE + "guide.html?app=" + encodeURIComponent(ME), {
            label: "Программа передач",
            properties: {
                "control:timeout": "1", "progress:display": "false",
                "trigger:background": "interaction:commit:message:bgexit",
                "trigger:foreground": "player:commit:message:fg", "trigger:player": "player:commit:message:pl"
            }
        });
    }
    /** Данные телегида: каналы избранного, папки, на какой канал и время встать. */
    /** Убрать программу, открытую поверх видео: видео не прерывалось. */
    function closeOver() {
        guideOver = false;
        act("player:commit:message:gclose");
    }
    function guideData() {
        var ids = favIds(), map = favGroupMap(), ff = favFolders(), last = Store.get(per("last"), null), rows = [], groups, k, ch;
        for (k = 0; k < ids.length; k++) {
            ch = PL.channels[ids[k]];
            rows.push({ i: ids[k], num: k + 1, n: ch.n, e: ch.e || null, sh: ch.sh || 0, a: ch.a || 0, o: oldest(ch), g: favFolder(ids[k], map) });
        }
        groups = [{ g: null, n: "Все каналы", c: ids.length }];
        if (favUseFolders(ff)) for (k = 0; k < ff.length; k++) groups.push({ g: ff[k].g, n: PL.groups[ff[k].g], c: ff[k].ids.length });
        if (guideOver) { // видео в окошке — тот же плеер, ссылка на поток не нужна
            k = playingCh >= 0 ? playingCh : arcNow ? arcNow.i : -1;
            return { epg: EPG, rows: rows, groups: groups, sel: k, at: playingCh < 0 && arcNow ? arcNow.ts : 0, win: null };
        }
        k = guideWin >= 0 ? guideWin : last ? indexByUrl(last) : -1;
        if (guideArc) return { epg: EPG, rows: rows, groups: groups, sel: k, at: guideArc.ts, win: arcWinUrl() };
        return { epg: EPG, rows: rows, groups: groups, sel: k, at: guideWin < 0 && guideFrom && guideFrom.i === k ? guideFrom.at : 0, win: winUrl(guideWin) };
    }
    /** Запись в окошке телегида — с того места, где её остановили. */
    function arcWinUrl() {
        var ch = PL && PL.channels[guideArc.i];
        if (!ch || webBlocked(ch.u)) return null;
        return archiveUrlS(ch, guideArc.pos, guideArc.te * 60 - guideArc.pos);
    }
    /** «Назад» из телегида, открытого ▼ в записи: продолжить запись (окошко всё это время её показывало). */
    function resumeArc() {
        var g = guideArc, ch = PL && PL.channels[g.i], pos, it;
        guideArc = null;
        if (!ch) return act("player:eject");
        pos = Math.min(g.pos + Math.round((new Date().getTime() - g.t0) / 1000), g.te * 60 - 30);
        Epg.loadFull(ch, function (list) {
            var k = list ? progAt(list, g.ts) : -1, p = k >= 0 ? list[k] : [g.ts, g.te - g.ts, ch.n, ""];
            it = setPlay({ title: esc(ch.n), playerLabel: esc(ch.n) + " — " + esc(p[2]), properties: archiveProps(ch, g.i, p), focus: true },
                archiveUrlS(ch, pos, g.te * 60 - pos), ch, { ts: g.ts, te: g.te, start: pos });
            if (!/^(video|audio):/.test(it.action)) return act(it.action, it.data);
            sendPlaylist([it]);
        });
    }
    /** Ссылка для окошка в телегиде: эфир канала, который браузер может открыть сам. */
    function winUrl(i) {
        var ch = PL && i >= 0 && PL.channels[i], all, k;
        if (!ch) return null;
        all = [ch.u].concat(ch.x || []);
        for (k = 0; k < all.length; k++) if (!webBlocked(all[k])) return all[k];
        return null;
    }
    /** OK в телегиде: эфир (at = 0) или запись передачи, начавшейся в at. ◄ ► в эфире — каналы избранного. */
    function playFromGuide(i, at) {
        var ch = PL && PL.channels[i];
        if (!ch) return;
        // Выбрали то, что и так играет в окошке, — просто снова на весь экран.
        if (guideOver && (at ? playingCh < 0 && arcNow && arcNow.i === i && arcNow.ts === at : playingCh === i)) return closeOver();
        function start(p) {
            var ids = favIds(), items = [], k, src, it, cur = null;
            for (k = 0; k < ids.length; k++) {
                src = channelItem(ids[k], k + 1);
                if (ids[k] !== i) { items.push(lazyItem(src)); continue; }
                if (p) it = setPlay({ title: src.title, playerLabel: esc(ch.n) + " — " + esc(p[2]), image: src.image, icon: src.icon, properties: archiveProps(ch, i, p) },
                    archiveUrl(ch, p[0], p[1]), ch, { ts: p[0], te: p[0] + p[1] });
                else it = playItem(src);
                it.focus = true; cur = it; items.push(it);
            }
            if (!cur) return;
            if (!/^(video|audio):/.test(cur.action)) return act(cur.action, cur.data); // VLC и т.п.
            guideFrom = { i: i, at: p ? p[0] : 0 };
            guideOn = false;
            sendPlaylist(items);
        }
        if (!at) return start(null);
        Epg.loadFull(ch, function (list) {
            var k = list ? progAt(list, at) : -1;
            if (k >= 0) start(list[k]); else warn("Запись не найдена в программе передач");
        });
    }

    function listContent(key) {
        var ids = [], i, vis, fl, q, ch;
        if (!PL) return errorContent(loadError || "Плейлист не загружен");
        if (key === "fav") {
            fl = favFolders();
            if (favUseFolders(fl)) {
                q = null;
                if (favOpen === FAV_ALL) q = channelList("★ Все каналы", favIds());
                else for (i = 0; i < fl.length; i++) if (fl[i].g === favOpen) q = channelList("★ " + esc(PL.groups[favOpen]), fl[i].ids, "", fl[i].from);
                if (!q) return favFoldersContent(fl);
                // Телефон: ► и невидимой зоны справа для пальца нет — папки первой строкой, список обычной ширины.
                if (touchMode()) {
                    q.items.unshift({ id: "favdirs", icon: "folder", title: "Папки избранного", titleFooter: "{col:msx-white-soft}Сейчас: " + (favOpen === FAV_ALL ? "все каналы" : esc(PL.groups[favOpen])) + "{col}", enumerate: false, action: "interaction:commit", data: { a: "favopen", g: -1 } });
                    return q;
                }
                // В конце списка (первым он перехватывал фокус по ►). При уходе на другой пункт меню снова открываются «Все каналы».
                q.items.push({ title: "{ico:arrow-back} Все папки избранного", titleFooter: "", enumerate: false, action: "interaction:commit", data: { a: "favopen", g: -1 } });
                return favRightKey(q);
            }
            return channelList("Избранное", favIds(), "Избранное пусто: в программе канала — «В избранное»");
        }
        if (key.indexOf("favf.") === 0) { // папка избранного: номера — общие для всего избранного
            fl = favFolders(); q = parseInt(key.substring(5), 10);
            for (i = 0; i < fl.length; i++) if (fl[i].g === q) return channelList("★ " + esc(PL.groups[q]), fl[i].ids, "", fl[i].from);
            return channelList("Избранное", [], "В этой папке больше нет каналов");
        }
        vis = visible();
        if (key === "search") {
            q = norm(lastQuery);
            for (i = 0; i < vis.length; i++) {
                ch = PL.channels[vis[i]];
                if (q && norm(ch.n).indexOf(q) >= 0) ids.push(vis[i]);
            }
            return channelList("Поиск: " + esc(lastQuery), ids, "Ничего не найдено");
        }
        var gi = parseInt(key.substring(1), 10);
        // «Все каналы» убраны (0.5.0): весь плейлист одним списком — несколько МБ для MSX. Неизвестный раздел — пусто.
        if (key.charAt(0) !== "g" || !(gi >= 0 && gi < PL.groups.length)) return channelList("Каналы", [], "Раздела больше нет — выберите категорию слева");
        for (i = 0; i < vis.length; i++) if (PL.channels[vis[i]].g === gi) ids.push(vis[i]);
        return channelList(esc(PL.groups[gi]), ids);
    }

    /** Программа канала на день (панель): эфир, записи архива, будущие передачи. */
    function epgPanel(i, off, cb) {
        var ch = PL && PL.channels[i];
        if (!ch) return cb(null);
        Epg.loadFull(ch, function (list) {
            var items = [], from = midnight(off), to = midnight(off + 1), t = nowMin(), k, p, live, rec, focused = false;
            var fav = isFav(ch), fl = favIds(), fpos = fl.indexOf(i), fmap = favGroupMap(), ff = fav && fl.length > FAV_FLAT ? favFolder(i, fmap) : -1;
            if (ANDROID && playerMode() !== "ext") {
                var ext = isExt(ch);
                if (!ext) items.push(extLaunch({ icon: "open-in-new", label: "Смотреть во внешнем плеере (VLC)" }, ch.u));
                items.push({ id: "extch", icon: ext ? "check-box" : "check-box-outline-blank", label: "Всегда открывать этот канал в VLC", action: "interaction:commit", data: { a: "extch", i: i } });
            }
            items.push({ id: "fav", icon: fav ? "star" : "star-border", label: fav ? "Убрать из избранного" : "Добавить в избранное", action: "interaction:commit", data: { a: "fav", i: i } });
            if (fav && fpos > 0 && (ff < 0 || favFolder(fl[fpos - 1], fmap) === ff)) items.push({ icon: "arrow-upward", label: "Избранное: выше (сейчас № " + (fpos + 1) + ")", action: "interaction:commit", data: { a: "favmove", i: i, d: -1 } });
            if (fav && fpos >= 0 && fpos < fl.length - 1 && (ff < 0 || favFolder(fl[fpos + 1], fmap) === ff)) items.push({ icon: "arrow-downward", label: "Избранное: ниже (сейчас № " + (fpos + 1) + ")", action: "interaction:commit", data: { a: "favmove", i: i, d: 1 } });
            if (off > -7) items.push({ icon: "chevron-left", label: "← " + dayLabel(off - 1), action: "panel:" + req("epg." + i + "." + (off - 1)) });
            if (!list) items.push({ icon: "info", label: "Нет программы передач для этого канала" });
            else {
                for (k = 0; k < list.length; k++) {
                    p = list[k];
                    if (p[0] + p[1] <= from || p[0] >= to) continue;
                    live = p[0] <= t && t < p[0] + p[1];
                    rec = !live && hasRecord(ch, p);
                    var it = {
                        label: "{col:msx-white-soft}" + hm(p[0]) + "{col}  " + esc(p[2]),
                        extensionIcon: live ? "msx-red:fiber-manual-record" : rec ? "history" : p[0] > t ? "schedule" : "blank"
                    };
                    if (live) {
                        setPlay(it, ch.u, ch, liveLine(ch));
                        it.playerLabel = esc(ch.n);
                        it.properties = liveProps(ch, i);
                    } else if (rec) {
                        setPlay(it, archiveUrl(ch, p[0], p[1]), ch, { ts: p[0], te: p[0] + p[1] });
                        it.playerLabel = esc(ch.n) + " — " + esc(p[2]);
                        it.properties = archiveProps(ch, i, p);
                    } else if (p[0] > t) {
                        it.action = "info:Передача начнётся " + dayLabel(off).toLowerCase() + " в " + hm(p[0]);
                    } else {
                        it.action = "info:Записи этой передачи нет в архиве";
                    }
                    if (!focused && (live || (off !== 0 && k === 0) || (p[0] + p[1] > t && off === 0))) { it.focus = true; focused = true; }
                    items.push(it);
                }
            }
            if (off < 2) items.push({ icon: "chevron-right", label: dayLabel(off + 1) + " →", action: "panel:" + req("epg." + i + "." + (off + 1)) });
            items.push({ icon: "visibility-off", label: "Скрыть канал", action: "interaction:commit", data: { a: "hidech", i: i } });
            cb({
                headline: esc(ch.n) + " — " + dayLabel(off), cache: false,
                template: { type: "control", layout: "0,0,8,1" },
                items: items
            });
        });
    }
    function archiveProps(ch, i, p) {
        var logo = Epg.logo(ch), r = {
            "iptv:ch": String(i), "iptv:ts": String(p[0]), "iptv:te": String(p[0] + p[1]),
            "control:type": "extended",
            "control:load": "silent", // панель плеера не всплывает при запуске и переключении — только по OK
            "control:transparent": "true", // меню ▲ — без затемнения, как в эфире
            // «Назад» из плеера — остановить видео. На месте «скорости» (рядом с ⏏) — «Скрыть канал»; список каналов — стрелкой ▲. ⏏ в MSX не настраивается.
            "trigger:background": "interaction:commit:message:bgexit", "trigger:active": "interaction:commit:message:tact",
            // Видеоплагину: что сейчас на экране — только видео (fg) или панель плеера MSX (pl). Нужно для кнопок пульта.
            "trigger:foreground": "player:commit:message:fg", "trigger:player": "player:commit:message:pl", "trigger:inactive": "player:commit:message:bg",
            "button:speed:display": "true", "button:speed:icon": "visibility-off", "button:speed:action": "interaction:commit:message:hide." + i,
            "info:headline": esc(ch.n) + " — " + dayLabel(dayOf(p[0])).toLowerCase() + " " + hm(p[0]) + "–" + hm(p[0] + p[1]),
            "info:text": "{col:msx-white}" + esc(p[2]) + "{col}" + (p[3] ? "{br}" + esc(p[3]) : ""),
            "label:extension": "{ico:history} Архив",
            "button:content:icon": "event-note",
            "button:content:action": "panel:" + req("epg." + i + "." + dayOf(p[0])),
            "button:play_pause:display": "true"
        };
        seekButtons(r);
        touchButtons(r);
        if (logo) { r["info:image"] = logo; r["info:size"] = "small"; r["info:round"] = "false"; }
        return r;
    }
    function dayOf(min) { var off = 0; while (min < midnight(off) && off > -10) off--; while (min >= midnight(off + 1) && off < 5) off++; return off; }

    function playlistsContent() {
        var list = playlists(), cur = currentId(), items = [], i;
        for (i = 0; i < list.length; i++) {
            items.push({
                icon: list[i].id === cur ? "radio-button-checked" : "radio-button-unchecked",
                label: esc(list[i].name), extensionLabel: list[i].id === cur ? "открыт" : "",
                action: "panel:" + req("plmenu." + list[i].id)
            });
        }
        items.push({ icon: "add", label: "Добавить плейлист", action: "content:" + req("kbd.add") });
        items.push({ icon: "vpn-key", label: "Или ввести код", action: "content:" + req("kbd.code") });
        return {
            type: "list", headline: "Плейлисты", extension: CLOCK, cache: false,
            template: { type: "control", layout: "0,0,12,1" }, items: items
        };
    }
    function playlistMenu(id) {
        var pl = playlistById(id), cur = id === currentId(), items = [];
        if (!pl) return null;
        if (!cur) items.push({ icon: "play-arrow", label: "Открыть", action: "interaction:commit", data: { a: "plopen", id: id } });
        else items.push({ icon: "refresh", label: "Обновить", action: "interaction:commit", data: { a: "plreload" } });
        items.push({ icon: "edit", label: "Переименовать", action: "content:" + req("kbd.name." + id) });
        items.push({ icon: "link", label: "Изменить ссылку", action: "content:" + req("kbd.url." + id) });
        items.push({ icon: "delete", label: "Удалить", action: "panel:" + req("pldel." + id) });
        return { headline: esc(pl.name), cache: false, template: { type: "control", layout: "0,0,8,1" }, items: items };
    }

    function touchName() { return touchMode() ? "телефон (касания)" : "пульт"; }
    function settingsContent() {
        var hc = PL ? hiddenChannels().length : 0, hg = PL ? hiddenGroups().length : 0;
        return {
            type: "list", headline: "Настройки", extension: CLOCK, cache: false,
            template: { type: "control", layout: "0,0,12,1" },
            items: [
                { icon: "folder", label: "Скрыть / показать категории", extensionLabel: hg ? "скрыто " + hg : "", action: "content:" + req("hidegroups") },
                { icon: "visibility-off", label: "Скрытые каналы", extensionLabel: String(hc), action: "content:" + req("hiddench") },
                { icon: "star", label: "Редактировать избранное", extensionLabel: PL ? String(favIds().length) : "", action: "content:" + req("favedit") },
                { id: "clock", icon: "schedule", label: "Часы на экране плеера", extensionLabel: clockOn() ? "вкл" : "выкл", action: "interaction:commit", data: { a: "clock" } },
                { id: "clockpos", icon: "open-with", label: "Где показывать часы", extensionLabel: CLOCK_NAMES[clockPos()], action: "interaction:commit", data: { a: "clockpos" } },
                { id: "player", icon: "smart-display", label: "Видеоплеер", extensionLabel: PLAYER_NAMES[playerMode()], action: "interaction:commit", data: { a: "player" } },
                { id: "touch", icon: "touch-app", label: "Управление", extensionLabel: touchName(), action: "interaction:commit", data: { a: "touch" } }
            ].concat(Sync.on() && PL ? [
                { id: "sync", icon: "cloud-done", label: "Настройки на всех устройствах", extensionLabel: Sync.label(), action: "interaction:commit", data: { a: "sync" } }
            ] : [], [
                { icon: "refresh", label: EFIR_APP ? "Обновить список каналов" : "Обновить плейлист", action: "interaction:commit", data: { a: "plreload" } },
                { icon: "event-note", label: "Обновить программу передач", action: "interaction:commit", data: { a: "epgreload" } },
                { icon: "help-outline", label: "О программе", action: "content:" + req("about") }
            ])
        };
    }
    /** Настройки → Редактировать избранное: OK на канале — ввести новый номер. */
    function favEditContent() {
        var ids = favIds(), items = [], k, ch;
        var map = favGroupMap();
        for (k = 0; k < ids.length; k++) {
            ch = PL.channels[ids[k]];
            items.push({
                label: "{col:msx-white-soft}" + (k + 1) + ".{col} " + esc(ch.n),
                extensionLabel: "{ico:folder} " + esc(PL.groups[favFolder(ids[k], map)]),
                action: "content:" + req("favch." + ids[k])
            });
        }
        if (!items.length) items.push({ icon: "info", label: "Избранное пусто: в программе канала или кнопкой ★ в плеере — «В избранное»", action: "back" });
        return { type: "list", headline: "Избранное: OK — номер и категория", extension: CLOCK, cache: false, template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    /** Избранное → канал: номер и папка (категория) в избранном. */
    function favChannelContent(i) {
        var ch = PL && PL.channels[i], p;
        if (!ch || !isFav(ch)) return errorContent("Канала уже нет в избранном");
        p = favIds().indexOf(i);
        return {
            type: "list", headline: "★ " + esc(ch.n), extension: CLOCK, cache: false,
            template: { type: "control", layout: "0,0,12,1" },
            items: [
                { icon: "dialpad", label: "Номер в избранном", extensionLabel: "№ " + (p + 1), action: "content:" + req("kbd.favnum." + i) },
                { icon: "folder", label: "Категория в избранном", extensionLabel: esc(PL.groups[favFolder(i)]), action: "panel:" + req("favcat." + i) }
            ]
        };
    }
    /** Выбор папки для канала: любая категория плейлиста. */
    function favCatContent(i) {
        var ch = PL && PL.channels[i], cur, items = [], g;
        if (!ch) return errorContent("Канал не найден");
        cur = favFolder(i);
        for (g = 0; g < PL.groups.length; g++) {
            items.push({
                icon: g === cur ? "radio-button-checked" : "radio-button-unchecked",
                label: esc(PL.groups[g]) + (g === ch.g ? " {col:msx-white-soft}— из плейлиста{col}" : ""),
                focus: g === cur, action: "interaction:commit", data: { a: "favcat", i: i, g: g }
            });
        }
        return { headline: "Категория для «" + esc(ch.n) + "»", cache: false, template: { type: "control", layout: "0,0,8,1" }, items: items };
    }
    /**
     * ► на канале избранного — папки. Своей кнопки «вправо» MSX назначить не даёт, поэтому справа от
     * каждой строки стоит невидимый элемент (поверх колонки с программой): ► переводит на него
     * выделение, и он сразу открывает папки. Сетка — две колонки по 6, канал шире своей на 1.
     */
    function favRightKey(q) {
        var items = [], k, it, open = { action: "interaction:commit", data: { a: "favopen", g: -1 } };
        q.template.layout = "0,0,6,1";
        for (k = 0; k < q.items.length; k++) {
            it = q.items[k];
            it.offset = "0,0,1,0";
            items.push(it, {
                id: "r" + k, type: "default", color: "transparent", offset: "1,0,-1,0", enumerate: false, progress: -1,
                action: open.action, data: open.data, selection: open
            });
        }
        shownList = q.items = items;
        return q;
    }
    /** Избранное с папками: список категорий, где есть избранные каналы. */
    function favFoldersContent(ff) {
        var last = Store.get(per("last"), null), li = last ? indexByUrl(last) : -1, items = [], k, n = favIds().length;
        items.push({
            id: "favall", icon: "apps", label: "Все каналы",
            extensionLabel: n + "  {col:msx-white-soft}№ 1–" + n + "{col}",
            action: "interaction:commit", data: { a: "favopen", g: FAV_ALL }
        });
        for (k = 0; k < ff.length; k++) {
            items.push({
                id: "favg" + ff[k].g, icon: "star", label: esc(PL.groups[ff[k].g]),
                extensionLabel: ff[k].ids.length + "  {col:msx-white-soft}№ " + ff[k].from + "–" + (ff[k].from + ff[k].ids.length - 1) + "{col}",
                focus: li >= 0 && ff[k].ids.indexOf(li) >= 0,
                // Папка открывается тут же, в правой части меню (не отдельной страницей): ◄ — сразу в меню.
                action: "interaction:commit", data: { a: "favopen", g: ff[k].g }
            });
        }
        return { type: "list", headline: "Избранное", extension: CLOCK, cache: false, template: { type: "control", layout: "0,0,7,1" }, items: items };
    }
    /** Номер занят — спросить, ставить ли. */
    function favConfirmContent(i, n, other) {
        var a = esc(PL.channels[i].n), b = esc(PL.channels[other].n);
        return {
            type: "list", headline: "Номер " + n + " занят", extension: CLOCK, cache: false,
            template: { type: "control", layout: "0,0,12,1" },
            items: [
                { type: "space", layout: "0,0,12,2", text: "Под номером " + n + " сейчас «" + b + "».{br}Поставить «" + a + "» на № " + n + ", а «" + b + "» — следующим (№ " + (n + 1) + ")?" },
                { layout: "0,2,12,1", icon: "done", label: "Да, поставить на № " + n, action: "interaction:commit", data: { a: "favnum", i: i, n: n, o: other } },
                { layout: "0,3,12,1", icon: "close", label: "Отмена — ввести другой номер", action: "interaction:commit", data: { a: "favcancel" } }
            ]
        };
    }
    function hideGroupsContent() {
        var items = [{ icon: "done", label: "Готово — обновить меню", action: "interaction:commit", data: { a: "backmenu" } }], i, h = hiddenGroups();
        if (PL) for (i = 0; i < PL.groups.length; i++) {
            items.push({
                id: "hg" + i, label: esc(PL.groups[i]),
                extensionIcon: h.indexOf(PL.groups[i]) >= 0 ? "msx-red:visibility-off" : "visibility",
                action: "interaction:commit", data: { a: "tg", g: i }
            });
        }
        return { type: "list", headline: "Категории: OK — скрыть / показать", extension: CLOCK, cache: false, template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    function hiddenChannelsContent() {
        var items = [{ icon: "done", label: "Готово — обновить меню", action: "interaction:commit", data: { a: "backmenu" } }], h = hiddenChannels(), i, x;
        for (i = 0; i < h.length; i++) {
            x = PL ? indexByUrl(h[i]) : -1;
            if (x < 0) continue;
            items.push({ id: "hc" + x, label: esc(PL.channels[x].n), extensionIcon: "msx-red:visibility-off", action: "interaction:commit", data: { a: "tc", i: x } });
        }
        if (items.length === 1) items.push({ icon: "info", label: "Скрытых каналов нет. Скрыть канал — в его программе передач" });
        return { type: "list", headline: "Скрытые каналы: OK — вернуть / скрыть", extension: CLOCK, cache: false, template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    function aboutContent() {
        return {
            type: "pages", headline: APP_NAME + " " + VERSION, extension: CLOCK,
            pages: [{
                items: [{
                    type: "default", layout: "0,0,12,5", color: "msx-glass", headline: "Управление",
                    text: touchMode() ? [
                        "{ico:touch-app} Включено управление касаниями. Вернуть пульт: Настройки → «Управление».{br}{br}",
                        "Тап по каналу — смотреть, свайп — листать список. Тап по видео — кнопки:{br}",
                        "{ico:event-note} программа канала   {ico:star} избранное   {ico:list} список каналов, видео идёт окошком{br}",
                        "{ico:skip-previous} {ico:skip-next} соседние каналы   {ico:fast-rewind} {ico:fast-forward} перемотка на минуту   {ico:eject} остановить{br}",
                        "{ico:folder} Папки избранного — первая строка в «Избранном» (если избранных больше " + FAV_FLAT + ").{br}",
                        "«Назад» телефона: из списка — снова к видео, из видео — выйти и остановить.{br}{br}",
                        "Программа передач: epg.one, обновляется каждые 3 часа."
                    ] : [
                        "{ico:menu} Меню слева: избранное, поиск, программа передач избранных каналов, категории, " + (EFIR_APP ? "" : "плейлисты, ") + "настройки.{br}",
                        "{ico:live-tv} OK на канале — смотреть. В списке каналов: долгое OK — добавить / убрать из избранного.{br}В плеере: ◄ ► — соседние каналы, ▲ — список, ▼ — программа, цифры — номер канала, OK — панель,{br}",
                        "{ico:event-note} кнопка «программа» в панели — передачи по дням: ● эфир, {ico:history} запись, {ico:schedule} будущая.{br}",
                        "{ico:star} Избранное — кнопка ★ в панели плеера или в программе канала; номера — Настройки → «Редактировать избранное». Категории скрываются в настройках.{br}",
                        "{ico:visibility-off} Кнопка рядом с ⏏ в панели плеера — скрыть канал. ▲ в плеере — остановить канал и открыть список его категории (из избранного — «Все каналы»): OK — смотреть другой канал, ◄ — к категориям. В избранном ► — папки. «Назад» в плеере — выйти и остановить.{br}",
                        EFIR_APP ? "{ico:live-tv} Бесплатные открытые трансляции; если канал не идёт, плеер сам пробует запасную линию.{br}{br}" :
                            "{ico:playlist-play} Плейлистов может быть несколько: «Плейлисты» → «Добавить», ссылка вводится с пульта.{br}{br}",
                        "Программа передач: epg.one, обновляется каждые 3 часа."
                    ]
                }, { type: "button", layout: "0,5,3,1", icon: "arrow-back", label: "Назад", action: "back" }]
            }]
        };
    }

    /* ----------------------- Экранная клавиатура -------------------------- */
    var LAYOUTS = {
        en: ["1234567890-.", "qwertyuiop/:", "asdfghjkl_?=", "zxcvbnm&%+@#"],
        ru: ["1234567890-.", "йцукенгшщзхъ", "фывапролджэё", "ячсмитьбю,!?"]
    };
    var KB = { mode: "", id: "", val: "", shift: false, lang: "en", focus: null };
    var lastQuery = "";

    function kbStart(mode) {
        var parts = mode.split("."), pl;
        // Перерисовка клавиатуры (⇧, язык) идёт через reload:content — введённое не сбрасываем.
        if (KB.keep) { KB.keep = false; return; }
        KB.mode = parts[0]; KB.id = parts[1] || ""; KB.shift = false; KB.focus = null; KB.confirm = null;
        pl = KB.id ? playlistById(KB.id) : null;
        if (KB.mode === "name") { KB.val = pl ? pl.name : ""; KB.lang = "ru"; }
        else if (KB.mode === "url") { KB.val = pl ? pl.url : ""; KB.lang = "en"; }
        else if (KB.mode === "search") { KB.val = ""; KB.lang = "ru"; }
        else if (KB.mode === "favnum") { KB.val = ""; KB.lang = "en"; }
        else if (KB.mode === "code") { KB.val = ""; KB.lang = "en"; }
        else { KB.val = "http://"; KB.lang = "en"; }
    }
    function kbTitle() {
        return KB.mode === "add" ? "Новый плейлист: ссылка M3U" : KB.mode === "name" ? "Название плейлиста"
            : KB.mode === "url" ? "Ссылка на плейлист"
            : KB.mode === "code" ? "Код плейлиста (большие и маленькие буквы различаются)"
            : KB.mode === "favnum" ? favNumTitle() : "Поиск канала";
    }
    function favNumTitle() {
        var i = parseInt(KB.id, 10), ch = PL && PL.channels[i], p = ch ? favIds().indexOf(i) : -1;
        return ch ? "Номер в избранном для «" + esc(ch.n) + "» (сейчас " + (p + 1) + ")" : "Номер в избранном";
    }
    function kbShown() {
        var v = KB.val, max = 64;
        if (v.length > max) v = "…" + v.substring(v.length - max + 1);
        return "{col:msx-white}" + esc(v) + "{col}{txt:msx-white-soft:▏}";
    }
    /** Цифровая клавиатура для номера канала. */
    function kbNumContent() {
        var items = [], d, c;
        items.push({ id: "kv", type: "space", layout: "3,0,6,1", color: "msx-black-soft", text: kbShown() });
        for (d = 0; d < 10; d++) {
            c = d < 9 ? String(d + 1) : "0";
            items.push({ id: "n" + c, type: "button", layout: (3 + (d < 9 ? d % 3 : 1) * 2) + "," + (1 + (d < 9 ? Math.floor(d / 3) : 3)) + ",2,1",
                label: c, action: "interaction:commit", data: { k: c, f: "n" + c } });
        }
        items.push({ id: "kback", type: "button", layout: "3,4,2,1", icon: "backspace", action: "interaction:commit", data: { k: "bs", f: "kback" } });
        items.push({ id: "kok", type: "button", layout: "7,4,2,1", label: "Готово", action: "interaction:commit", data: { k: "ok", f: "kok" } });
        items[1].focus = true;
        return { type: "pages", headline: kbTitle(), extension: CLOCK, cache: false, reuse: false, restore: false, pages: [{ items: items }] };
    }
    function kbContent() {
        if (KB.mode === "favnum" && KB.confirm) {
            var c = favConfirmContent(KB.confirm.i, KB.confirm.n, KB.confirm.o);
            c.reuse = false; c.restore = false;
            return c;
        }
        if (KB.mode === "favnum") return kbNumContent();
        var rows = LAYOUTS[KB.lang], items = [], y, x, c, id, urlMode = KB.mode === "add" || KB.mode === "url";
        items.push({ id: "kv", type: "space", layout: "0,0,12,1", color: "msx-black-soft", text: kbShown() });
        for (y = 0; y < 4; y++) for (x = 0; x < 12; x++) {
            c = rows[y].charAt(x);
            if (KB.shift) c = c.toUpperCase();
            id = "k" + y + "_" + x;
            items.push({ id: id, type: "button", layout: x + "," + (y + 1) + ",1,1", label: c, action: "interaction:commit", data: { k: c, f: id } });
        }
        function key(id, layout, icon, label, k) {
            items.push({ id: id, type: "button", layout: layout, icon: icon || null, label: label || null, action: "interaction:commit", data: { k: k, f: id } });
        }
        key("kshift", "0,5,1,1", KB.shift ? "keyboard-capslock" : "keyboard-arrow-up", "", "shift");
        key("klang", "1,5,2,1", "", KB.lang === "en" ? "РУС" : "ENG", "lang");
        if (urlMode) key("khttp", "3,5,2,1", "", "http://", "http");
        else key("kdot", "3,5,2,1", "", ".  ( )", "dot");
        key("kspace", "5,5,3,1", "space-bar", "", " ");
        key("kback", "8,5,1,1", "backspace", "", "bs");
        key("kclear", "9,5,1,1", "clear", "", "clr");
        key("kok", "10,5,2,1", "", KB.mode === "search" ? "Найти" : "Готово", "ok");
        for (y = 0; y < items.length; y++) if (items[y].id === KB.focus) items[y].focus = true;
        return { type: "pages", headline: kbTitle(), extension: CLOCK, cache: false, reuse: false, restore: false, pages: [{ items: items }] };
    }
    function kbKey(k, focusId) {
        if (k === "shift") { KB.shift = !KB.shift; KB.focus = focusId; KB.keep = true; return act("reload:content"); }
        if (k === "lang") { KB.lang = KB.lang === "en" ? "ru" : "en"; KB.focus = focusId; KB.keep = true; return act("reload:content"); }
        if (k === "ok") return kbSubmit();
        if (k === "bs") KB.val = KB.val.substring(0, KB.val.length - 1);
        else if (k === "clr") KB.val = "";
        else if (k === "http") { if (!/^https?:\/\//i.test(KB.val)) KB.val = "http://" + KB.val; }
        else if (k === "dot") KB.val += ".";
        else if (KB.mode === "favnum" && KB.val.length >= 4) return;
        else KB.val += k;
        act("update:content:kv", { text: kbShown() });
    }
    /** Вернуться к списку избранного (backs шагов назад) и потом показать сообщение — иначе «назад» закроет само сообщение. */
    function favBack(backs, msg) {
        act(backs > 1 ? "[back|back|reload:content]" : "[back|reload:content]");
        setTimeout(function () { ok(msg); }, 700);
    }
    function favNumSubmit(i, n) {
        var ids, cnt, cur, other;
        if (!PL || !PL.channels[i]) return warn("Плейлист не загружен");
        ids = favIds(); cnt = ids.length; cur = ids.indexOf(i);
        if (cur < 0) return warn("Канала уже нет в избранном");
        if (!(n >= 1)) return warn("Введите номер от 1 до " + cnt);
        // Номер — только в пределах своей папки (иначе канал сменил бы папку). Папку меняют отдельно.
        var fo = cnt > FAV_FLAT ? favFolderOf(favFolders(), i) : null;
        if (fo && fo.ids.length < cnt) {
            if (n < fo.from || n > fo.from + fo.ids.length - 1) {
                warn("В папке «" + PL.groups[fo.g] + "» номера " + fo.from + "–" + (fo.from + fo.ids.length - 1) + ". Папку меняют в «Категория в избранном»");
                return;
            }
        }
        if (n > cnt) n = cnt + 1; // свободный номер за концом списка — канал просто встаёт последним
        if (n === cur + 1 || (n > cnt && cur === cnt - 1)) return favBack(1, "Номер не изменился");
        if (n > cnt) {
            n = favSetNumber(i, cnt, null);
            return favBack(1, "«" + PL.channels[i].n + "» теперь последний, № " + n);
        }
        other = ids[n - 1];
        // Номер занят — спрашиваем на месте клавиатуры (страница та же, «назад» потом ведёт сразу к списку).
        KB.confirm = { i: i, n: n, o: other }; KB.keep = true;
        act("reload:content");
    }
    function newId() { return "p" + new Date().getTime().toString(36); }
    function kbSubmit() {
        var v = KB.val.replace(/^\s+|\s+$/g, ""), list, pl, i;
        if (KB.mode === "search") {
            if (!v) return warn("Введите часть названия канала");
            lastQuery = v;
            return act("content:" + req("list.search"));
        }
        if (KB.mode === "favnum") return favNumSubmit(parseInt(KB.id, 10), parseInt(v, 10));
        if (KB.mode === "code") return codeSubmit(v);
        if (KB.mode === "name") {
            if (!v) return warn("Название не может быть пустым");
            list = playlists();
            for (i = 0; i < list.length; i++) if (list[i].id === KB.id) list[i].name = v;
            savePlaylists(list);
            ok("Плейлист переименован");
            return backToMenu();
        }
        if (!/^https?:\/\/[^\s\/]+\.[^\s]+/i.test(v)) return warn("Ссылка должна начинаться с http:// и вести на плейлист");
        if (KB.mode === "url") {
            list = playlists();
            for (i = 0; i < list.length; i++) if (list[i].id === KB.id) list[i].url = v;
            savePlaylists(list);
            Store.del("raw." + KB.id);
            if (KB.id === currentId()) PL = null;
            ok("Ссылка изменена");
            return backToMenu();
        }
        // Новый плейлист: проверяем, что ссылка открывается, и сразу делаем его текущим.
        info("Загрузка плейлиста…");
        httpM3u(v, function (err, text) {
            if (err || !/#EXTINF/i.test(text || "")) return warn("Не удалось загрузить плейлист: " + (err || "это не M3U"));
            addPlaylistText(v, text);
        });
    }
    /** Сохранить загруженный плейлист (новый или обновить тот же источник) и сделать его текущим. */
    function addPlaylistText(v, text) {
        var list = playlists(), pl, i;
        // Разовый перенос (сервер провайдера не даёт браузеру читать плейлист): список пришёл
        // с компьютера, а в служебных строках — название и настоящая ссылка для обновлений.
        var srcName = /^#PLAYLIST:(.+)$/m.exec(text), srcUrl = /^#X-SOURCE-URL:(\S+)/m.exec(text);
        // #X-FAV:<ссылка канала> — избранное, перенесённое из другого плеера (по порядку).
        var favRe = /^#X-FAV:(\S+)/mg, favList = [], m, found = null;
        while ((m = favRe.exec(text))) favList.push(m[1]);
        // Тот же источник уже добавлен — обновляем его, а не создаём копию.
        if (srcUrl) for (i = 0; i < list.length; i++) if (list[i].url === srcUrl[1]) found = list[i];
        if (found) pl = found;
        else {
            pl = { id: newId(), name: srcName ? srcName[1].replace(/\s+$/, "") : "Плейлист " + (list.length + 1), url: srcUrl ? srcUrl[1] : v };
            list.push(pl);
            savePlaylists(list);
        }
        Store.set("cur", pl.id);
        // Избранное — первым: кэш плейлиста большой и может упереться в лимит хранилища.
        var favOk = !favList.length || Store.set("fav." + pl.id, favList);
        // Настройки с других устройств — тоже до кэша; нет связи — плейлист всё равно откроется.
        if (Sync.on()) info("Загрузка настроек…");
        Sync.run(pl, function (err, changed) {
        // Не влез новый кэш — у уже добавленного плейлиста остаётся прежний (не пустой).
        if (!Store.set("raw." + pl.id, text) && !found) Store.del("raw." + pl.id);
        setPlaylist(pl.id, text);
        ok((found ? "Плейлист обновлён: " : "Плейлист добавлен: ") + PL.channels.length + " каналов" +
            (changed ? ", настройки загружены" : "") + (favList.length ? (favOk ? ", избранное: " + favList.length : ", избранное НЕ сохранено (нет места)") : "") + (found ? "" : ". Переименовать — в «Плейлисты»"));
        replaceMenu();
        });
    }
    /** «Или ввести код»: код → файл msx/codes/<id>.txt → название и ссылка (+ копия плейлиста). */
    function codeSubmit(code) {
        if (!code) return warn("Введите код");
        info("Проверка кода…");
        setTimeout(function () {
            var k;
            try { k = Code.derive(code); } catch (e) { return warn("Ошибка: " + e.message); }
            http("https://veeiptv.duckdns.org/msx/codes/" + k.id + ".txt?t=" + new Date().getTime(), 40000, function (err, text) {
                var d;
                if (err) return warn(/404/.test(err) ? "Код не найден" : "Не удалось проверить код: " + err);
                try { d = Code.open(k.key, text); } catch (e) { return warn("Код не подошёл"); }
                info("Код принят. Загрузка плейлиста «" + d.n + "»…");
                httpM3u(d.u, function (err2, t2) {
                    // Сервер не даёт читать плейлист (бывает у провайдеров) — берём копию из файла кода.
                    var src = !err2 && /#EXTINF/i.test(t2 || "") ? t2 : d.m;
                    if (!src) return warn("Не удалось загрузить плейлист: " + (err2 || "это не M3U"));
                    src = src.replace(/^#PLAYLIST:.*\r?\n|^#X-SOURCE-URL:.*\r?\n/mg, "");
                    var head = "#PLAYLIST:" + d.n + "\n#X-SOURCE-URL:" + d.u + "\n";
                    src = /^#EXTM3U[^\n]*\n/.test(src) ? src.replace(/^(#EXTM3U[^\n]*\n)/, "$1" + head) : "#EXTM3U\n" + head + src;
                    addPlaylistText(d.u, src);
                });
            });
        }, 60);
    }

    /* ---------------------------- Команды --------------------------------- */
    var loadError = null;

    function command(d) {
        var i, ch, on, list, l, p;
        switch (d.a) {
            case "sel":
                lastSel = d.i;
                sideInfo(d.i);
                break;
            case "extch":
                ch = PL.channels[d.i];
                on = toggleList("ext", ch.u);
                act("update:panel:extch", { icon: on ? "check-box" : "check-box-outline-blank" });
                ok(on ? "Канал будет открываться в VLC" : "Канал будет открываться в обычном плеере");
                replaceMenu();
                break;
            case "guide":
                // s — выделение само пришло на кнопку; сразу после закрытия телегида не открываем его снова.
                if (d.s && (guideOn || new Date().getTime() - guideOffAt < 1200)) break;
                openGuide();
                break;
            case "ok":
                if (PL && PL.channels[d.i]) okPress(d.i);
                break;
            case "fav":
                ch = PL.channels[d.i];
                on = toggleList("fav", ch.u);
                // Кнопка ★ в панели плеера: setup заменяет кнопку целиком — передаём и значок, и действие.
                if (d.p) act("player:button:restart:setup", { icon: on ? "star" : "star-border", action: "interaction:commit:message:fav." + d.i });
                else act("update:panel:fav", { icon: on ? "star" : "star-border", label: on ? "Убрать из избранного" : "Добавить в избранное" });
                ok(on ? "Добавлено в избранное" : "Убрано из избранного");
                replaceMenu();
                break;
            case "favopen": // папка избранного в правой части меню (g = -1 — снова список папок, FAV_ALL — все каналы)
                l = favOpen;
                favOpen = d.g;
                // К папкам — выделить ту, из которой вышли; в папку — канал, который смотрели (или первый).
                if (d.g !== -1) act("reload:content>item:default");
                else if (l !== -1) act("reload:content>" + (l === FAV_ALL ? "favall" : "favg" + l));
                break;
            case "favcat": // сменить папку канала в избранном
                ch = PL.channels[d.i]; l = favGroupMap();
                if (d.g === ch.g) delete l[ch.u]; else l[ch.u] = PL.groups[d.g];
                Store.set(per("favg"), l);
                ok("«" + ch.n + "» — в папке «" + PL.groups[d.g] + "», № " + (favIds().indexOf(d.i) + 1));
                act("[back|reload:content]");
                break;
            case "favcancel":
                KB.confirm = null; KB.val = ""; KB.keep = true;
                act("reload:content");
                break;
            case "favnum": // подтверждено: канал на номер n, бывший владелец номера — следующим
                l = favSetNumber(d.i, d.n, d.o);
                KB.confirm = null;
                favBack(1, "«" + PL.channels[d.i].n + "» теперь № " + l + ", «" + PL.channels[d.o].n + "» — № " + (favIds().indexOf(d.o) + 1));
                break;
            case "favmove": // на соседнее место в своей папке
                l = favIds(); p = l.indexOf(d.i);
                if (p < 0 || p + d.d < 0 || p + d.d >= l.length || (l.length > FAV_FLAT && favFolder(l[p + d.d]) !== favFolder(d.i))) return;
                l.splice(p, 1); l.splice(p + d.d, 0, d.i);
                favStore(l);
                ok("Номер в избранном: " + (p + d.d + 1));
                act("[reload:panel|reload:content]");
                break;
            case "hidech":
                ch = PL.channels[d.i];
                if (hiddenChannels().indexOf(ch.u) < 0) toggleList("hc", ch.u);
                ok("Канал скрыт. Вернуть — Настройки → Скрытые каналы");
                if (d.p) replaceMenu(); else backToMenu(); // из панели плеера — канал продолжает играть
                break;
            case "tg":
                on = toggleList("hg", PL.groups[d.g]);
                act("update:content:hg" + d.g, { extensionIcon: on ? "msx-red:visibility-off" : "visibility" });
                break;
            case "tc":
                on = toggleList("hc", PL.channels[d.i].u);
                act("update:content:hc" + d.i, { extensionIcon: on ? "msx-red:visibility-off" : "visibility" });
                break;
            case "plopen":
                Store.set("cur", d.id); PL = null;
                backToMenu();
                break;
            case "pldel":
                list = playlists();
                for (i = 0; i < list.length; i++) if (list[i].id === d.id) { list.splice(i, 1); break; }
                savePlaylists(list);
                Store.del("raw." + d.id);
                Sync.forget(d.id);
                if (Store.get("cur", null) === d.id) { Store.del("cur"); PL = null; }
                // cleanup закрывает обе панели (вопрос и меню уже удалённого плейлиста), «назад» — только одну.
                loadPlaylist(false, function (err) { loadError = err; act("[cleanup|" + menuAction() + "]"); ok("Плейлист удалён"); });
                break;
            case "plreload":
                info("Обновление плейлиста…");
                loadPlaylist(true, function (err) {
                    loadError = err;
                    if (err) warn("Не удалось обновить: " + err);
                    else { ok("Плейлист обновлён: " + PL.channels.length + " каналов"); replaceMenu(); }
                });
                break;
            case "player":
                on = PLAYERS[(PLAYERS.indexOf(playerMode()) + 1) % PLAYERS.length];
                Store.set("player", on);
                act("update:content:player", { extensionLabel: PLAYER_NAMES[on] });
                ok("Видеоплеер: " + PLAYER_NAMES[on]);
                break;
            case "touch":
                Store.set("touch", !touchMode());
                act("update:content:touch", { extensionLabel: touchName() });
                ok(touchMode() ? "Управление касаниями: тап по видео — кнопки" : "Управление пультом");
                break;
            case "clock":
                on = !clockOn();
                Store.set("clock", on);
                act("update:content:clock", { extensionLabel: on ? "вкл" : "выкл" });
                ok(on ? "Часы включены" + (playerMode() === "hls" ? "" : " (видны с плеером HLS.js)") : "Часы выключены");
                break;
            case "clockpos":
                on = CLOCK_POS[(CLOCK_POS.indexOf(clockPos()) + 1) % CLOCK_POS.length];
                Store.set("clockpos", on);
                act("update:content:clockpos", { extensionLabel: CLOCK_NAMES[on] });
                ok("Часы: " + CLOCK_NAMES[on]);
                break;
            case "menu": // «Повторить»
                PL = null;
                loadPlaylist(false, function (err) { loadError = err; replaceMenu(); });
                break;
            case "backmenu":
                backToMenu();
                break;
            case "sync":
                ch = playlistById(currentId());
                if (!ch) break;
                info("Сверка настроек…");
                Sync.run(ch, function (err, changed) {
                    act("update:content:sync", { extensionLabel: Sync.label() });
                    if (err) warn("Настройки не сохранены: " + err);
                    else ok(changed ? "Загружены изменения с другого устройства" : "Избранное, номера и скрытые каналы сохранены");
                    if (changed) replaceMenu();
                });
                break;
            case "epgreload":
                Epg.index = null; Epg.now = null; Epg.full = {}; Epg.fullOrder = [];
                if (PL) PL.bound = null;
                Epg.ensure(function () { if (Epg.now) { ok("Программа передач обновлена"); replaceMenu(); } else warn("Программа передач недоступна"); });
                break;
        }
    }

    /** Плеер загрузил видео: запоминаем канал и обновляем «сейчас/далее». */
    function onVideoLoad(infoData) {
        var i = TVXPropertyTools.getNum(infoData, "iptv:ch", -1), ch;
        if (!PL || i < 0 || !PL.channels[i]) return;
        ch = PL.channels[i];
        Store.set(per("last"), ch.u);
        guideOver = false; // новое видео — видеоплагин загружен заново, программы поверх него нет
        playingCh = TVXPropertyTools.getNum(infoData, "iptv:live", 0) === 1 ? i : -1;
        var ts = TVXPropertyTools.getNum(infoData, "iptv:ts", 0), te = TVXPropertyTools.getNum(infoData, "iptv:te", 0);
        arcNow = playingCh < 0 && ts > 0 && te > ts ? { i: i, ts: ts, te: te } : null;
        if (TVXPropertyTools.getNum(infoData, "iptv:live", 0) === 1) {
            Epg.ensure(function () { act("player:info:text:" + nowNextText(ch)); });
        }
    }

    /* ------------------------ Обработчик MSX ------------------------------ */
    var lastList = null; // последний открытый список каналов (id запроса)
    var keepUntil = 0; // ▲ — следующий уход плеера в фон не останавливает видео
    var playingCh = -1; // канал, который играет (в том числе фоном после ▲)
    var arcNow = null;  // играет запись из архива: { i: канал, ts, te: передача в минутах }
    var overOpen = false; // открыто меню поверх плеера (▲); «fg» от видеоплагина — снова только видео
    var favOpen = FAV_ALL; // что открыто в избранном: все каналы (по умолчанию), папка-категория или -1 — список папок
    function Handler() {
        this.init = function () { };
        this.ready = function () { };
        this.handleEvent = function (data) {
            if (data && data.event === "video:load") onVideoLoad(data.info);
        };
        this.handleData = function (data) {
            var d = data && data.data, m;
            // Кнопки плеера: «interaction:commit:message:fav.N» (данные-объект в свойствах плеера не передать).
            m = /^fav\.(\d+)$/.exec(data && typeof data.message === "string" ? data.message : "");
            if (m) return command({ a: "fav", i: parseInt(m[1], 10), p: 1 });
            m = /^hide\.(\d+)$/.exec(data && typeof data.message === "string" ? data.message : "");
            if (m) return command({ a: "hidech", i: parseInt(m[1], 10), p: 1 });
            m = /^guide\.(\d+)\.(\d+)$/.exec(data && typeof data.message === "string" ? data.message : "");
            if (m) return playFromGuide(parseInt(m[1], 10), parseInt(m[2], 10));
            // ▼ при любом просмотре — программа передач; то, что смотрели, идёт в ней окошком.
            m = /^down(?:\.(\d+))?$/.exec(data && typeof data.message === "string" ? data.message : "");
            if (m) {
                var w = playingCh;
                playingCh = -1;
                if (w < 0 && arcNow) {
                    guideArc = { i: arcNow.i, ts: arcNow.ts, te: arcNow.te, pos: m[1] ? parseInt(m[1], 10) : arcNow.ts * 60, t0: new Date().getTime() };
                    w = arcNow.i;
                    return openGuide(w);
                }
                return openGuide(w);
            }
            // Программа поверх видео (video.js): открывается / закрыта «Назад».
            if (data && data.message === "over") { guideOver = true; return; }
            if (data && data.message === "overoff") { guideOver = false; return; }
            // «Назад» в телегиде с окошком — канал снова на весь экран.
            if (data && data.message === "gback") {
                guideOn = false; guideOffAt = new Date().getTime();
                if (guideWin >= 0) { var g = guideWin; guideWin = -1; return guideArc ? resumeArc() : replayLive(g); }
                return act("player:eject");
            }
            if (data && data.message === "keep") {
                // ▲ (видеоплагин): меню поверх канала — канал играет дальше (MSX показывает его окошком),
                // выделена категория или избранное, откуда он запущен; ◄ ► и OK — как обычно.
                // Открываем его действием плеера «player:menu:…»: так MSX сам помнит, что меню открыто из плеера,
                // и «Назад» в нём возвращает канал на весь экран (обычный «back» остановил бы видео).
                // Одинаково для эфира и записи, откуда бы канал ни включили. Из программы передач — список избранного.
                var c = playingCh >= 0 ? playingCh : arcNow ? arcNow.i : -1, L = guideFrom ? "list.fav" : lastList;
                if (c < 0) { act("player:eject"); return; }
                if (guideFrom) lastList = "list.fav";
                overOpen = true;
                keepUntil = new Date().getTime() + 5000;      // уход плеера в фон — не остановка
                act("player:menu:" + req("menu") + ">" + (L ? menuItemId(L) : "item:default") + ">c" + c);
                sideWindow(true);
                // Канал запущен из папки избранного — открыть не её, а «Все каналы» избранного.
                if (lastList === "list.fav" && favOpen !== FAV_ALL) { favOpen = FAV_ALL; act("reload:content"); }
                return;
            }
            if (data && data.message === "bgexit") {
                // Android: «Назад» в программе поверх видео MSX понимает как уход из плеера — видео играет дальше,
                // возвращаем его на экран и убираем программу.
                if (guideOver) { closeOver(); return act("player:show"); }
                // На Android «Назад» до страницы телегида не доходит: MSX сам закрывает его как плеер.
                // Телегид открыт ▼ из эфира — снова включаем тот канал на весь экран.
                if (guideOn && guideWin >= 0) {
                    guideOn = false; guideOffAt = new Date().getTime();
                    var gw = guideWin; guideWin = -1;
                    return guideArc ? resumeArc() : replayLive(gw);
                }
                guideOn = false; guideOffAt = new Date().getTime();
                if (new Date().getTime() < keepUntil) keepUntil = 0; else { playingCh = -1; overOpen = false; if (sideHole) sideWindow(false); act("player:eject"); }
                return;
            }
            // Снова плеер (меню ▲ закрыли «Назад» или выбрали канал) — логотип справа снова на месте.
            if (data && (data.message === "fg" || data.message === "tact")) { overOpen = false; if (sideHole) sideWindow(false); if (data.message === "fg") return; }
            if (!d) return;
            if (d.k != null) kbKey(d.k, d.f);
            else if (d.a) command(d);
        };
        this.handleRequest = function (dataId, data, reply) {
            var parts = String(dataId).split("."), kind = parts[0];
            if (kind === "list") lastList = dataId;
            if (kind === "list" || kind === "pls" || kind === "settings" || kind === "guidepage" || kind === "kbd") menuAt = dataId;
            // Ушли в меню на другой пункт — вернутся в избранное, и снова откроются «Все каналы».
            if (dataId !== "list.fav" && /^(list|kbd|pls|settings|about|guidepage)$/.test(kind)) favOpen = FAV_ALL;
            // Ушли из программы передач в другой раздел — ▲ из плеера снова ведёт в меню, а не в телегид.
            if (/^(list|kbd|pls|settings|about)$/.test(kind)) guideFrom = null;
            // Свой фон у каждого экрана (у панелей MSX его не показывает).
            function callback(r) { if (r && !r.background) r.background = BG; reply(r); }
            /**
             * Плейлист загружен — строим экран. Программу передач ждём не дольше epgWait мс
             * (меню её не ждёт совсем): раньше список ждал её до минуты, если сервер программы медленный.
             * Опоздавшая программа подставится в колонку справа и при следующем открытии списка.
             */
            function withPlaylist(build, epgWait) {
                loadPlaylist(false, function (err) {
                    loadError = err;
                    var fired = false;
                    function go() { if (!fired) { fired = true; callback(build()); } }
                    if (!epgWait) { go(); return Epg.ensure(epgLate); }
                    setTimeout(go, epgWait);
                    Epg.ensure(function () { if (fired) epgLate(); else go(); });
                });
            }
            try {
                switch (kind) {
                    case "init":
                        dropOldEfir();
                        // Старые плитки «content:request:interaction:init@…/test.html» — открываем плеер.
                        act("menu:" + req("start"));
                        return callback({ type: "list", headline: APP_NAME, items: [] });
                    case "start": // запуск из плитки: сразу меню (ссылки reference старые MSX не раскрывают)
                        dropOldEfir();
                        return withPlaylist(menu);
                    case "menu":
                        return withPlaylist(menu);
                    case "over": // меню поверх плеера (▲): выделить пункт, из которого запущен канал
                        overOpen = true;
                        return withPlaylist(function () {
                            var r = menu(), k, want = lastList ? req(lastList) : null;
                            for (k = 0; r.menu && k < r.menu.length; k++) if (want && r.menu[k].data === want) r.menu[k].focus = true;
                            return r;
                        });
                    case "list":
                        return withPlaylist(function () { return listContent(parts.slice(1).join(".")); }, EPG_WAIT);
                    case "epg":
                        return loadPlaylist(false, function (err) {
                            loadError = err;
                            Epg.ensure(function () { epgPanel(parseInt(parts[1], 10), parseInt(parts[2], 10) || 0, callback); });
                        });
                    case "guidepage":
                        return withPlaylist(guidePage);
                    case "guide": // данные для guide.html (не экран — без фона)
                        return loadPlaylist(false, function (err) {
                            if (err || !PL) return reply({ error: err || "Плейлист не загружен" });
                            Epg.ensure(function () { reply(guideData()); });
                        });
                    case "pls":
                        return callback(playlistsContent());
                    case "plmenu":
                        return callback(playlistMenu(parts[1]));
                    case "pldel":
                        return callback({
                            headline: "Удалить «" + esc((playlistById(parts[1]) || {}).name) + "»?", cache: false,
                            template: { type: "control", layout: "0,0,8,1" },
                            items: [
                                { icon: "delete", label: "Да, удалить", action: "interaction:commit", data: { a: "pldel", id: parts[1] } },
                                { icon: "close", label: "Отмена", action: "back" }
                            ]
                        });
                    case "kbd":
                        kbStart(parts.slice(1).join("."));
                        return callback(kbContent());
                    case "favedit":
                        return withPlaylist(favEditContent);
                    case "favch":
                        return withPlaylist(function () { return favChannelContent(parseInt(parts[1], 10)); });
                    case "favcat":
                        return withPlaylist(function () { return favCatContent(parseInt(parts[1], 10)); });
                    case "settings":
                        return callback(settingsContent());
                    case "hidegroups":
                        return callback(hideGroupsContent());
                    case "hiddench":
                        return callback(hiddenChannelsContent());
                    case "about":
                        return callback(aboutContent());
                    case "play": // resolve соседнего канала в плеере (фон не подставляем — это не экран)
                        return loadPlaylist(false, function () { reply(resolvePlay(parseInt(parts[1], 10))); });
                }
            } catch (e) {
                return callback(errorContent("Ошибка: " + e.message));
            }
            callback(null);
        };
    }

    TVXPluginTools.onReady(function () {
        TVXInteractionPlugin.setupHandler(new Handler());
        TVXInteractionPlugin.init();
    });
})();
