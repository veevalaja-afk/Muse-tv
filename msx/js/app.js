/******************************************************************************
 * Muse TV 0.3.0 — IPTV-плеер для Media Station X (interaction plugin).
 * Написан с нуля, чистый ES5 для старых браузеров телевизоров.
 * Интерфейс и управление — привычные по IPTV Player: меню слева с
 * категориями, списки целиком, колонка справа с программой, долгое OK —
 * избранное, программа по дням, архив, часы, внешний плеер.
 * Чистые функции экспортируются для node-тестов; браузерная часть
 * включается только внутри MSX.
 ******************************************************************************/
(function () {
    "use strict";

    var VERSION = "0.3.0";
    var PLAYLIST_TTL_MS = 30 * 60 * 1000; // свежий кэш плейлиста не качаем заново
    var EPG_REFRESH_MS = 30 * 60 * 1000;
    var DAY_MIN = 1440;

    /* ============================ Чистые функции ============================ */

    function trim(s) { return String(s == null ? "" : s).replace(/^\s+|\s+$/g, ""); }
    function isObj(v) { return !!v && typeof v === "object" && Object.prototype.toString.call(v) !== "[object Array]"; }
    function hasOwn(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }
    /** Словарь без прототипа: ключи вида "__proto__"/"constructor" из плейлиста
        или localStorage не ломают карты и не подменяют значения. */
    function dict() { return Object.create(null); }

    /** Нормализация названия для ключей каналов и поиска. Менять нельзя:
        на ней стоят ключи избранного существующих пользователей. */
    function normName(s) {
        return String(s == null ? "" : s).toLowerCase()
            .replace(/ё/g, "е")
            .replace(/\b(fhd|uhd|hd|sd|hevc|h\.?265|4k)\b/g, " ")
            .replace(/[^a-zа-я0-9+]+/g, "");
    }

    /** Нормализация для сопоставления с EPG: ключи index.json построены так —
        скобки и пометки качества убираются, «(+2)» превращается в сдвиг +2.
        Отдельная от normName, чтобы не трогать ключи избранного. */
    var EPG_QUALITY = { fhd: 1, uhd: 1, hd: 1, sd: 1, "4k": 1, "8k": 1, hevc: 1, h265: 1, orig: 1, original: 1 };
    function epgNorm(s) {
        var t = String(s == null ? "" : s).toLowerCase().replace(/ё/g, "е");
        t = t.replace(/\(\+(\d{1,2})\)/g, "+$1").replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
        var parts = t.split(/[^a-zа-я0-9+]+/), out = "", i, p;
        for (i = 0; i < parts.length; i++) {
            p = parts[i];
            if (p && !EPG_QUALITY[p] && !/^\d+fps$/.test(p)) out += p;
        }
        return out;
    }

    var TRANSLIT = {
        "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
        "ж": "zh", "з": "z", "и": "i", "й": "j", "к": "k", "л": "l", "м": "m",
        "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
        "ф": "f", "х": "h", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
        "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya"
    };
    function translit(s) {
        var out = "", i, ch;
        s = String(s == null ? "" : s);
        for (i = 0; i < s.length; i++) {
            ch = s.charAt(i);
            out += hasOwn(TRANSLIT, ch) ? TRANSLIT[ch] : ch;
        }
        return out;
    }
    var TRANSLIT_REV_MULTI = [
        ["shch", "щ"], ["zh", "ж"], ["kh", "х"], ["ts", "ц"], ["ch", "ч"],
        ["sh", "ш"], ["yu", "ю"], ["ya", "я"], ["yo", "е"], ["ye", "е"]
    ];
    var TRANSLIT_REV = {
        a: "а", b: "б", v: "в", w: "в", g: "г", d: "д", e: "е", z: "з",
        i: "и", j: "й", k: "к", q: "к", l: "л", m: "м", n: "н", o: "о",
        p: "п", r: "р", s: "с", t: "т", u: "у", f: "ф", h: "х", c: "к",
        y: "ы", x: "кс"
    };
    function translitReverse(s) {
        var out = "", i = 0, j, matched, ch;
        s = String(s == null ? "" : s);
        while (i < s.length) {
            matched = false;
            for (j = 0; j < TRANSLIT_REV_MULTI.length; j++) {
                if (s.substr(i, TRANSLIT_REV_MULTI[j][0].length) === TRANSLIT_REV_MULTI[j][0]) {
                    out += TRANSLIT_REV_MULTI[j][1];
                    i += TRANSLIT_REV_MULTI[j][0].length;
                    matched = true;
                    break;
                }
            }
            if (matched) continue;
            ch = s.charAt(i);
            out += hasOwn(TRANSLIT_REV, ch) ? TRANSLIT_REV[ch] : ch;
            i++;
        }
        return out;
    }
    function searchKey(name) {
        var n = normName(name);
        return n + " " + translit(n);
    }

    /** Стабильный ключ канала: tvg-id + название. НЕ зависит от URL потока,
        поэтому избранное переживает смену токенов провайдера. */
    function channelKey(ch) {
        return (ch.tvgId ? ch.tvgId + "|" : "") + normName(ch.name);
    }
    /** Уникальные ключи: первый канал с базовым ключом сохраняет его как есть
        (обратная совместимость избранного), дубли получают #2, #3. */
    function assignChannelKeys(channels) {
        var seen = dict(), counts = dict(), i, base, n, cand;
        for (i = 0; i < channels.length; i++) {
            base = channelKey(channels[i]);
            n = (counts[base] || 0) + 1;
            cand = n === 1 ? base : base + "#" + n;
            while (hasOwn(seen, cand)) { n++; cand = base + "#" + n; }
            counts[base] = n;
            seen[cand] = true;
            channels[i].key = cand;
        }
        return channels;
    }

    function parseAttrs(s) {
        var re = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g, m, out = dict();
        while ((m = re.exec(s)) !== null) {
            out[m[1].toLowerCase()] = trim(m[2] != null ? m[2] : m[3] != null ? m[3] : m[4]);
        }
        return out;
    }
    /** Первая запятая вне кавычек: имя канала начинается после неё. */
    function extinfComma(line) {
        var i, ch, inD = false, inS = false, prev;
        for (i = 0; i < line.length; i++) {
            ch = line.charAt(i);
            if (ch === "\\" && (inD || inS)) { i++; continue; }
            prev = line.substring(0, i).replace(/\s+$/, "").slice(-1);
            if (ch === '"' && !inS && (inD || prev === "=")) inD = !inD;
            else if (ch === "'" && !inD && (inS || prev === "=")) inS = !inS;
            else if (ch === "," && !inD && !inS) return i;
        }
        return -1;
    }

    /**
     * Разбор M3U: {name, sourceUrl, favUrls, channels:[{name,url,alt,group,
     * logo,tvgId,catchup,catchupDays,catchupSource,userAgent,referrer,
     * key,norm,searchKey}]}.
     * Поддерживаются group-title, tvg-logo, tvg-id, #EXTGRP, catchup-атрибуты
     * (в том числе общие в заголовке #EXTM3U), #X-ALT (запасные линии),
     * #PLAYLIST, #X-SOURCE-URL, #X-FAV (перенос избранного по ссылкам),
     * #EXTVLCOPT http-user-agent/http-referrer, кавычки обоих видов.
     */
    function parseM3u(text) {
        var lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/), i, line,
            pending = null, group = "", name = "", sourceUrl = "", favUrls = [],
            channels = [], vlc = { userAgent: "", referrer: "" }, head = dict(), alt = [];
        function setOpt(key, val) {
            val = trim(String(val || "").replace(/^["']|["']$/g, ""));
            if (!val) return;
            if (key === "http-user-agent" || key === "user-agent") {
                if (pending) pending.userAgent = val; else vlc.userAgent = val;
            } else if (key === "http-referrer" || key === "http-referer" || key === "referrer" || key === "referer") {
                if (pending) pending.referrer = val; else vlc.referrer = val;
            }
        }
        function headOr(attrs, key) {
            var v = attrs[key];
            if (v != null && v !== "") return v;
            v = head[key];
            return v != null && v !== "" ? v : "";
        }
        for (i = 0; i < lines.length; i++) {
            line = trim(lines[i]);
            if (!line) continue;
            if (line.indexOf("#EXTM3U") === 0) {
                head = parseAttrs(line);
                continue;
            }
            if (line.indexOf("#EXTINF") === 0) {
                var comma = extinfComma(line);
                var attrs = parseAttrs(comma >= 0 ? line.substring(0, comma) : line);
                var chName = comma >= 0 ? trim(line.substring(comma + 1)) : "Без названия";
                var catchup = headOr(attrs, "catchup").toLowerCase();
                var catchupSource = headOr(attrs, "catchup-source");
                var daysRaw = headOr(attrs, "catchup-days") || headOr(attrs, "tvg-rec") || headOr(attrs, "timeshift");
                var days = daysRaw ? Math.max(0, Math.min(60, parseInt(daysRaw, 10) || 0))
                    : ((catchup || catchupSource) ? 7 : 0);
                pending = {
                    name: chName || "Без названия",
                    group: attrs["group-title"] || group || "Без группы",
                    logo: attrs["tvg-logo"] || "",
                    tvgId: attrs["tvg-id"] || "",
                    catchup: catchup,
                    catchupDays: days,
                    catchupSource: catchupSource,
                    userAgent: attrs["http-user-agent"] || vlc.userAgent || "",
                    referrer: attrs["http-referrer"] || attrs["http-referer"] || vlc.referrer || "",
                    alt: [],
                    norm: normName(chName),
                    searchKey: searchKey(chName),
                    url: ""
                };
                alt = [];
                vlc = { userAgent: "", referrer: "" };
            } else if (line.indexOf("#X-ALT:") === 0) {
                var altUrl = trim(line.substring(7));
                if (altUrl) alt.push(altUrl);
            } else if (line.indexOf("#EXTVLCOPT:") === 0) {
                var rest = line.substring(11), eq = rest.indexOf("=");
                if (eq > 0) setOpt(trim(rest.substring(0, eq)).toLowerCase(), rest.substring(eq + 1));
            } else if (line.indexOf("#EXTHTTP:") === 0) {
                try {
                    var hdrs = JSON.parse(line.substring(9)), hk;
                    for (hk in hdrs) if (hasOwn(hdrs, hk)) setOpt(String(hk).toLowerCase(), hdrs[hk]);
                } catch (e) { /* битый EXTHTTP пропускаем */ }
            } else if (line.indexOf("#EXTGRP:") === 0) {
                group = trim(line.substring(8));
                if (pending && (!pending.group || pending.group === "Без группы")) pending.group = group;
            } else if (line.indexOf("#PLAYLIST:") === 0) {
                name = trim(line.substring(10));
            } else if (line.indexOf("#X-SOURCE-URL:") === 0) {
                sourceUrl = trim(line.substring(14));
            } else if (line.indexOf("#X-FAV:") === 0) {
                var favUrl = trim(line.substring(7));
                if (favUrl) favUrls.push(favUrl);
            } else if (line.charAt(0) === "#") {
                continue;
            } else if (pending) {
                pending.url = trim(line.split("|")[0]);
                pending.alt = alt;
                alt = [];
                if (pending.url) channels.push(pending);
                pending = null;
                vlc = { userAgent: "", referrer: "" };
            }
        }
        assignChannelKeys(channels);
        return { name: name, sourceUrl: sourceUrl, favUrls: favUrls, channels: channels };
    }

    /** Категории в порядке появления: [{name, count, indices}]. */
    function groupChannels(channels) {
        var order = [], byName = dict(), i, g;
        for (i = 0; i < channels.length; i++) {
            g = channels[i].group || "Без группы";
            if (!hasOwn(byName, g)) { byName[g] = { name: g, count: 0, indices: [] }; order.push(byName[g]); }
            byName[g].count++;
            byName[g].indices.push(i);
        }
        return order;
    }

    /** Поиск по подстроке с транслитерацией в обе стороны. Индексы каналов. */
    function searchChannels(channels, query) {
        var q = normName(query), out = [], i, key, qLat, qCyr;
        if (!q) return out;
        qLat = translit(q);
        qCyr = translitReverse(q);
        for (i = 0; i < channels.length; i++) {
            key = channels[i].searchKey || searchKey(channels[i].name);
            if (key.indexOf(q) >= 0 || (qLat && key.indexOf(qLat) >= 0) || (qCyr && key.indexOf(qCyr) >= 0)) out.push(i);
        }
        return out;
    }

    /** Передача в момент tMin из списка [[стартМин, длитМин, название], ...]
        (список отсортирован): индекс или -1. Бинарный поиск. */
    function progIndexAt(entries, tMin) {
        var lo = 0, hi = entries.length - 1, mid, e;
        while (lo <= hi) {
            mid = (lo + hi) >> 1;
            e = entries[mid];
            if (tMin < e[0]) hi = mid - 1;
            else if (tMin >= e[0] + e[1]) lo = mid + 1;
            else return mid;
        }
        return -1;
    }
    function nowNext(entries, nowMin) {
        if (!entries || !entries.length) return null;
        var i = progIndexAt(entries, nowMin), j;
        if (i >= 0) return { cur: entries[i], next: entries[i + 1] || null };
        for (j = 0; j < entries.length; j++) {
            if (entries[j][0] > nowMin) return { cur: null, next: entries[j] };
        }
        return null;
    }

    function pad2(n) { return n < 10 ? "0" + n : "" + n; }
    /** Подстановка плейсхолдеров catchup-source. */
    function fillTemplate(tpl, startSec, durSec, nowSec) {
        var d = new Date(startSec * 1000);
        var map = {
            "${start}": startSec, "${end}": startSec + durSec, "${timestamp}": nowSec,
            "${offset}": nowSec - startSec, "${duration}": durSec,
            "{utc}": startSec, "{start}": startSec, "{utcend}": startSec + durSec,
            "{end}": startSec + durSec, "{lutc}": nowSec, "{now}": nowSec,
            "{timestamp}": nowSec, "{duration}": durSec, "{offset}": nowSec - startSec,
            "{Y}": d.getUTCFullYear(), "{m}": pad2(d.getUTCMonth() + 1),
            "{d}": pad2(d.getUTCDate()), "{H}": pad2(d.getUTCHours()),
            "{M}": pad2(d.getUTCMinutes()), "{S}": pad2(d.getUTCSeconds())
        }, k;
        for (k in map) if (hasOwn(map, k)) tpl = tpl.split(k).join(String(map[k]));
        return tpl;
    }
    /** Ссылка на архивную запись канала с момента startSec на durSec. */
    function archiveUrl(ch, startSec, durSec, nowSec) {
        nowSec = nowSec || Math.floor(Date.now() / 1000);
        durSec = Math.max(60, durSec || 3600);
        var tpl = ch.catchupSource || "", f;
        if (tpl) {
            f = fillTemplate(tpl, startSec, durSec, nowSec);
            if (ch.catchup === "append" || (f.indexOf("http") !== 0 && f.charAt(0) !== "/")) return ch.url + f;
            return f;
        }
        if (/^(flussonic|flussonic-hls|fs|flussonic-ts)$/.test(ch.catchup || "")) {
            var q = ch.url.indexOf("?") >= 0 ? ch.url.substring(ch.url.indexOf("?")) : "";
            var path = ch.url.replace(/\?.*$/, "");
            var base = path.replace(/\/[^\/]*$/, ""), file = path.replace(/^.*\//, ""), nf, nm;
            if (/\.m3u8$/.test(file)) {
                nm = file.replace(/\.m3u8$/, "");
                nf = (/^(index|mono|video)$/.test(nm) ? nm : "index") + "-" + startSec + "-" + durSec + ".m3u8";
            } else if (/\.ts$/.test(file)) {
                nf = "timeshift_abs-" + startSec + ".ts";
            } else {
                nf = file + "/index-" + startSec + "-" + durSec + ".m3u8";
            }
            return base + "/" + nf + q;
        }
        var sep = ch.url.indexOf("?") >= 0 ? "&" : "?";
        return ch.url + sep + "utc=" + startSec + "&lutc=" + nowSec;
    }

    /** Линию браузер не загрузит (CORS/привязка к сайту): такие потоки
        отдаём встроенному плееру MSX, а не hls.js. */
    function webBlocked(u) {
        return /^https?:\/\/([^\/]*\.)?(rutube|ntv)\.ru\//i.test(String(u || ""));
    }

    /* ---------- Валидация данных из localStorage и EPG ---------- */

    var CLOCK_POS = ["tl", "tr", "bl", "br"];
    function sanitizeSettings(raw) {
        var out = { player: "hls", clock: false, clockPos: "tr", showHidden: false, v: 3 };
        if (isObj(raw)) {
            // Настройки 0.2.0 (без v): там плеером по умолчанию был встроенный,
            // и он ломал HEVC/AC-3 каналы. Один раз переводим на HLS.js.
            if (raw.v === 3 && (raw.player === "hls" || raw.player === "native" || raw.player === "ext")) {
                out.player = raw.player;
            }
            out.clock = raw.clock === true;
            if (CLOCK_POS.indexOf(raw.clockPos) >= 0) out.clockPos = raw.clockPos;
            out.showHidden = raw.showHidden === true;
        }
        return out;
    }
    function sanitizePlaylists(raw) {
        var out = [], seen = dict(), i, p, id;
        if (Object.prototype.toString.call(raw) !== "[object Array]") return out;
        for (i = 0; i < raw.length; i++) {
            p = raw[i];
            if (!isObj(p) || typeof p.id !== "string" || !trim(p.id)) continue;
            id = trim(p.id);
            if (hasOwn(seen, id)) continue;
            seen[id] = true;
            var item = {
                id: id,
                name: (typeof p.name === "string" && trim(p.name)) ? p.name : "Плейлист",
                url: typeof p.url === "string" ? trim(p.url) : ""
            };
            if (typeof p.codeId === "string" && p.codeId) item.codeId = p.codeId;
            out.push(item);
        }
        return out;
    }
    function sanitizeStringList(raw) {
        var out = [], seen = dict(), i;
        if (Object.prototype.toString.call(raw) !== "[object Array]") return out;
        for (i = 0; i < raw.length; i++) {
            if (typeof raw[i] === "string" && !hasOwn(seen, raw[i])) {
                seen[raw[i]] = true;
                out.push(raw[i]);
            }
        }
        return out;
    }
    function sanitizeFlagMap(raw) {
        var out = dict(), k;
        if (isObj(raw)) {
            for (k in raw) if (hasOwn(raw, k) && raw[k]) out[k] = true;
        }
        return out;
    }
    /** Форма EPG index.json: {n:{нормНазвание:id}, i:{tvgId:id}, ic, ip}. */
    function validEpgIndex(d) {
        var maps = ["n", "i"], mi, k, any = false;
        if (!isObj(d)) return false;
        for (mi = 0; mi < maps.length; mi++) {
            if (d[maps[mi]] == null) continue;
            if (!isObj(d[maps[mi]])) return false;
            for (k in d[maps[mi]]) {
                if (!hasOwn(d[maps[mi]], k)) continue;
                if (typeof d[maps[mi]][k] !== "string" && typeof d[maps[mi]][k] !== "number") return false;
                any = true;
            }
        }
        return any;
    }
    function validEpgList(list) {
        var i, e;
        if (Object.prototype.toString.call(list) !== "[object Array]") return false;
        for (i = 0; i < list.length; i++) {
            e = list[i];
            if (Object.prototype.toString.call(e) !== "[object Array]" || e.length < 3 ||
                typeof e[0] !== "number" || typeof e[1] !== "number" || e[2] == null) return false;
        }
        return true;
    }
    /** Форма EPG now.json: {d:{id:[[стартМин,длитМин,название],...]}}. */
    function validEpgNow(d) {
        var k, any = false;
        if (!isObj(d) || !isObj(d.d)) return false;
        for (k in d.d) {
            if (!hasOwn(d.d, k)) continue;
            if (!validEpgList(d.d[k])) return false;
            any = true;
        }
        return any;
    }

    var Pure = {
        VERSION: VERSION, PLAYLIST_TTL_MS: PLAYLIST_TTL_MS, CLOCK_POS: CLOCK_POS,
        trim: trim, normName: normName, epgNorm: epgNorm, translit: translit,
        translitReverse: translitReverse, searchKey: searchKey,
        channelKey: channelKey, assignChannelKeys: assignChannelKeys,
        parseM3u: parseM3u, groupChannels: groupChannels,
        searchChannels: searchChannels, progIndexAt: progIndexAt, nowNext: nowNext,
        archiveUrl: archiveUrl, fillTemplate: fillTemplate, webBlocked: webBlocked,
        sanitizeSettings: sanitizeSettings, sanitizePlaylists: sanitizePlaylists,
        sanitizeStringList: sanitizeStringList, sanitizeFlagMap: sanitizeFlagMap,
        validEpgIndex: validEpgIndex, validEpgNow: validEpgNow, validEpgList: validEpgList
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

    /** Один 64-байтный блок SHA-256: состояние st обновляется на месте. */
    function shaCompress(st, block, off) {
        var w = new Array(64), i;
        for (i = 0; i < 16; i++) {
            w[i] = (block[off + i * 4] << 24) | (block[off + i * 4 + 1] << 16) |
                   (block[off + i * 4 + 2] << 8) | block[off + i * 4 + 3];
        }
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

    /** SHA-256 от массива байтов; st0/pre — продолжение после уже обработанных
        pre байт (для предрасчитанных HMAC-состояний: блок ключа обработан). */
    function sha256(bytes, st0, pre) {
        var st = (st0 || SHA_IV).slice(), total = bytes.length + (pre || 0), p;
        var data = bytes.slice(), hi, lo, i;
        data.push(0x80);
        while (((pre || 0) + data.length) % 64 !== 56) data.push(0);
        hi = Math.floor(total / 0x20000000);
        lo = (total * 8) >>> 0;
        for (i = 3; i >= 0; i--) data.push((hi >>> (i * 8)) & 255);
        for (i = 3; i >= 0; i--) data.push((lo >>> (i * 8)) & 255);
        for (p = 0; p < data.length; p += 64) shaCompress(st, data, p);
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
    /** Предрасчёт HMAC: состояния SHA-256 после ipad/opad блоков ключа.
        В PBKDF2 ключ один на все 20000 итераций — считаем состояния один раз,
        каждая итерация вместо 4 блоков сжатия делает 2. Результат бит-в-бит тот же. */
    function hmacStates(key) {
        var k = key.length > 64 ? wordsToBytes(sha256(key)) : key.slice(), i, ip = [], op = [];
        while (k.length < 64) k.push(0);
        for (i = 0; i < 64; i++) { ip.push(k[i] ^ 0x36); op.push(k[i] ^ 0x5c); }
        var inner = SHA_IV.slice(), outer = SHA_IV.slice();
        shaCompress(inner, ip, 0);
        shaCompress(outer, op, 0);
        return { inner: inner, outer: outer };
    }
    function hmacWithStates(states, msg) {
        var inner = sha256(msg, states.inner, 64);
        return sha256(wordsToBytes(inner), states.outer, 64);
    }
    function hmacSha256(key, msg) {
        return hmacWithStates(hmacStates(key), msg);
    }
    /** PBKDF2-HMAC-SHA256, один блок (32 байта) — этого достаточно формату. */
    function pbkdf2(passBytes, saltBytes, iter) {
        var states = hmacStates(passBytes);
        var u = wordsToBytes(hmacWithStates(states, saltBytes.concat([0, 0, 0, 1]))), t = u.slice(), i, j;
        for (i = 1; i < iter; i++) {
            u = wordsToBytes(hmacWithStates(states, u));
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
    var SELF = window.location.href.replace(/#.*$/, "").replace(/\?.*$/, "");
    var BASE = SELF.replace(/[^\/]*$/, "");
    var NS = "musetv.";
    var ANDROID = /Android/i.test(navigator.userAgent || "");
    var EPG_ROOT = "https://veeiptv.duckdns.org/epg/";
    var EFIR_URL = "http://veeiptv.duckdns.org/efir/efir.m3u";
    var CODES_FALLBACK = "http://veeiptv.duckdns.org/msx/codes/";
    /* Тёмно-синяя тема, карточки и красный акцент — как привычно. */
    var THEME = { card: "#262E42", logo: "#1B2233", panel: "rgba(22,29,46,0.92)",
                  bar: "#DDE2EE", barBack: "#4A5470", accent: "#E53935", bg: "#10182B" };
    var CLOCK_LABEL = "{ico:access-time} {now:time:hh:mm}";
    var PLAYER_NAMES = { hls: "HLS.js", native: "встроенный", ext: "внешний (VLC)" };
    var CLOCK_POS_NAMES = { tl: "слева вверху", tr: "справа вверху", bl: "слева внизу", br: "справа внизу" };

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
    function okMsg(t) { TVXInteractionPlugin.success(t); }
    /** Фигурные скобки в MSX служебные: убираем их из названий. */
    function esc(s) { return String(s == null ? "" : s).replace(/[{}]/g, "").replace(/\|/g, "/"); }
    function nowMin() { return Math.floor(Date.now() / 60000); }
    function fmtTime(minEpoch) {
        var d = new Date(minEpoch * 60000);
        return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    }
    function fmtDur(min) {
        if (min < 60) return min + " мин";
        return Math.floor(min / 60) + " ч" + (min % 60 ? " " + (min % 60) + " мин" : "");
    }
    var WD = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
    var MON = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
    function midnight(off) {
        var d = new Date();
        d.setHours(0, 0, 0, 0);
        d.setDate(d.getDate() + off);
        return Math.floor(d.getTime() / 60000);
    }
    function dayLabel(off) {
        if (off === 0) return "Сегодня";
        if (off === -1) return "Вчера";
        if (off === 1) return "Завтра";
        var d = new Date(midnight(off) * 60000);
        return WD[d.getDay()] + ", " + d.getDate() + " " + MON[d.getMonth()];
    }
    function dayOffsetOf(minEpoch) {
        var off = 0;
        while (minEpoch < midnight(off) && off > -10) off--;
        while (minEpoch >= midnight(off + 1) && off < 5) off++;
        return off;
    }

    /* ============================ Состояние ============================ */
    var S = {
        playlists: sanitizePlaylists(Store.get("playlists", [])),
        curId: Store.get("cur", null),
        settings: sanitizeSettings(Store.get("settings", null)),
        channels: [],
        groups: [],
        byKey: dict(),
        fav: [],               // ключи избранного по порядку (номер = позиция+1)
        favSet: dict(),        // ключ -> номер в избранном
        hidden: dict(),        // ключ канала -> true
        hiddenGroups: dict(),  // название категории -> true
        extCh: dict(),         // ключ канала -> true (всегда в VLC)
        recent: [],
        lastKey: null,
        loaded: false,
        loadedFor: null,
        loads: dict(),
        loadGen: 0,
        loadTimes: dict(),
        chanVer: 0,
        loadError: "",
        epgIndex: null,
        epgNow: null,
        epgFull: dict(),       // id -> полная программа
        epgFullOrder: [],
        epgLoading: false,
        epgTimer: null,
        shownList: [],         // пункты открытого списка (для playlist:data)
        lastListId: null,      // последний открытый список (▲ из плеера)
        keepUntil: 0,          // список поверх видео: уход в фон не стопит плеер
        okState: { idx: -1, n: 0, until: 0 },
        kb: null,
        lastQuery: ""
    };
    (function () {
        var i, found = false;
        for (i = 0; i < S.playlists.length; i++) if (S.playlists[i].id === S.curId) found = true;
        if (!found) S.curId = S.playlists.length ? S.playlists[0].id : null;
        if (!ANDROID && S.settings.player === "ext") S.settings.player = "hls";
    })();

    function findPlaylist(id) {
        var i;
        for (i = 0; i < S.playlists.length; i++) if (S.playlists[i].id === id) return S.playlists[i];
        return null;
    }
    function curPlaylist() {
        return findPlaylist(S.curId) || (S.playlists.length ? S.playlists[0] : null);
    }
    function isLoadedCur() {
        var p = curPlaylist();
        return !!(p && S.loaded && S.loadedFor === p.id);
    }
    function savePlaylists() { Store.set("playlists", S.playlists); }
    function saveSettings() { Store.set("settings", S.settings); }
    function saveUserData() {
        var p = curPlaylist(); if (!p) return;
        Store.set("fav." + p.id, S.fav);
        Store.set("hid." + p.id, S.hidden);
        Store.set("hidg." + p.id, S.hiddenGroups);
        Store.set("ext." + p.id, S.extCh);
        Store.set("rec." + p.id, S.recent);
        if (S.lastKey) Store.set("last." + p.id, S.lastKey);
    }
    function rebuildFavSet() {
        var i;
        S.favSet = dict();
        for (i = 0; i < S.fav.length; i++) S.favSet[S.fav[i]] = i + 1;
    }
    function loadUserData() {
        var p = curPlaylist();
        S.fav = p ? sanitizeStringList(Store.get("fav." + p.id, [])) : [];
        S.hidden = p ? sanitizeFlagMap(Store.get("hid." + p.id, null)) : dict();
        S.hiddenGroups = p ? sanitizeFlagMap(Store.get("hidg." + p.id, null)) : dict();
        S.extCh = p ? sanitizeFlagMap(Store.get("ext." + p.id, null)) : dict();
        S.recent = p ? sanitizeStringList(Store.get("rec." + p.id, [])) : [];
        S.lastKey = p ? Store.get("last." + p.id, null) : null;
        rebuildFavSet();
    }
    function clearChannels() {
        S.channels = []; S.groups = []; S.byKey = dict();
        S.loaded = false; S.loadedFor = null; S.loadError = "";
        S.shownList = []; S.chanVer++;
    }
    /** Первый запуск без плейлистов: встроенные «Эфирные» обычным плейлистом. */
    function seedIfEmpty() {
        if (S.playlists.length || Store.get("seeded", false)) return;
        Store.set("seeded", true);
        S.playlists.push({ id: "efir", name: "Эфирные", url: EFIR_URL });
        S.curId = "efir";
        Store.set("cur", S.curId);
        savePlaylists();
    }

    /* ============================ Сеть ============================ */
    /** GET с одной повторной попыткой только при сетевой ошибке, тайм-ауте
        или 5xx. 404/403 не повторяем — ответ не изменится. */
    function http(url, timeout, cb) {
        var attempt = 0;
        function once() {
            attempt++;
            var done = false, x;
            function fin(err, text, retryable) {
                if (done) return; done = true;
                if (err && retryable && attempt < 2) { setTimeout(once, 700); return; }
                cb(err, text);
            }
            try {
                x = new XMLHttpRequest();
                x.open("GET", url, true);
                x.timeout = timeout;
                x.onreadystatechange = function () {
                    if (x.readyState !== 4) return;
                    if (x.status >= 200 && x.status < 300) fin(null, x.responseText, false);
                    else if (x.status === 404) fin("Сервер ответил: файл не найден (404). Проверьте ссылку.", null, false);
                    else if (x.status === 403) fin("Сервер запретил доступ (403). Возможно, ссылка устарела.", null, false);
                    else if (x.status >= 500) fin("Ошибка сервера " + x.status + ". Попробуйте ещё раз позже.", null, true);
                    else if (x.status) fin("Ошибка сервера " + x.status + ". Попробуйте ещё раз позже.", null, false);
                    else fin("Нет связи или провайдер запретил чтение из браузера. Проверьте интернет и ссылку.", null, true);
                };
                x.ontimeout = function () { fin("Сервер не отвечает (тайм-аут). Попробуйте ещё раз.", null, true); };
                x.onerror = function () { fin("Нет связи или провайдер запретил чтение из браузера. Проверьте интернет и ссылку.", null, true); };
                x.send();
            } catch (e) { fin("Не удалось выполнить запрос: " + e.message, null, false); }
        }
        once();
    }
    function httpJson(url, timeout, cb) {
        http(url, timeout, function (err, text) {
            if (err) return cb(err);
            try { cb(null, JSON.parse(text)); } catch (e) { cb("Некорректные данные"); }
        });
    }

    /* ===================== Загрузка плейлиста ===================== */
    function applyPlaylist(text, playlistId) {
        var parsed = parseM3u(text), i;
        S.channels = parsed.channels;
        S.groups = groupChannels(S.channels);
        S.byKey = dict();
        for (i = 0; i < S.channels.length; i++) S.byKey[S.channels[i].key] = i;
        S.loaded = true;
        S.loadedFor = playlistId || S.curId;
        S.loadError = "";
        S.chanVer++;
        bindEpg();
        return parsed;
    }
    function flushCallbacks(entry, err) {
        var cbs = entry.callbacks.slice(), i;
        entry.callbacks = [];
        for (i = 0; i < cbs.length; i++) if (cbs[i]) cbs[i](err);
    }
    function invalidateLoad(id, msg) {
        if (!hasOwn(S.loads, id)) return;
        var entry = S.loads[id];
        delete S.loads[id];
        S.loadGen++;
        flushCallbacks(entry, msg || "Загрузка отменена");
    }
    function invalidateAllLoads(msg) {
        var ids = [], id, i;
        for (id in S.loads) if (hasOwn(S.loads, id)) ids.push(id);
        for (i = 0; i < ids.length; i++) invalidateLoad(ids[i], msg);
    }

    /**
     * Загрузка плейлиста: старт из кэша сразу, сеть — если кэш старше
     * TTL (30 мин) или force. У каждой загрузки своё поколение: ответ
     * устаревшей загрузки (удаление, смена ссылки, сброс) игнорируется.
     * Не текущий плейлист обновляется в фоне (только его кэш).
     * Старый кэш при неудачной записи нового НЕ удаляем.
     */
    function loadPlaylist(force, cb, targetId) {
        var p = targetId ? findPlaylist(targetId) : curPlaylist();
        if (!p) {
            if (!targetId) clearChannels();
            if (cb) cb("Плейлист не добавлен");
            return;
        }
        var isCur = p.id === S.curId;
        if (isCur) loadUserData();
        var cached = Store.get("raw." + p.id, null);
        var cachedAt = Store.get("rawtime." + p.id, 0) || S.loadTimes[p.id] || 0;
        var fresh = !!(cachedAt && (Date.now() - cachedAt) < PLAYLIST_TTL_MS);
        if (isCur && cached && S.loadedFor !== p.id) {
            try { applyPlaylist(cached, p.id); } catch (e) { /* битый кэш — ждём сеть */ }
        }
        if (!p.url) {
            var msg = "У этого плейлиста нет ссылки для обновления — он добавлен по коду только с копией. Чтобы обновить, добавьте его по коду или ссылке заново.";
            if (isCur && S.loadedFor === p.id && !force) { if (cb) cb(null); return; }
            if (force) warn(msg);
            if (isCur && S.loadedFor !== p.id) S.loadError = msg;
            if (cb) cb(msg);
            return;
        }
        if (!force && fresh && (!isCur || S.loadedFor === p.id)) { if (cb) cb(null); return; }
        if (hasOwn(S.loads, p.id)) {
            var waiting = S.loads[p.id];
            if (force) waiting.force = true;
            if (cb) waiting.callbacks.push(cb);
            return;
        }
        var gen = ++S.loadGen;
        var entry = { gen: gen, callbacks: cb ? [cb] : [], force: !!force };
        S.loads[p.id] = entry;
        http(p.url, 30000, function (err, text) {
            if (!hasOwn(S.loads, p.id) || S.loads[p.id] !== entry || entry.gen !== gen) return;
            delete S.loads[p.id];
            if (!findPlaylist(p.id)) { flushCallbacks(entry, "Плейлист удалён"); return; }
            var curNow = S.curId === p.id;
            if (err || !/#EXTINF/i.test(text || "")) {
                var emsg = err || "По этой ссылке не плейлист M3U.";
                if (curNow && S.loadedFor !== p.id) S.loadError = emsg;
                if (entry.force) warn("Не удалось обновить плейлист «" + p.name + "»: " + emsg);
                flushCallbacks(entry, (curNow && S.loadedFor === p.id) ? null : emsg);
                return;
            }
            if (Store.set("raw." + p.id, text)) {
                Store.set("rawtime." + p.id, Date.now());
            } else if (entry.force) {
                warn("Плейлист большой и не помещается в память телевизора — кэш не обновлён, но каналы загружены.");
            }
            S.loadTimes[p.id] = Date.now();
            var wasLoaded = S.loadedFor === p.id;
            if (curNow) {
                applyPlaylist(text, p.id);
                if (entry.force) okMsg("Плейлист обновлён: " + S.channels.length + " каналов");
                else if (!wasLoaded) info("Плейлист «" + p.name + "»: каналов — " + S.channels.length);
            } else if (entry.force) {
                okMsg("Плейлист «" + p.name + "» обновлён: каналов — " + parseM3u(text).channels.length);
            }
            flushCallbacks(entry, null);
        });
    }

    /* ============================ EPG ============================ */
    /** Программа передач с veeiptv.duckdns.org/epg; меню её не ждёт. */
    function loadEpg(force) {
        if (S.epgLoading) return;
        if (!force && S.epgIndex && S.epgNow) return;
        S.epgLoading = true;
        var pending = 2;
        function done() { if (--pending <= 0) S.epgLoading = false; }
        httpJson(EPG_ROOT + "index.json", 20000, function (err, d) {
            if (!err && validEpgIndex(d)) { S.epgIndex = d; bindEpg(); }
            done();
        });
        httpJson(EPG_ROOT + "now.json", 20000, function (err, d) {
            if (!err && validEpgNow(d)) S.epgNow = d.d;
            done();
        });
    }
    function startEpgTimer() {
        if (S.epgTimer) return;
        S.epgTimer = setInterval(function () { loadEpg(true); }, EPG_REFRESH_MS);
    }
    /** Сопоставление каналов с программой: tvg-id, название, «Канал +2». */
    function bindEpg() {
        var ix = S.epgIndex, i, ch, k, m;
        if (!ix || !S.loaded) return;
        for (i = 0; i < S.channels.length; i++) {
            ch = S.channels[i];
            ch.epgId = null;
            ch.epgShift = 0;
            if (ch.tvgId && isObj(ix.i) && hasOwn(ix.i, ch.tvgId.toLowerCase())) {
                ch.epgId = ix.i[ch.tvgId.toLowerCase()];
                continue;
            }
            if (ch.tvgId && isObj(ix.i) && hasOwn(ix.i, ch.tvgId)) {
                ch.epgId = ix.i[ch.tvgId];
                continue;
            }
            if (!isObj(ix.n)) continue;
            k = epgNorm(ch.name);
            if (hasOwn(ix.n, k)) { ch.epgId = ix.n[k]; continue; }
            m = /^(.+?)\+(\d{1,2})$/.exec(k);
            if (m && hasOwn(ix.n, m[1])) {
                ch.epgId = ix.n[m[1]];
                ch.epgShift = parseInt(m[2], 10) * 60;
            }
        }
    }
    function shiftEntries(list, shift) {
        if (!shift) return list;
        var out = [], i;
        for (i = 0; i < list.length; i++) out.push([list[i][0] + shift].concat(list[i].slice(1)));
        return out;
    }
    function briefEpg(ch) {
        if (ch.epgId == null || !S.epgNow || !hasOwn(S.epgNow, String(ch.epgId))) return null;
        return shiftEntries(S.epgNow[String(ch.epgId)], ch.epgShift || 0);
    }
    function nowNextFor(ch) {
        var list = briefEpg(ch);
        return list ? nowNext(list, nowMin()) : null;
    }
    function channelLogo(ch) {
        if (ch.logo) return ch.logo;
        var ix = S.epgIndex;
        if (ch.epgId != null && ix && isObj(ix.ic) && hasOwn(ix.ic, String(ch.epgId))) {
            return (ix.ip || "") + ix.ic[String(ch.epgId)];
        }
        return null;
    }
    /** Полная программа канала по дням (с описаниями), кэш на 12 каналов. */
    function loadFullEpg(ch, cb) {
        var id = ch.epgId;
        if (id == null) { cb(null); return; }
        if (hasOwn(S.epgFull, String(id))) { cb(shiftEntries(S.epgFull[String(id)], ch.epgShift || 0)); return; }
        httpJson(EPG_ROOT + "c/" + encodeURIComponent(id) + ".json", 20000, function (err, d) {
            if (err || !validEpgList(d)) { cb(null); return; }
            S.epgFull[String(id)] = d;
            S.epgFullOrder.push(String(id));
            if (S.epgFullOrder.length > 12) delete S.epgFull[S.epgFullOrder.shift()];
            cb(shiftEntries(d, ch.epgShift || 0));
        });
    }


    /* ===================== Воспроизведение ===================== */
    function playerMode() {
        var m = S.settings.player;
        if (m === "ext" && !ANDROID) m = "hls";
        return (m === "native" || m === "ext") ? m : "hls";
    }
    function isExtChannel(ch) { return ANDROID && !!S.extCh[ch.key]; }
    function canSeek(ch) {
        return ch.catchupDays > 0 && playerMode() === "hls" && !isExtChannel(ch);
    }
    /** Самый ранний момент архива: провайдер хранит календарные дни. */
    function oldestArchiveMin(ch) {
        if (!(ch.catchupDays > 0)) return nowMin();
        return Math.max(midnight(-(ch.catchupDays - 1)), nowMin() - ch.catchupDays * DAY_MIN) + 1;
    }
    function hasRecord(ch, entry) {
        var n = nowMin();
        return ch.catchupDays > 0 && entry[0] < n - 1 && entry[0] >= oldestArchiveMin(ch) - 1;
    }
    /** Шкала эфира: текущая передача (без программы — последний час). */
    function liveTimeline(ch) {
        var nn = nowNextFor(ch), t = nowMin();
        return nn && nn.cur ? { ts: nn.cur[0], te: nn.cur[0] + nn.cur[1], live: 1 }
                            : { ts: t - 60, te: t, live: 1 };
    }
    function extLaunch(item, url) {
        item.action = "system:tvx:launch:org.videolan.vlc";
        item.data = { uri: url, type: "video/*",
            component: { "package": "org.videolan.vlc",
                         "class": "org.videolan.vlc.gui.video.VideoPlayerActivity" } };
        return item;
    }
    /**
     * Действие воспроизведения в пункт списка/панели.
     * По умолчанию HLS.js через наш видеоплагин (HEVC/AC-3, запасные линии,
     * часы, кнопки пульта, перемотка архива). Линии, которые браузер не
     * загрузит (RuTube/НТВ), уходят встроенному плееру MSX.
     * timeline: {ts, te, live} в минутах — шкала эфира/записи.
     */
    function setPlay(item, url, ch, timeline) {
        var mode = playerMode();
        if (mode === "ext" || isExtChannel(ch)) return extLaunch(item, url);
        var web = [url], nat = [], i, all;
        if (mode === "hls" && ch && url === ch.url) {
            all = [url].concat(ch.alt || []);
            web = [];
            for (i = 0; i < all.length; i++) (webBlocked(all[i]) ? nat : web).push(all[i]);
        }
        if (mode !== "hls" || !web.length) {
            item.action = "video:" + (web.length ? url : nat[0]);
            return item;
        }
        var q = BASE + "video.html?url=" + encodeURIComponent(web[0]);
        if (web.length > 1) q += "&alt=" + encodeURIComponent(web.slice(1).join(" "));
        if (nat.length) q += "&nat=" + encodeURIComponent(nat[0]);
        if (S.settings.clock) q += "&clk=" + S.settings.clockPos;
        if (ch.userAgent) q += "&ua=" + encodeURIComponent(ch.userAgent);
        if (ch.referrer) q += "&ref=" + encodeURIComponent(ch.referrer);
        q += "&keys=1" + (timeline && !timeline.live ? "&arc=1" : "");
        if (timeline && canSeek(ch)) {
            var ts = Math.max(timeline.ts, oldestArchiveMin(ch));
            q += "&tl=1&ts=" + ts * 60 + "&te=" + timeline.te * 60 +
                 (timeline.live ? "&live=1" : "") +
                 "&lu=" + encodeURIComponent(ch.url) +
                 (ch.catchup ? "&ct=" + encodeURIComponent(ch.catchup) : "") +
                 (ch.catchupSource ? "&cs=" + encodeURIComponent(ch.catchupSource) : "");
        }
        item.action = "video:plugin:" + q;
        return item;
    }
    function seekButtons(props) {
        props["button:rewind:icon"] = "fast-rewind";
        props["button:rewind:action"] = "player:seek:-60";
        props["button:forward:icon"] = "fast-forward";
        props["button:forward:action"] = "player:seek:+60";
    }
    function nowNextText(ch) {
        var nn = nowNextFor(ch), s = "";
        if (nn && nn.cur) {
            s += "{col:msx-white}Сейчас " + fmtTime(nn.cur[0]) + "–" +
                 fmtTime(nn.cur[0] + nn.cur[1]) + "{col}  " + esc(nn.cur[2]);
        }
        if (nn && nn.next) {
            s += (s ? "{br}" : "") + "{col:msx-white}Далее " + fmtTime(nn.next[0]) +
                 "{col}  " + esc(nn.next[2]);
        }
        return s || "Нет программы передач";
    }
    /** Свойства плеера MSX для прямого эфира: ★, скрыть, программа, перемотка. */
    function liveProps(ch, idx) {
        var logo = channelLogo(ch), p = {
            "musetv:ch": String(idx),
            "musetv:live": "1",
            "control:type": "extended",
            "trigger:background": "interaction:commit:message:bgexit",
            "trigger:foreground": "player:commit:message:fg",
            "trigger:player": "player:commit:message:pl",
            "button:speed:display": "true",
            "button:speed:icon": "visibility-off",
            "button:speed:action": "interaction:commit:message:hide." + idx,
            "info:headline": esc(ch.name),
            "info:text": nowNextText(ch),
            "label:extension": "{ico:msx-red:fiber-manual-record} Эфир",
            "button:content:icon": "event-note",
            "button:content:action": "panel:" + req("epg." + idx + ".0"),
            "button:restart:icon": S.favSet[ch.key] ? "star" : "star-border",
            "button:restart:action": "interaction:commit:message:fav." + idx,
            "button:rewind:display": canSeek(ch) ? "true" : "false",
            "button:forward:display": canSeek(ch) ? "true" : "false",
            "button:play_pause:display": "true"
        };
        seekButtons(p);
        if (logo) { p["info:image"] = logo; p["info:size"] = "small"; p["info:round"] = "false"; }
        return p;
    }
    function archiveProps(ch, idx, entry) {
        var logo = channelLogo(ch), off = dayOffsetOf(entry[0]), p = {
            "musetv:ch": String(idx),
            "control:type": "extended",
            "trigger:background": "interaction:commit:message:bgexit",
            "trigger:foreground": "player:commit:message:fg",
            "trigger:player": "player:commit:message:pl",
            "button:speed:display": "true",
            "button:speed:icon": "visibility-off",
            "button:speed:action": "interaction:commit:message:hide." + idx,
            "info:headline": esc(ch.name) + " — " + dayLabel(off).toLowerCase() + " " +
                fmtTime(entry[0]) + "–" + fmtTime(entry[0] + entry[1]),
            "info:text": "{col:msx-white}" + esc(entry[2]) + "{col}" +
                (entry[3] ? "{br}" + esc(entry[3]) : ""),
            "label:extension": "{ico:history} Архив",
            "button:content:icon": "event-note",
            "button:content:action": "panel:" + req("epg." + idx + "." + off),
            "button:play_pause:display": "true"
        };
        seekButtons(p);
        if (logo) { p["info:image"] = logo; p["info:size"] = "small"; p["info:round"] = "false"; }
        return p;
    }

    /* ===================== Списки каналов ===================== */
    function visibleIndices(indices) {
        if (S.settings.showHidden) return indices.slice();
        var out = [], i, ch;
        for (i = 0; i < indices.length; i++) {
            ch = S.channels[indices[i]];
            if (ch && !S.hidden[ch.key] && !S.hiddenGroups[ch.group]) out.push(indices[i]);
        }
        return out;
    }
    function allIndices() {
        var out = [], i;
        for (i = 0; i < S.channels.length; i++) out.push(i);
        return visibleIndices(out);
    }
    function indicesByKeys(keys) {
        var out = [], i;
        for (i = 0; i < keys.length; i++) {
            if (hasOwn(S.byKey, keys[i])) out.push(S.byKey[keys[i]]);
        }
        return visibleIndices(out);
    }
    function favIndices() {
        // Избранное показываем целиком, даже если канал скрыт из общих списков.
        var out = [], i;
        for (i = 0; i < S.fav.length; i++) {
            if (hasOwn(S.byKey, S.fav[i])) out.push(S.byKey[S.fav[i]]);
        }
        return out;
    }
    function catIndices(name) {
        var i;
        for (i = 0; i < S.groups.length; i++) {
            if (S.groups[i].name === name) return visibleIndices(S.groups[i].indices);
        }
        return [];
    }
    function visibleGroupCounts() {
        var counts = dict(), vis = allIndices(), i;
        for (i = 0; i < vis.length; i++) {
            var g = S.channels[vis[i]].group;
            counts[g] = (counts[g] || 0) + 1;
        }
        return { counts: counts, total: vis.length };
    }

    function channelTitle(idx, number) {
        var ch = S.channels[idx];
        var t = number + ". " + esc(ch.name) + (S.favSet[ch.key] ? " {ico:msx-yellow:star}" : "");
        if (isExtChannel(ch) && playerMode() !== "ext") t += " {ico:msx-white-soft:open-in-new}";
        return t;
    }
    function channelItem(idx, number) {
        var ch = S.channels[idx], nn = nowNextFor(ch), t = nowMin(), logo = channelLogo(ch);
        var item = {
            id: "c" + idx,
            title: channelTitle(idx, number),
            titleFooter: nn && nn.cur
                ? "{col:msx-white-soft}" + fmtTime(nn.cur[0]) + "{col} " + esc(nn.cur[2])
                : (ch.catchupDays > 0 ? "{ico:history} архив " + ch.catchupDays + " дн." : ""),
            image: logo || null,
            imageFiller: "fit",
            playerLabel: number + ". " + esc(ch.name),
            properties: liveProps(ch, idx),
            selection: { action: "interaction:commit", data: { a: "sel", i: idx } }
        };
        setPlay(item, ch.url, ch, liveTimeline(ch));
        if (!logo) item.icon = "live-tv";
        if (nn && nn.cur) {
            item.progress = Math.max(0, Math.min(1, (t - nn.cur[0]) / nn.cur[1]));
        }
        if (S.lastKey && ch.key === S.lastKey) item.focus = true;
        // OK сначала приходит к нам: короткое — смотреть, долгое — избранное.
        item.play = item.action;
        item.playData = item.data;
        item.action = "interaction:commit";
        item.data = { a: "ok", i: idx, key: ch.key };
        return item;
    }
    /** Колонка справа: логотип и программа выбранного канала. */
    function sideData(idx) {
        var ch = S.channels[idx], nn, t = nowMin(), parts = [], logo;
        if (!ch) return null;
        nn = nowNextFor(ch);
        logo = channelLogo(ch);
        parts.push("{col:msx-white-soft}" + esc(ch.group || "") + "{col}");
        if (nn && nn.cur) {
            parts.push("{br}{ico:msx-red:fiber-manual-record} {col:msx-white}Сейчас " +
                fmtTime(nn.cur[0]) + "–" + fmtTime(nn.cur[0] + nn.cur[1]) + "{col}");
            parts.push("{br}" + esc(nn.cur[2]));
            parts.push("{br}{col:msx-white-soft}идёт " + fmtDur(t - nn.cur[0]) +
                " из " + fmtDur(nn.cur[1]) + "{col}");
        }
        if (nn && nn.next) {
            parts.push("{br}{br}{col:msx-white}Далее " + fmtTime(nn.next[0]) +
                "{col}{br}" + esc(nn.next[2]));
        }
        if (!nn || (!nn.cur && !nn.next)) parts.push("{br}{br}Нет программы передач");
        if (ch.catchupDays > 0) {
            parts.push("{br}{br}{ico:history} Архив " + ch.catchupDays +
                " дн. — кнопка программы в плеере");
        }
        return { headline: esc(ch.name), text: parts.join(""), image: logo };
    }
    function sideItems(idx) {
        var d = sideData(idx) || { headline: "", text: "", image: null };
        return [
            { id: "sidelogo", type: "space", layout: "7,0,5,2", offset: "0.2,0,-0.2,0",
              color: THEME.logo, image: d.image || null, imageFiller: "fit",
              icon: d.image ? null : "live-tv" },
            { id: "side", type: "space", layout: "7,2,5,4", offset: "0.2,0,-0.2,0",
              color: THEME.panel, headline: d.headline, text: d.text }
        ];
    }
    function sideInfo(idx) {
        var d = sideData(idx);
        if (!d) return;
        act("update:content:underlay:sidelogo", { image: d.image || null, icon: d.image ? null : "live-tv" });
        act("update:content:underlay:side", { headline: d.headline, text: d.text });
    }
    /** Список каналов целиком, без страниц: номера, колонка справа, фокус
        на последнем канале. */
    function channelList(title, indices, emptyText) {
        var items = [], i, focusIdx = -1;
        for (i = 0; i < indices.length; i++) {
            items.push(channelItem(indices[i], i + 1));
            if (S.lastKey && S.channels[indices[i]].key === S.lastKey) focusIdx = indices[i];
        }
        S.shownList = items;
        if (!items.length) {
            items.push({ type: "button", icon: "info",
                         title: emptyText || "Каналов нет", action: "back" });
            S.shownList = items;
        }
        return {
            type: "list", headline: title, extension: CLOCK_LABEL, cache: false,
            background: THEME.bg,
            template: { layout: "0,0,7,1", color: THEME.card, imageWidth: 1.3,
                        imageFiller: "fit", progressColor: THEME.bar,
                        progressBackColor: THEME.barBack, progress: -1 },
            underlay: { items: sideItems(focusIdx >= 0 ? focusIdx : indices[0]) },
            items: items
        };
    }
    function listContent(key) {
        var i, vis, found;
        if (key === "fav") {
            return channelList("Избранное", favIndices(),
                "Избранное пусто: долгое OK на канале — добавить");
        }
        if (key === "all") return channelList("Все каналы", allIndices());
        if (key === "search") {
            found = visibleIndices(searchChannels(S.channels, S.lastQuery));
            return channelList("Поиск: " + esc(S.lastQuery), found, "Ничего не найдено");
        }
        if (key.indexOf("g") === 0) {
            var gi = parseInt(key.substring(1), 10);
            var g = S.groups[gi];
            if (!g) return channelList("Категория", [], "Категория не найдена");
            return channelList(esc(g.name), catIndices(g.name));
        }
        vis = allIndices();
        return channelList("Все каналы", vis);
    }

    /** Долгое OK: пульт при удержании повторяет нажатия. Ждём 750 мс:
        были повторы — избранное, нет — смотрим канал со всем списком. */
    function okPress(idx, key) {
        var now = Date.now();
        if (S.okState.idx === idx && now < S.okState.until) {
            S.okState.n++;
            S.okState.until = now + 400;
            return;
        }
        S.okState = { idx: idx, n: 1, until: now + 750 };
        setTimeout(function () {
            if (S.okState.idx !== idx) return;
            var ch = S.channels[idx];
            if (!ch || (key && ch.key !== key)) return;
            if (S.okState.n > 1) toggleFav(idx, true);
            else playFromList(idx);
        }, 750);
    }
    function playFromList(idx) {
        var items = [], i, src, item, start = null;
        for (i = 0; i < S.shownList.length; i++) {
            src = S.shownList[i];
            if (!src.play) continue;
            item = { title: src.title, playerLabel: src.playerLabel, image: src.image,
                     icon: src.icon, properties: src.properties,
                     action: src.play, data: src.playData };
            if (src.id === "c" + idx) { item.focus = true; start = src; }
            items.push(item);
        }
        if (!start) return;
        if (!/^(video|audio):/.test(start.play)) { act(start.play, start.playData); return; }
        act("playlist:data", { items: items });
    }
    function toggleFav(idx, fromList) {
        var ch = S.channels[idx], i, on;
        if (!ch) return;
        i = S.fav.indexOf(ch.key);
        if (i >= 0) { S.fav.splice(i, 1); on = false; }
        else { S.fav.push(ch.key); on = true; }
        rebuildFavSet();
        saveUserData();
        okMsg((on ? "Добавлено в избранное: " : "Убрано из избранного: ") + ch.name);
        if (fromList) {
            var k, num = idx + 1;
            for (k = 0; k < S.shownList.length; k++) {
                if (S.shownList[k].id === "c" + idx) {
                    num = parseInt(S.shownList[k].title, 10) || num;
                    S.shownList[k].title = channelTitle(idx, num);
                }
            }
            act("update:content:c" + idx, { title: channelTitle(idx, num) });
        }
        act("reload:menu");
    }
    /** Поставить канал idx на номер n в избранном; занявший номер уходит
        следующим, остальные сдвигаются. */
    function favSetNumber(idx, n, otherIdx) {
        var ids = favIndices(), rest = [], i, order, ch = S.channels[idx];
        for (i = 0; i < ids.length; i++) {
            if (ids[i] !== idx && ids[i] !== otherIdx) rest.push(ids[i]);
        }
        order = [idx];
        if (otherIdx != null && otherIdx >= 0 && otherIdx !== idx) order.push(otherIdx);
        n = Math.max(1, Math.min(n, rest.length + 1));
        rest.splice.apply(rest, [n - 1, 0].concat(order));
        // Каналы избранного, которых сейчас нет в плейлисте, — в конец.
        var present = dict(), newFav = [];
        for (i = 0; i < rest.length; i++) {
            newFav.push(S.channels[rest[i]].key);
            present[S.channels[rest[i]].key] = true;
        }
        for (i = 0; i < S.fav.length; i++) {
            if (!present[S.fav[i]] && !hasOwn(S.byKey, S.fav[i])) newFav.push(S.fav[i]);
        }
        S.fav = newFav;
        rebuildFavSet();
        saveUserData();
        return n;
    }


    /* ===================== Экраны ===================== */
    function errorContent(text) {
        var items = [
            { icon: "error", label: esc(text) },
            { icon: "refresh", label: "Повторить", action: "reload:menu" },
            { icon: "playlist-play", label: "Плейлисты", action: "content:" + req("pls") }
        ];
        return { type: "list", headline: "Ошибка", extension: CLOCK_LABEL, cache: false,
                 background: THEME.bg,
                 template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    function menuData() {
        var p = curPlaylist(), menu = [], i;
        if (!p) {
            return { name: "Muse TV", version: VERSION, headline: "Muse TV",
                     extension: CLOCK_LABEL, flag: "musetv", background: THEME.bg,
                     style: "flat-separator",
                     menu: [
                         { icon: "add", label: "Добавить плейлист", data: req("kbd.add") },
                         { icon: "vpn-key", label: "Или ввести код", data: req("kbd.code") },
                         { icon: "help-outline", label: "О программе", data: req("about") }
                     ] };
        }
        if (isLoadedCur()) {
            var vc = visibleGroupCounts();
            var favCount = favIndices().length;
            if (favCount) {
                menu.push({ icon: "star", label: "Избранное",
                            extensionLabel: String(favCount), data: req("list.fav") });
            }
            menu.push({ icon: "live-tv", label: "Все каналы",
                        extensionLabel: String(vc.total), data: req("list.all") });
            menu.push({ type: "separator", label: "Категории" });
            for (i = 0; i < S.groups.length; i++) {
                var g = S.groups[i];
                if (!vc.counts[g.name]) continue;
                if (!S.settings.showHidden && S.hiddenGroups[g.name]) continue;
                menu.push({ icon: "folder", label: esc(g.name),
                            extensionLabel: String(vc.counts[g.name]),
                            data: req("list.g" + i) });
            }
            menu.push({ type: "separator" });
            menu.push({ icon: "search", label: "Поиск", data: req("kbd.search") });
        } else {
            menu.push({ icon: "error", label: "Плейлист не загружен",
                        data: errorContent(S.loadError || "Загрузка…") });
        }
        menu.push({ icon: "playlist-play", label: "Плейлисты",
                    extensionLabel: esc(p.name), data: req("pls") });
        menu.push({ icon: "settings", label: "Настройки", data: req("settings") });
        return { name: "Muse TV", version: VERSION, headline: esc(p.name),
                 extension: CLOCK_LABEL, flag: "musetv", background: THEME.bg,
                 style: "flat-separator", menu: menu };
    }

    /** Программа канала панелью по дням: эфир, записи, будущие передачи. */
    function epgPanel(idx, off, cb) {
        var ch = S.channels[idx];
        if (!ch) { cb(errorContent("Канал не найден — список устарел")); return; }
        loadFullEpg(ch, function (list) {
            var items = [], from = midnight(off), to = midnight(off + 1), t = nowMin(),
                i, e, live, rec, focused = false;
            var favNum = S.favSet[ch.key] || 0;
            if (ANDROID && playerMode() !== "ext") {
                if (!isExtChannel(ch)) {
                    items.push(extLaunch({ icon: "open-in-new",
                        label: "Смотреть во внешнем плеере (VLC)" }, ch.url));
                }
                items.push({ id: "extch",
                    icon: isExtChannel(ch) ? "check-box" : "check-box-outline-blank",
                    label: "Всегда открывать этот канал в VLC",
                    action: "interaction:commit", data: { a: "extch", i: idx } });
            }
            items.push({ id: "fav", icon: favNum ? "star" : "star-border",
                label: favNum ? "Убрать из избранного" : "Добавить в избранное",
                action: "interaction:commit", data: { a: "fav", i: idx } });
            if (favNum > 1) {
                items.push({ icon: "arrow-upward",
                    label: "Избранное: выше (сейчас № " + favNum + ")",
                    action: "interaction:commit", data: { a: "favmove", i: idx, d: -1 } });
            }
            var favTotal = favIndices().length;
            if (favNum && favNum < favTotal) {
                items.push({ icon: "arrow-downward",
                    label: "Избранное: ниже (сейчас № " + favNum + ")",
                    action: "interaction:commit", data: { a: "favmove", i: idx, d: 1 } });
            }
            if (off > -7) {
                items.push({ icon: "chevron-left", label: "← " + dayLabel(off - 1),
                    action: "panel:" + req("epg." + idx + "." + (off - 1)) });
            }
            if (!list) {
                items.push({ icon: "info", label: "Нет программы передач для этого канала" });
            } else {
                for (i = 0; i < list.length; i++) {
                    e = list[i];
                    if (e[0] + e[1] <= from || e[0] >= to) continue;
                    live = e[0] <= t && t < e[0] + e[1];
                    rec = !live && hasRecord(ch, e);
                    var item = {
                        label: "{col:msx-white-soft}" + fmtTime(e[0]) + "{col}  " + esc(e[2]),
                        extensionIcon: live ? "msx-red:fiber-manual-record"
                            : rec ? "history" : e[0] > t ? "schedule" : "blank"
                    };
                    if (live) {
                        setPlay(item, ch.url, ch, liveTimeline(ch));
                        item.playerLabel = esc(ch.name);
                        item.properties = liveProps(ch, idx);
                    } else if (rec) {
                        setPlay(item, archiveUrl(ch, e[0] * 60, e[1] * 60), ch,
                                { ts: e[0], te: e[0] + e[1] });
                        item.playerLabel = esc(ch.name) + " — " + esc(e[2]);
                        item.properties = archiveProps(ch, idx, e);
                    } else if (e[0] > t) {
                        item.action = "info:Передача начнётся " +
                            dayLabel(off).toLowerCase() + " в " + fmtTime(e[0]);
                    } else {
                        item.action = "info:Записи этой передачи нет в архиве";
                    }
                    if (!focused && (live || (off !== 0 && i === 0) ||
                            (off === 0 && e[0] + e[1] > t))) {
                        item.focus = true;
                        focused = true;
                    }
                    items.push(item);
                }
            }
            if (off < 2) {
                items.push({ icon: "chevron-right", label: dayLabel(off + 1) + " →",
                    action: "panel:" + req("epg." + idx + "." + (off + 1)) });
            }
            items.push({ icon: "visibility-off", label: "Скрыть канал",
                action: "interaction:commit", data: { a: "hidech", i: idx } });
            cb({ headline: esc(ch.name) + " — " + dayLabel(off), cache: false,
                 background: THEME.bg,
                 template: { type: "control", layout: "0,0,8,1" }, items: items });
        });
    }

    function playlistsContent() {
        var items = [], i, p, cur = curPlaylist();
        for (i = 0; i < S.playlists.length; i++) {
            p = S.playlists[i];
            items.push({
                icon: cur && p.id === cur.id ? "radio-button-checked" : "radio-button-unchecked",
                label: esc(p.name),
                extensionLabel: cur && p.id === cur.id ? "открыт" : "",
                action: "panel:" + req("plmenu." + p.id)
            });
        }
        items.push({ icon: "add", label: "Добавить плейлист", action: "content:" + req("kbd.add") });
        items.push({ icon: "vpn-key", label: "Или ввести код", action: "content:" + req("kbd.code") });
        return { type: "list", headline: "Плейлисты", extension: CLOCK_LABEL, cache: false,
                 background: THEME.bg,
                 template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    function playlistMenu(id) {
        var p = findPlaylist(id), cur = id === S.curId, items = [];
        if (!p) return errorContent("Плейлист не найден");
        if (!cur) {
            items.push({ icon: "play-arrow", label: "Открыть",
                action: "interaction:commit", data: { a: "plopen", id: id } });
        } else {
            items.push({ icon: "refresh", label: "Обновить",
                action: "interaction:commit", data: { a: "plreload", id: id } });
        }
        if (!cur) {
            items.push({ icon: "refresh", label: "Обновить в фоне",
                action: "interaction:commit", data: { a: "plreload", id: id } });
        }
        items.push({ icon: "edit", label: "Переименовать", action: "content:" + req("kbd.name." + id) });
        items.push({ icon: "link", label: "Изменить ссылку", action: "content:" + req("kbd.url." + id) });
        items.push({ icon: "delete", label: "Удалить", action: "panel:" + req("pldel." + id) });
        return { headline: esc(p.name), cache: false, background: THEME.bg,
                 template: { type: "control", layout: "0,0,8,1" }, items: items };
    }

    function settingsContent() {
        var hc = 0, hg = 0, k;
        for (k in S.hidden) if (hasOwn(S.hidden, k)) hc++;
        for (k in S.hiddenGroups) if (hasOwn(S.hiddenGroups, k)) hg++;
        return {
            type: "list", headline: "Настройки", extension: CLOCK_LABEL, cache: false,
            background: THEME.bg,
            template: { type: "control", layout: "0,0,12,1" },
            items: [
                { icon: "folder", label: "Скрыть / показать категории",
                  extensionLabel: hg ? "скрыто " + hg : "",
                  action: "content:" + req("hidegroups") },
                { icon: "visibility-off", label: "Скрытые каналы",
                  extensionLabel: String(hc), action: "content:" + req("hiddench") },
                { icon: "star", label: "Редактировать избранное",
                  extensionLabel: String(favIndices().length),
                  action: "content:" + req("favedit") },
                { id: "clock", icon: "schedule", label: "Часы на экране плеера",
                  extensionLabel: S.settings.clock ? "вкл" : "выкл",
                  action: "interaction:commit", data: { a: "clock" } },
                { id: "clockpos", icon: "open-with", label: "Где показывать часы",
                  extensionLabel: CLOCK_POS_NAMES[S.settings.clockPos],
                  action: "interaction:commit", data: { a: "clockpos" } },
                { id: "player", icon: "smart-display", label: "Видеоплеер",
                  extensionLabel: PLAYER_NAMES[playerMode()],
                  action: "interaction:commit", data: { a: "player" } },
                { icon: "refresh", label: "Обновить плейлист",
                  action: "interaction:commit", data: { a: "plreload" } },
                { icon: "event-note", label: "Обновить программу передач",
                  action: "interaction:commit", data: { a: "epgreload" } },
                { icon: "help-outline", label: "О программе",
                  action: "content:" + req("about") },
                { icon: "delete", label: "Сбросить всё",
                  action: "panel:" + req("resetconfirm") }
            ]
        };
    }
    function favEditContent() {
        var ids = favIndices(), items = [], i, ch;
        for (i = 0; i < ids.length; i++) {
            ch = S.channels[ids[i]];
            items.push({
                label: "{col:msx-white-soft}" + (i + 1) + ".{col} " + esc(ch.name),
                extensionIcon: "dialpad",
                action: "content:" + req("kbd.favnum." + ids[i])
            });
        }
        if (!items.length) {
            items.push({ icon: "info",
                label: "Избранное пусто: долгое OK на канале или кнопка ★ в плеере",
                action: "back" });
        }
        return { type: "list", headline: "Избранное: OK — задать номер",
                 extension: CLOCK_LABEL, cache: false, background: THEME.bg,
                 template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    function favConfirmContent(idx, n, otherIdx) {
        var a = esc(S.channels[idx].name), b = esc(S.channels[otherIdx].name);
        return {
            type: "list", headline: "Номер " + n + " занят", extension: CLOCK_LABEL,
            cache: false, background: THEME.bg, reuse: false, restore: false,
            template: { type: "control", layout: "0,0,12,1" },
            items: [
                { type: "space", layout: "0,0,12,2",
                  text: "Под номером " + n + " сейчас «" + b + "».{br}Поставить «" + a +
                        "» на № " + n + ", а «" + b + "» — следующим (№ " + (n + 1) + ")?" },
                { layout: "0,2,12,1", icon: "done", label: "Да, поставить на № " + n,
                  action: "interaction:commit",
                  data: { a: "favnum", i: idx, n: n, o: otherIdx } },
                { layout: "0,3,12,1", icon: "close", label: "Отмена — ввести другой номер",
                  action: "interaction:commit", data: { a: "favcancel" } }
            ]
        };
    }
    function hideGroupsContent() {
        var items = [{ icon: "done", label: "Готово — обновить меню",
                       action: "[back|reload:menu]" }], i, g;
        for (i = 0; i < S.groups.length; i++) {
            g = S.groups[i];
            items.push({
                id: "hg" + i, label: esc(g.name),
                extensionIcon: S.hiddenGroups[g.name] ? "msx-red:visibility-off" : "visibility",
                action: "interaction:commit", data: { a: "tg", g: i }
            });
        }
        return { type: "list", headline: "Категории: OK — скрыть / показать",
                 extension: CLOCK_LABEL, cache: false, background: THEME.bg,
                 template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    function hiddenChannelsContent() {
        var items = [{ icon: "done", label: "Готово — обновить меню",
                       action: "[back|reload:menu]" }], k, idx;
        for (k in S.hidden) {
            if (!hasOwn(S.hidden, k) || !hasOwn(S.byKey, k)) continue;
            idx = S.byKey[k];
            items.push({ id: "hc" + idx, label: esc(S.channels[idx].name),
                extensionIcon: "msx-red:visibility-off",
                action: "interaction:commit", data: { a: "tc", i: idx } });
        }
        if (items.length === 1) {
            items.push({ icon: "info",
                label: "Скрытых каналов нет. Скрыть канал — в его программе передач" });
        }
        return { type: "list", headline: "Скрытые каналы: OK — вернуть / скрыть",
                 extension: CLOCK_LABEL, cache: false, background: THEME.bg,
                 template: { type: "control", layout: "0,0,12,1" }, items: items };
    }
    function aboutContent() {
        return {
            type: "pages", headline: "Muse TV " + VERSION, extension: CLOCK_LABEL,
            background: THEME.bg,
            pages: [{ items: [
                { type: "default", layout: "0,0,12,5", color: "msx-glass",
                  headline: "Управление",
                  text: [
                      "{ico:menu} Меню слева: избранное, все каналы, категории, поиск, плейлисты, настройки.{br}",
                      "{ico:live-tv} OK на канале — смотреть. Долгое OK — добавить / убрать из избранного.{br}",
                      "В плеере: ◄ ► — соседние каналы, ▲ — список, ▼ — программа, цифры — номер канала, OK — панель.{br}",
                      "{ico:event-note} Кнопка «программа» в панели — передачи по дням: ● эфир, {ico:history} запись, {ico:schedule} будущая.{br}",
                      "{ico:star} Избранное — кнопка ★ в панели плеера или долгое OK; номера — Настройки → «Редактировать избранное».{br}",
                      "{ico:visibility-off} Кнопка рядом с ⏏ в панели плеера — скрыть канал. «Назад» в плеере — выйти и остановить.{br}{br}",
                      "{ico:playlist-play} Плейлистов может быть несколько: ссылка или код вводятся с пульта.{br}{br}",
                      "Программа передач: epg.one, обновляется каждые 3 часа."
                  ] },
                { type: "button", layout: "0,5,3,1", icon: "arrow-back",
                  label: "Назад", action: "back" }
            ] }]
        };
    }


    /* ===================== Экранная клавиатура ===================== */
    var KB_LAYOUTS = {
        en: ["1234567890-.", "qwertyuiop/:", "asdfghjkl_?=", "zxcvbnm&%+@#"],
        ru: ["1234567890-.", "йцукенгшщзхъ", "фывапролджэё", "ячсмитьбю,!?"]
    };
    function kbStart(mode) {
        var parts = mode.split("."), pl;
        if (S.kb && S.kb.keep) { S.kb.keep = false; return; }
        S.kb = { mode: parts[0], id: parts[1] || "", val: "", shift: false,
                 lang: "en", focus: null, confirm: null, keep: false };
        pl = S.kb.id ? findPlaylist(S.kb.id) : null;
        if (S.kb.mode === "name") { S.kb.val = pl ? pl.name : ""; S.kb.lang = "ru"; }
        else if (S.kb.mode === "url") { S.kb.val = pl ? pl.url : ""; }
        else if (S.kb.mode === "search") { S.kb.lang = "ru"; }
        else if (S.kb.mode === "add") { S.kb.val = "http://"; }
    }
    function kbTitle() {
        var kb = S.kb;
        if (!kb) return "";
        if (kb.mode === "add") return "Новый плейлист: ссылка M3U";
        if (kb.mode === "name") return "Название плейлиста";
        if (kb.mode === "url") return "Ссылка на плейлист";
        if (kb.mode === "code") return "Код плейлиста (большие и маленькие буквы различаются)";
        if (kb.mode === "favnum") {
            var idx = parseInt(kb.id, 10), ch = S.channels[idx];
            var pos = ch ? favIndices().indexOf(idx) : -1;
            return ch ? "Номер в избранном для «" + esc(ch.name) + "» (сейчас " + (pos + 1) + ")"
                      : "Номер в избранном";
        }
        return "Поиск канала";
    }
    function kbShown() {
        var kb = S.kb, v = kb.val, max = 64, s = "", i;
        if (kb.mode === "code") {
            for (i = 0; i < v.length; i++) s += "•";
            v = s;
        }
        if (v.length > max) v = "…" + v.substring(v.length - max + 1);
        return "{col:msx-white}" + esc(v) + "{col}{txt:msx-white-soft:▏}";
    }
    function kbNumContent() {
        var items = [], d, c;
        items.push({ id: "kv", type: "space", layout: "3,0,6,1",
                     color: "msx-black-soft", text: kbShown() });
        for (d = 0; d < 10; d++) {
            c = d < 9 ? String(d + 1) : "0";
            items.push({ id: "n" + c, type: "button",
                layout: (3 + (d < 9 ? d % 3 : 1) * 2) + "," +
                        (1 + (d < 9 ? Math.floor(d / 3) : 3)) + ",2,1",
                label: c, action: "interaction:commit", data: { k: c, f: "n" + c } });
        }
        items.push({ id: "kback", type: "button", layout: "3,4,2,1", icon: "backspace",
                     action: "interaction:commit", data: { k: "bs", f: "kback" } });
        items.push({ id: "kok", type: "button", layout: "7,4,2,1", label: "Готово",
                     action: "interaction:commit", data: { k: "ok", f: "kok" } });
        items[1].focus = true;
        return { type: "pages", headline: kbTitle(), extension: CLOCK_LABEL,
                 cache: false, reuse: false, restore: false, background: THEME.bg,
                 pages: [{ items: items }] };
    }
    function kbContent() {
        var kb = S.kb;
        if (kb.mode === "favnum" && kb.confirm) {
            return favConfirmContent(kb.confirm.i, kb.confirm.n, kb.confirm.o);
        }
        if (kb.mode === "favnum") return kbNumContent();
        var rows = KB_LAYOUTS[kb.lang], items = [], y, x, c, id;
        var urlMode = kb.mode === "add" || kb.mode === "url";
        items.push({ id: "kv", type: "space", layout: "0,0,12,1",
                     color: "msx-black-soft", text: kbShown() });
        for (y = 0; y < 4; y++) {
            for (x = 0; x < 12; x++) {
                c = rows[y].charAt(x);
                if (kb.shift) c = c.toUpperCase();
                id = "k" + y + "_" + x;
                items.push({ id: id, type: "button", layout: x + "," + (y + 1) + ",1,1",
                             label: c, action: "interaction:commit",
                             data: { k: c, f: id } });
            }
        }
        function key(kid, layout, icon, label, k) {
            items.push({ id: kid, type: "button", layout: layout, icon: icon || null,
                         label: label || null, action: "interaction:commit",
                         data: { k: k, f: kid } });
        }
        key("kshift", "0,5,1,1", kb.shift ? "keyboard-capslock" : "keyboard-arrow-up", "", "shift");
        key("klang", "1,5,2,1", "", kb.lang === "en" ? "РУС" : "ENG", "lang");
        if (urlMode) key("khttp", "3,5,2,1", "", "http://", "http");
        else key("kdot", "3,5,2,1", "", ".  ( )", "dot");
        key("kspace", "5,5,3,1", "space-bar", "", " ");
        key("kback", "8,5,1,1", "backspace", "", "bs");
        key("kclear", "9,5,1,1", "clear", "", "clr");
        key("kok", "10,5,2,1", "", kb.mode === "search" ? "Найти" : "Готово", "ok");
        for (y = 0; y < items.length; y++) {
            if (items[y].id === kb.focus) items[y].focus = true;
        }
        return { type: "pages", headline: kbTitle(), extension: CLOCK_LABEL,
                 cache: false, reuse: false, restore: false, background: THEME.bg,
                 pages: [{ items: items }] };
    }
    function kbKey(k, focusId) {
        var kb = S.kb;
        if (!kb) return;
        if (k === "shift") {
            kb.shift = !kb.shift; kb.focus = focusId; kb.keep = true;
            act("reload:content");
            return;
        }
        if (k === "lang") {
            kb.lang = kb.lang === "en" ? "ru" : "en";
            kb.focus = focusId; kb.keep = true;
            act("reload:content");
            return;
        }
        if (k === "ok") { kbSubmit(); return; }
        if (k === "bs") kb.val = kb.val.substring(0, kb.val.length - 1);
        else if (k === "clr") kb.val = "";
        else if (k === "http") { if (!/^https?:\/\//i.test(kb.val)) kb.val = "http://" + kb.val; }
        else if (k === "dot") kb.val += ".";
        else if (kb.mode === "favnum" && kb.val.length >= 4) return;
        else kb.val += k;
        act("update:content:kv", { text: kbShown() });
    }
    function favBack(backs, msg) {
        act(backs > 1 ? "[back|back|reload:content]" : "[back|reload:content]");
        act("reload:menu");
        setTimeout(function () { okMsg(msg); }, 700);
    }
    function favNumSubmit(idx, n) {
        var ids, cnt, cur, other;
        if (!S.channels[idx]) { warn("Плейлист не загружен"); return; }
        ids = favIndices();
        cnt = ids.length;
        cur = ids.indexOf(idx);
        if (cur < 0) { warn("Канала уже нет в избранном"); return; }
        if (!(n >= 1)) { warn("Введите номер от 1 до " + cnt); return; }
        if (n > cnt) n = cnt + 1;
        if (n === cur + 1 || (n > cnt && cur === cnt - 1)) {
            favBack(1, "Номер не изменился");
            return;
        }
        if (n > cnt) {
            n = favSetNumber(idx, cnt, null);
            favBack(1, "«" + S.channels[idx].name + "» теперь последний, № " + n);
            return;
        }
        other = ids[n - 1];
        S.kb.confirm = { i: idx, n: n, o: other };
        S.kb.keep = true;
        act("reload:content");
    }
    function kbSubmit() {
        var kb = S.kb, v = trim(kb.val), i, p;
        if (kb.mode === "search") {
            if (!v) { warn("Введите часть названия канала"); return; }
            S.lastQuery = v;
            act("content:" + req("list.search"));
            return;
        }
        if (kb.mode === "favnum") { favNumSubmit(parseInt(kb.id, 10), parseInt(v, 10)); return; }
        if (kb.mode === "code") { addByCode(v); return; }
        if (kb.mode === "name") {
            if (!v) { warn("Название не может быть пустым"); return; }
            p = findPlaylist(kb.id);
            if (p) { p.name = v; savePlaylists(); }
            okMsg("Плейлист переименован");
            act("[back|reload:menu]");
            return;
        }
        if (!/^https?:\/\/[^\s\/]+\.[^\s]+/i.test(v)) {
            warn("Ссылка должна начинаться с http:// и вести на плейлист");
            return;
        }
        if (kb.mode === "url") {
            p = findPlaylist(kb.id);
            if (p) {
                invalidateLoad(p.id, "Ссылка изменена");
                p.url = v;
                savePlaylists();
                Store.del("raw." + p.id);
                Store.del("rawtime." + p.id);
                delete S.loadTimes[p.id];
                if (p.id === S.curId) {
                    clearChannels();
                    loadPlaylist(false, null);
                }
            }
            okMsg("Ссылка изменена");
            act("[back|reload:menu]");
            return;
        }
        addByUrl(v);
    }

    /* ===================== Добавление плейлистов ===================== */
    /**
     * Сохранить загруженный плейлист и сделать текущим. Тот же источник
     * (URL или код) не дублируется, а обновляется. Перенос: #PLAYLIST,
     * #X-SOURCE-URL и #X-FAV внутри текста учитываются.
     */
    function addPlaylist(name, url, text, opts) {
        opts = opts || {};
        var parsed = text ? parseM3u(text) : null;
        if (parsed) {
            if (!name && parsed.name) name = parsed.name;
            if (parsed.sourceUrl) url = parsed.sourceUrl;
        }
        url = trim(url || "");
        var existing = null, i, p;
        for (i = 0; i < S.playlists.length; i++) {
            p = S.playlists[i];
            if ((opts.codeId && p.codeId === opts.codeId) ||
                    (url && p.url && trim(p.url) === url)) { existing = p; break; }
        }
        var id, wasExisting = !!existing;
        if (existing) {
            id = existing.id;
            invalidateLoad(id, "Плейлист обновлён");
            if (name) existing.name = name;
            if (url) existing.url = url;
            if (opts.codeId) existing.codeId = opts.codeId;
        } else {
            id = "pl" + Date.now().toString(36);
            existing = { id: id, name: name || "Плейлист " + (S.playlists.length + 1), url: url };
            if (opts.codeId) existing.codeId = opts.codeId;
            S.playlists.push(existing);
        }
        S.curId = id;
        Store.set("cur", id);
        savePlaylists();
        clearChannels();
        loadUserData();
        if (text) {
            // Избранное из переноса — первым: кэш большой и может не влезть.
            var favNote = "";
            if (parsed && parsed.favUrls.length) {
                var byUrl = dict(), favKeys = [];
                for (i = 0; i < parsed.channels.length; i++) {
                    if (!hasOwn(byUrl, parsed.channels[i].url)) {
                        byUrl[parsed.channels[i].url] = parsed.channels[i].key;
                    }
                }
                for (i = 0; i < parsed.favUrls.length; i++) {
                    if (hasOwn(byUrl, parsed.favUrls[i])) favKeys.push(byUrl[parsed.favUrls[i]]);
                }
                if (favKeys.length) {
                    S.fav = favKeys;
                    rebuildFavSet();
                    favNote = Store.set("fav." + id, S.fav)
                        ? ", избранное: " + favKeys.length
                        : ", избранное НЕ сохранено (нет места)";
                }
            }
            if (Store.set("raw." + id, text)) {
                if (opts.freshCopy) Store.set("rawtime." + id, Date.now());
                else Store.del("rawtime." + id);
            }
            applyPlaylist(text, id);
            okMsg((wasExisting ? "Плейлист обновлён: " : "Плейлист добавлен: ") +
                  S.channels.length + " каналов" + favNote);
        }
        loadPlaylist(false, null);
        act("reload:menu");
        act("back");
    }
    function addByUrl(url) {
        info("Загрузка плейлиста…");
        http(url, 30000, function (err, text) {
            if (err || !/#EXTINF/i.test(text || "")) {
                warn("Не удалось загрузить плейлист: " + (err || "это не M3U"));
                return;
            }
            addPlaylist(null, url, text, { freshCopy: true });
        });
    }
    /** По коду: сначала свой msx/codes/, затем коды существующего
        приложения — старые коды продолжают работать. */
    function addByCode(code) {
        if (!code) { warn("Введите код"); return; }
        info("Проверка кода…");
        setTimeout(function () {
            var k;
            try { k = deriveCode(code); }
            catch (e) { warn("Не удалось проверить код"); return; }
            var urls = [BASE + "codes/" + k.id + ".txt",
                        CODES_FALLBACK + k.id + ".txt"];
            (function tryNext(n) {
                if (n >= urls.length) {
                    warn("Код не найден. Проверьте код и регистр букв.");
                    return;
                }
                http(urls[n] + "?t=" + Date.now(), 20000, function (err, text) {
                    if (err) { tryNext(n + 1); return; }
                    var data;
                    try { data = openCodeData(k.key, text); }
                    catch (e) { warn("Код не подошёл или файл повреждён."); return; }
                    if (!data.u && !data.m) { warn("В файле кода нет плейлиста."); return; }
                    info("Код принят. Загрузка плейлиста «" + (data.n || "") + "»…");
                    if (!data.u) {
                        addPlaylist(data.n || "Плейлист по коду", "", data.m, { codeId: k.id });
                        return;
                    }
                    http(data.u, 30000, function (err2, t2) {
                        // Сервер не даёт читать плейлист — берём копию из файла кода.
                        var src = (!err2 && /#EXTINF/i.test(t2 || "")) ? t2 : data.m;
                        if (!src) {
                            warn("Не удалось загрузить плейлист: " + (err2 || "это не M3U"));
                            return;
                        }
                        addPlaylist(data.n || null, data.u, src,
                            { codeId: k.id, freshCopy: src === t2 });
                    });
                });
            })(0);
        }, 60);
    }


    /* ===================== Команды ===================== */
    function rememberChannel(ch) {
        S.lastKey = ch.key;
        var i = S.recent.indexOf(ch.key);
        if (i >= 0) S.recent.splice(i, 1);
        S.recent.unshift(ch.key);
        if (S.recent.length > 20) S.recent.length = 20;
        saveUserData();
    }
    function command(d) {
        var idx, ch, on, i, p;
        switch (d.a) {
            case "sel":
                sideInfo(d.i);
                break;
            case "ok":
                if (S.channels[d.i]) okPress(d.i, d.key);
                break;
            case "fav":
                idx = d.i;
                ch = S.channels[idx];
                if (!ch) break;
                toggleFav(idx, false);
                if (d.p) {
                    act("player:button:restart:setup", {
                        icon: S.favSet[ch.key] ? "star" : "star-border",
                        action: "interaction:commit:message:fav." + idx
                    });
                } else {
                    act("update:panel:fav", {
                        icon: S.favSet[ch.key] ? "star" : "star-border",
                        label: S.favSet[ch.key] ? "Убрать из избранного" : "Добавить в избранное"
                    });
                    act("[reload:panel|reload:content]");
                }
                break;
            case "favmove": {
                idx = d.i;
                ch = S.channels[idx];
                if (!ch) break;
                var pos = S.fav.indexOf(ch.key), np = pos + d.d, tmp;
                // Двигаем среди видимых соседей по номерам избранного.
                var ids = favIndices(), cur = ids.indexOf(idx);
                var target = ids[cur + d.d];
                if (pos < 0 || cur < 0 || target == null) break;
                var tpos = S.fav.indexOf(S.channels[target].key);
                tmp = S.fav[pos]; S.fav[pos] = S.fav[tpos]; S.fav[tpos] = tmp;
                rebuildFavSet();
                saveUserData();
                okMsg("Номер в избранном: " + S.favSet[ch.key]);
                act("[reload:panel|reload:content]");
                act("reload:menu");
                break;
            }
            case "favnum": {
                var n = favSetNumber(d.i, d.n, d.o);
                if (S.kb) S.kb.confirm = null;
                favBack(1, "«" + S.channels[d.i].name + "» теперь № " + n +
                        ", «" + S.channels[d.o].name + "» — № " + (n + 1));
                break;
            }
            case "favcancel":
                if (S.kb) { S.kb.confirm = null; S.kb.val = ""; S.kb.keep = true; }
                act("reload:content");
                break;
            case "hidech":
                ch = S.channels[d.i];
                if (!ch) break;
                if (!S.hidden[ch.key]) {
                    S.hidden[ch.key] = true;
                    saveUserData();
                }
                okMsg("Канал скрыт. Вернуть — Настройки → Скрытые каналы");
                act(d.p ? "reload:menu" : "[back|reload:menu]");
                break;
            case "extch":
                ch = S.channels[d.i];
                if (!ch) break;
                if (S.extCh[ch.key]) delete S.extCh[ch.key];
                else S.extCh[ch.key] = true;
                saveUserData();
                act("update:panel:extch", {
                    icon: S.extCh[ch.key] ? "check-box" : "check-box-outline-blank"
                });
                okMsg(S.extCh[ch.key] ? "Канал будет открываться в VLC"
                                      : "Канал будет открываться в обычном плеере");
                act("reload:menu");
                break;
            case "tg": {
                var g = S.groups[d.g];
                if (!g) break;
                if (S.hiddenGroups[g.name]) delete S.hiddenGroups[g.name];
                else S.hiddenGroups[g.name] = true;
                saveUserData();
                act("update:content:hg" + d.g, {
                    extensionIcon: S.hiddenGroups[g.name]
                        ? "msx-red:visibility-off" : "visibility"
                });
                break;
            }
            case "tc":
                ch = S.channels[d.i];
                if (!ch) break;
                if (S.hidden[ch.key]) delete S.hidden[ch.key];
                else S.hidden[ch.key] = true;
                saveUserData();
                act("update:content:hc" + d.i, {
                    extensionIcon: S.hidden[ch.key]
                        ? "msx-red:visibility-off" : "visibility"
                });
                break;
            case "plopen":
                if (!findPlaylist(d.id)) break;
                S.curId = d.id;
                Store.set("cur", d.id);
                clearChannels();
                loadPlaylist(false, null);
                act("[back|reload:menu]");
                break;
            case "plreload":
                info("Обновление плейлиста…");
                loadPlaylist(true, function () {
                    act("reload:menu");
                    act("reload:content");
                }, d.id || null);
                break;
            case "pldelete": {
                var wasCur = S.curId === d.id;
                invalidateLoad(d.id, "Плейлист удалён");
                for (i = S.playlists.length - 1; i >= 0; i--) {
                    if (S.playlists[i].id === d.id) S.playlists.splice(i, 1);
                }
                Store.del("raw." + d.id); Store.del("rawtime." + d.id);
                Store.del("fav." + d.id); Store.del("hid." + d.id);
                Store.del("hidg." + d.id); Store.del("ext." + d.id);
                Store.del("rec." + d.id); Store.del("last." + d.id);
                delete S.loadTimes[d.id];
                if (wasCur) {
                    S.curId = S.playlists.length ? S.playlists[0].id : null;
                    Store.set("cur", S.curId);
                    clearChannels();
                    loadPlaylist(false, null);
                }
                savePlaylists();
                okMsg("Плейлист удалён");
                act("[back|reload:menu]");
                break;
            }
            case "player": {
                var modes = ANDROID ? ["hls", "native", "ext"] : ["hls", "native"];
                on = modes[(modes.indexOf(playerMode()) + 1) % modes.length];
                S.settings.player = on;
                saveSettings();
                act("update:content:player", { extensionLabel: PLAYER_NAMES[on] });
                okMsg("Видеоплеер: " + PLAYER_NAMES[on]);
                break;
            }
            case "clock":
                S.settings.clock = !S.settings.clock;
                saveSettings();
                act("update:content:clock", {
                    extensionLabel: S.settings.clock ? "вкл" : "выкл"
                });
                okMsg(S.settings.clock
                    ? "Часы включены" + (playerMode() === "hls" ? "" : " (видны с плеером HLS.js)")
                    : "Часы выключены");
                break;
            case "clockpos": {
                var pos2 = CLOCK_POS[(CLOCK_POS.indexOf(S.settings.clockPos) + 1) % CLOCK_POS.length];
                S.settings.clockPos = pos2;
                saveSettings();
                act("update:content:clockpos", { extensionLabel: CLOCK_POS_NAMES[pos2] });
                okMsg("Часы: " + CLOCK_POS_NAMES[pos2]);
                break;
            }
            case "epgreload":
                S.epgIndex = null;
                S.epgNow = null;
                S.epgFull = dict();
                S.epgFullOrder = [];
                loadEpg(true);
                info("Обновление программы передач…");
                setTimeout(function () {
                    if (S.epgNow) { okMsg("Программа передач обновлена"); act("reload:menu"); }
                    else warn("Программа передач недоступна");
                }, 4000);
                break;
            case "resetall":
                invalidateAllLoads("Сброс настроек");
                try {
                    var keys = [], j;
                    for (j = 0; j < localStorage.length; j++) {
                        var kk = localStorage.key(j);
                        if (kk && kk.indexOf(NS) === 0) keys.push(kk);
                    }
                    for (j = 0; j < keys.length; j++) localStorage.removeItem(keys[j]);
                } catch (e) {}
                S.playlists = [];
                S.curId = null;
                S.settings = sanitizeSettings(null);
                S.loadTimes = dict();
                S.epgIndex = null;
                S.epgNow = null;
                S.epgFull = dict();
                S.epgFullOrder = [];
                S.kb = null;
                clearChannels();
                seedIfEmpty();
                loadUserData();
                loadPlaylist(false, null);
                loadEpg(true);
                okMsg("Всё сброшено. Остался встроенный плейлист «Эфирные»");
                act("[back|reload:menu]");
                break;
        }
    }

    /** Плеер загрузил видео: запоминаем канал, обновляем «сейчас/далее». */
    function onVideoLoad(infoData) {
        var idx = -1, ch;
        try {
            idx = (typeof TVXPropertyTools !== "undefined")
                ? TVXPropertyTools.getNum(infoData, "musetv:ch", -1) : -1;
        } catch (e) { idx = -1; }
        ch = S.channels[idx];
        if (!ch) return;
        rememberChannel(ch);
        var live = 0;
        try {
            live = (typeof TVXPropertyTools !== "undefined")
                ? TVXPropertyTools.getNum(infoData, "musetv:live", 0) : 0;
        } catch (e) { live = 0; }
        if (live === 1) {
            if (!S.epgNow) loadEpg(false);
            act("player:info:text:" + nowNextText(ch));
        }
    }

    /* ===================== Обработчик MSX ===================== */
    function Handler() {
        this.init = function () {};
        this.ready = function () {
            seedIfEmpty();
            saveSettings(); // зафиксировать миграцию настроек 0.2.0
            loadUserData();
            loadPlaylist(false, function () { act("reload:menu"); });
            loadEpg(false);
            startEpgTimer();
        };
        this.handleEvent = function (data) {
            if (data && data.event === "video:load") onVideoLoad(data.info);
        };
        this.handleData = function (data) {
            var d = data && data.data, m;
            m = /^fav\.(\d+)$/.exec(data && typeof data.message === "string" ? data.message : "");
            if (m) { command({ a: "fav", i: parseInt(m[1], 10), p: 1 }); return; }
            m = /^hide\.(\d+)$/.exec(data && typeof data.message === "string" ? data.message : "");
            if (m) { command({ a: "hidech", i: parseInt(m[1], 10), p: 1 }); return; }
            if (data && data.message === "keep") {
                // ▲ из видеоплагина: список каналов поверх идущего видео.
                S.keepUntil = Date.now() + 5000;
                if (S.lastListId) act("content:" + req(S.lastListId));
                else act("back");
                return;
            }
            if (data && data.message === "bgexit") {
                if (Date.now() < S.keepUntil) S.keepUntil = 0;
                else act("player:eject");
                return;
            }
            if (!d) return;
            if (d.k != null) kbKey(d.k, d.f);
            else if (d.a) command(d);
        };
        this.handleRequest = function (dataId, data, callback) {
            var parts = String(dataId).split("."), kind = parts[0];
            function reply(r) {
                if (r && !r.background) r.background = THEME.bg;
                callback(r);
            }
            function withPlaylist(build) {
                if (!curPlaylist()) { reply(menuData()); return; }
                if (isLoadedCur()) { var r0 = build(); if (r0) reply(r0); return; }
                loadPlaylist(false, function () {
                    if (isLoadedCur()) { var r1 = build(); if (r1) reply(r1); }
                    else reply(errorContent(S.loadError || "Плейлист не загрузился"));
                });
            }
            try {
                switch (kind) {
                    case "init":
                        seedIfEmpty();
                        act("menu:" + req("start"));
                        return reply({ type: "list", headline: "Muse TV", items: [] });
                    case "start":
                    case "menu":
                        seedIfEmpty();
                        return withPlaylist(menuData);
                    case "list":
                        S.lastListId = dataId;
                        return withPlaylist(function () {
                            return listContent(parts.slice(1).join("."));
                        });
                    case "epg":
                        return withPlaylist(function () {
                            epgPanel(parseInt(parts[1], 10),
                                     parseInt(parts[2], 10) || 0, reply);
                            return null;
                        });
                    case "pls":
                        return reply(playlistsContent());
                    case "plmenu":
                        return reply(playlistMenu(parts[1]));
                    case "pldel": {
                        var p = findPlaylist(parts[1]);
                        return reply({
                            headline: "Удалить «" + esc(p ? p.name : "") + "»?",
                            cache: false,
                            template: { type: "control", layout: "0,0,8,1" },
                            items: [
                                { icon: "delete", label: "Да, удалить",
                                  action: "interaction:commit",
                                  data: { a: "pldelete", id: parts[1] } },
                                { icon: "close", label: "Отмена", action: "back" }
                            ]
                        });
                    }
                    case "resetconfirm":
                        return reply({
                            headline: "Сбросить всё?", cache: false,
                            template: { type: "control", layout: "0,0,8,1" },
                            items: [
                                { icon: "warning",
                                  label: "Будут удалены плейлисты, избранное, скрытые каналы и настройки на этом телевизоре." },
                                { icon: "delete", label: "Да, сбросить",
                                  action: "interaction:commit", data: { a: "resetall" } },
                                { icon: "close", label: "Отмена", action: "back" }
                            ]
                        });
                    case "kbd":
                        kbStart(parts.slice(1).join("."));
                        return reply(kbContent());
                    case "favedit":
                        return withPlaylist(favEditContent);
                    case "settings":
                        loadUserData();
                        return reply(settingsContent());
                    case "hidegroups":
                        return withPlaylist(hideGroupsContent);
                    case "hiddench":
                        return withPlaylist(hiddenChannelsContent);
                    case "about":
                        return reply(aboutContent());
                }
            } catch (e) {
                return reply(errorContent("Ошибка: " + e.message));
            }
            return reply(null);
        };
        this.onError = function (message) { warn("Ошибка: " + message); };
    }

    TVXPluginTools.onReady(function () {
        TVXInteractionPlugin.setupHandler(new Handler());
        TVXInteractionPlugin.init();
    });
})();
