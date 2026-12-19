/******************************************************************************
 * Muse TV 0.2.0 — IPTV-плеер для Media Station X (interaction plugin).
 * Написан с нуля, чистый ES5 для старых браузеров телевизоров.
 * Чистые функции (парсер M3U, ключи каналов, постраничность, поиск, EPG)
 * экспортируются для node-тестов; браузерная часть включается только в MSX.
 ******************************************************************************/
(function () {
    "use strict";

    var VERSION = "0.2.0";
    var PAGE_SIZE = 100;
    var PLAYLIST_TTL_MS = 30 * 60 * 1000; // свежий кэш плейлиста не качаем заново
    var EPG_REFRESH_MS = 30 * 60 * 1000;

    /* ============================ Чистые функции ============================ */

    function trim(s) { return String(s == null ? "" : s).replace(/^\s+|\s+$/g, ""); }
    function isObj(v) { return !!v && typeof v === "object" && Object.prototype.toString.call(v) !== "[object Array]"; }
    function hasOwn(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }
    /** Словарь без прототипа: ключи вида "__proto__"/"constructor" из плейлиста
        или localStorage не ломают карты и не подменяют значения. */
    function dict() { return Object.create(null); }

    /** Нормализация названия для поиска и сопоставления с EPG.
        ВНИМАНИЕ: ключи EPG index.json построены именно этим normName —
        менять его нельзя, транслитерация для поиска живёт отдельно (searchKey). */
    function normName(s) {
        return String(s == null ? "" : s).toLowerCase()
            .replace(/ё/g, "е")
            .replace(/\b(fhd|uhd|hd|sd|hevc|h\.?265|4k)\b/g, " ")
            .replace(/[^a-zа-я0-9+]+/g, "");
    }

    var TRANSLIT = {
        "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
        "ж": "zh", "з": "z", "и": "i", "й": "j", "к": "k", "л": "l", "м": "m",
        "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
        "ф": "f", "х": "h", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
        "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya"
    };
    /** Кириллица -> латиница (вход уже нормализован normName). */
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
    /** Латиница -> кириллица, жадно по диграфам (shch раньше sh). */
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
    /** Поисковый ключ канала: обе формы названия. Предрасчитывается при парсинге. */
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
        (обратная совместимость избранного), дубли HD/SD и одинаковые
        tvg-id+имя получают различитель #2, #3 по порядку появления. */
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
        var re = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, m, out = dict();
        while ((m = re.exec(s)) !== null) out[m[1].toLowerCase()] = trim(m[2] != null ? m[2] : m[3]);
        return out;
    }

    /** Первая запятая вне кавычек: в атрибутах запятые обычны
        (group-title="Новости, спорт"), имя канала начинается после неё. */
    function extinfComma(line) {
        var i, ch, inD = false, inS = false, prev;
        for (i = 0; i < line.length; i++) {
            ch = line.charAt(i);
            if (ch === "\\" && (inD || inS)) { i++; continue; }
            // Кавычка открывает значение только после "=" (апостроф в Don't не считается).
            prev = line.substring(0, i).replace(/\s+$/, "").slice(-1);
            if (ch === '"' && !inS && (inD || prev === "=")) inD = !inD;
            else if (ch === "'" && !inD && (inS || prev === "=")) inS = !inS;
            else if (ch === "," && !inD && !inS) return i;
        }
        return -1;
    }

    /**
     * Разбор M3U. Возвращает {name, channels:[{name,url,group,logo,tvgId,
     * catchup,catchupDays,catchupSource,userAgent,referrer,key,norm,searchKey}]}.
     * Поддерживаются group-title, tvg-logo, tvg-id, #EXTGRP, catchup-атрибуты,
     * #PLAYLIST (название), #EXTVLCOPT http-user-agent/http-referrer,
     * атрибуты в одинарных и двойных кавычках.
     * Один проход, без квадратичных циклов: 5000 каналов разбираются быстро.
     */
    function parseM3u(text) {
        var lines = String(text || "").split(/\r?\n/), i, line, pending = null,
            group = "", name = "", channels = [], vlc = { userAgent: "", referrer: "" };
        function setOpt(key, val) {
            val = trim(String(val || "").replace(/^["']|["']$/g, ""));
            if (!val) return;
            if (key === "http-user-agent" || key === "user-agent") {
                if (pending) pending.userAgent = val; else vlc.userAgent = val;
            } else if (key === "http-referrer" || key === "http-referer" || key === "referrer" || key === "referer") {
                if (pending) pending.referrer = val; else vlc.referrer = val;
            }
        }
        for (i = 0; i < lines.length; i++) {
            line = trim(lines[i]);
            if (!line) continue;
            if (line.indexOf("#EXTINF") === 0) {
                var comma = extinfComma(line);
                var attrs = parseAttrs(comma >= 0 ? line.substring(0, comma) : line);
                var chName = comma >= 0 ? trim(line.substring(comma + 1)) : "Без названия";
                pending = {
                    name: chName || "Без названия",
                    group: attrs["group-title"] || group || "Без категории",
                    logo: attrs["tvg-logo"] || "",
                    tvgId: attrs["tvg-id"] || "",
                    catchup: attrs["catchup"] || "",
                    catchupDays: parseFloat(attrs["catchup-days"]) || 0,
                    catchupSource: attrs["catchup-source"] || "",
                    userAgent: attrs["http-user-agent"] || vlc.userAgent || "",
                    referrer: attrs["http-referrer"] || attrs["http-referer"] || vlc.referrer || "",
                    norm: normName(chName),
                    searchKey: searchKey(chName),
                    url: ""
                };
                vlc = { userAgent: "", referrer: "" };
            } else if (line.indexOf("#EXTVLCOPT:") === 0) {
                var rest = line.substring(11), eq = rest.indexOf("=");
                if (eq > 0) setOpt(trim(rest.substring(0, eq)).toLowerCase(), rest.substring(eq + 1));
            } else if (line.indexOf("#EXTHTTP:") === 0) {
                try {
                    var hdrs = JSON.parse(line.substring(9)), hk;
                    for (hk in hdrs) if (hasOwn(hdrs, hk)) setOpt(String(hk).toLowerCase(), hdrs[hk]);
                } catch (e) { /* битый EXTHTTP просто пропускаем */ }
            } else if (line.indexOf("#EXTGRP:") === 0) {
                group = trim(line.substring(8));
                if (pending && (!pending.group || pending.group === "Без категории")) pending.group = group;
            } else if (line.indexOf("#PLAYLIST:") === 0) {
                name = trim(line.substring(10));
            } else if (line.charAt(0) === "#") {
                continue; // служебные строки пропускаем
            } else if (pending) {
                pending.url = line;
                channels.push(pending);
                pending = null;
                vlc = { userAgent: "", referrer: "" };
            }
        }
        assignChannelKeys(channels);
        return { name: name, channels: channels };
    }

    /** Категории в порядке появления: [{name, count, indices}]. */
    function groupChannels(channels) {
        var order = [], byName = dict(), i, g;
        for (i = 0; i < channels.length; i++) {
            g = channels[i].group || "Без категории";
            if (!hasOwn(byName, g)) { byName[g] = { name: g, count: 0, indices: [] }; order.push(byName[g]); }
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

    /** Поиск по подстроке, с транслитерацией в обе стороны:
        "pervy" находит «Первый», "новости" находит "Novosti".
        Использует предрасчитанный searchKey канала. Возвращает индексы. */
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

    /* ---------- Валидация данных из localStorage и EPG ---------- */

    function sanitizeSettings(raw) {
        var out = { player: "native", showHidden: false };
        if (isObj(raw)) {
            if (raw.player === "hls" || raw.player === "native") out.player = raw.player;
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
    /** Список строк без дублей (избранное/недавние из localStorage). */
    function sanitizeStringList(raw) {
        var out = [], seen = dict(), i;
        if (Object.prototype.toString.call(raw) !== "[object Array]") return out;
        for (i = 0; i < raw.length; i++) {
            if (typeof raw[i] === "string" && !hasOwn(seen, raw[i])) { // "" — валидный ключ канала без tvg-id и норм. имени
                seen[raw[i]] = true;
                out.push(raw[i]);
            }
        }
        return out;
    }
    /** Карта флагов ключ->true без прототипа (скрытые каналы/категории). */
    function sanitizeFlagMap(raw) {
        var out = dict(), k;
        if (isObj(raw)) {
            for (k in raw) if (hasOwn(raw, k) && raw[k]) out[k] = true;
        }
        return out;
    }
    /** Форма EPG index.json: {n:{нормНазвание:id}, i:{tvgId:id}}, id — строка/число (0 валиден). */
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
    /** Форма EPG now.json: {d:{id:[[стартМин,длитМин,название],...]}}. */
    function validEpgNow(d) {
        var k, i, list, e, any = false;
        if (!isObj(d) || !isObj(d.d)) return false;
        for (k in d.d) {
            if (!hasOwn(d.d, k)) continue;
            list = d.d[k];
            if (Object.prototype.toString.call(list) !== "[object Array]") return false;
            any = true;
            for (i = 0; i < list.length; i++) {
                e = list[i];
                if (Object.prototype.toString.call(e) !== "[object Array]" || e.length < 3 ||
                    typeof e[0] !== "number" || typeof e[1] !== "number" || e[2] == null) return false;
            }
        }
        return any;
    }

    var Pure = {
        VERSION: VERSION, PAGE_SIZE: PAGE_SIZE, PLAYLIST_TTL_MS: PLAYLIST_TTL_MS,
        trim: trim, normName: normName, translit: translit, translitReverse: translitReverse,
        searchKey: searchKey, channelKey: channelKey, assignChannelKeys: assignChannelKeys,
        parseM3u: parseM3u, groupChannels: groupChannels,
        paginate: paginate, searchChannels: searchChannels, nowNext: nowNext,
        archiveUrl: archiveUrl, sanitizeSettings: sanitizeSettings,
        sanitizePlaylists: sanitizePlaylists, sanitizeStringList: sanitizeStringList,
        sanitizeFlagMap: sanitizeFlagMap, validEpgIndex: validEpgIndex, validEpgNow: validEpgNow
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
        playlists: sanitizePlaylists(Store.get("playlists", [])),
        curId: Store.get("cur", null),
        settings: sanitizeSettings(Store.get("settings", null)),
        channels: [],          // каналы текущего плейлиста
        groups: [],
        byKey: dict(),         // ключ -> индекс канала (карта, без линейных поисков)
        fav: [],               // ключи избранного по порядку (номер = позиция+1)
        favSet: dict(),
        hidden: dict(),        // ключ -> true
        hiddenGroups: dict(),  // название категории -> true
        recent: [],            // ключи недавних, свежие первыми
        loaded: false,
        loadedFor: null,       // id плейлиста, чьи каналы сейчас в S.channels
        loading: false,        // идёт ли загрузка именно текущего плейлиста
        loads: dict(),         // id -> {gen, callbacks, force} летящих загрузок
        loadGen: 0,            // поколение загрузок: ответ устаревшего поколения игнорируется
        loadTimes: dict(),     // id -> время успешной загрузки (для TTL в памяти)
        chanVer: 0,            // версия каналов: listCtx с другой версией устарел
        loadError: "",
        epgIndex: null,        // {n:{нормНазвание:id}, i:{tvgId:id}}
        epgNow: null,          // {id:[[старт,длит,название],...]}
        epgLoading: false,
        epgTimer: null,
        listCtx: null,         // {title, indices, ver, page, numbered, kind, param}
        catsPage: 0,
        kb: null               // состояние клавиатуры
    };
    // curId из хранилища обязан указывать на существующий плейлист.
    (function () {
        var i, ok = false;
        for (i = 0; i < S.playlists.length; i++) if (S.playlists[i].id === S.curId) ok = true;
        if (!ok) S.curId = S.playlists.length ? S.playlists[0].id : null;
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
        Store.set("rec." + p.id, S.recent);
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
        S.recent = p ? sanitizeStringList(Store.get("rec." + p.id, [])) : [];
        rebuildFavSet();
    }
    /** Сбросить каналы (смена/удаление плейлиста, reset): версия растёт,
        открытый список помечается устаревшим и не может играть чужие индексы. */
    function clearChannels() {
        S.channels = []; S.groups = []; S.byKey = dict();
        S.loaded = false; S.loadedFor = null; S.loadError = "";
        S.listCtx = null; S.chanVer++;
        updateLoadingFlag();
    }

    /* ============================ Сеть ============================ */
    /** GET с одной повторной попыткой только при сетевой ошибке, тайм-ауте
        или 5xx. 404/403 и прочие 4xx не повторяем — ответ не изменится. */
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
                    else fin("Нет связи или провайдер запретил чтение плейлиста из браузера. Проверьте интернет и ссылку.", null, true);
                };
                x.ontimeout = function () { fin("Сервер не отвечает (тайм-аут). Попробуйте ещё раз.", null, true); };
                x.onerror = function () { fin("Нет связи или провайдер запретил чтение плейлиста из браузера. Проверьте интернет и ссылку.", null, true); };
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

    /* ===================== Загрузка плейлиста и EPG ===================== */
    function applyPlaylist(text, playlistId) {
        var parsed = parseM3u(text), i;
        S.channels = parsed.channels;
        S.groups = groupChannels(S.channels);
        S.byKey = dict();
        for (i = 0; i < S.channels.length; i++) S.byKey[S.channels[i].key] = i;
        S.loaded = true;
        S.loadedFor = playlistId || S.curId;
        S.loadError = "";
        S.chanVer++; // прежние listCtx/индексы экранов теперь устарели
        return parsed;
    }

    function updateLoadingFlag() {
        S.loading = !!(S.curId && hasOwn(S.loads, S.curId));
    }
    function flushCallbacks(entry, err) {
        var cbs = entry.callbacks.slice(), i;
        entry.callbacks = [];
        for (i = 0; i < cbs.length; i++) if (cbs[i]) cbs[i](err);
    }
    /** Инвалидировать летящую загрузку плейлиста (удаление, смена URL, reset):
        её ответ будет проигнорирован, ожидающие получат честную ошибку. */
    function invalidateLoad(id, msg) {
        if (!hasOwn(S.loads, id)) return;
        var entry = S.loads[id];
        delete S.loads[id];
        S.loadGen++;
        updateLoadingFlag();
        flushCallbacks(entry, msg || "Загрузка отменена");
    }
    function invalidateAllLoads(msg) {
        var ids = [], id, i;
        for (id in S.loads) if (hasOwn(S.loads, id)) ids.push(id);
        for (i = 0; i < ids.length; i++) invalidateLoad(ids[i], msg);
    }

    /**
     * Загрузка плейлиста (по умолчанию текущего, targetId — любого).
     * Старт из кэша сразу; сеть — только если кэш старше TTL (30 мин)
     * или force. Гонки: у каждой загрузки своё поколение; ответ применяется
     * и пишется в кэш, только если поколение актуально и плейлист существует;
     * applyPlaylist — только если плейлист всё ещё текущий (иначе обновляется
     * лишь его кэш в фоне). Повторный вызов для того же плейлиста ставит
     * callback в очередь ожидания той же загрузки, а не врёт cb(null);
     * для другого плейлиста запускается параллельная загрузка.
     * Старый кэш при неудачной записи нового НЕ удаляем.
     */
    function loadPlaylist(force, cb, targetId) {
        var p = targetId ? findPlaylist(targetId) : curPlaylist();
        if (!p) {
            if (!targetId) { S.loaded = false; S.loadedFor = null; S.channels = []; S.groups = []; }
            if (cb) cb("Плейлист не добавлен");
            return;
        }
        var isCur = p.id === S.curId;
        updateLoadingFlag();
        if (isCur) loadUserData();
        var cached = Store.get("raw." + p.id, null);
        var cachedAt = Store.get("rawtime." + p.id, 0) || S.loadTimes[p.id] || 0;
        var fresh = !!(cached && cachedAt && (Date.now() - cachedAt) < PLAYLIST_TTL_MS) ||
                    !!(S.loadTimes[p.id] && (Date.now() - S.loadTimes[p.id]) < PLAYLIST_TTL_MS);
        if (isCur && cached && S.loadedFor !== p.id) {
            try { applyPlaylist(cached, p.id); } catch (e) { /* кэш битый — ждём сеть */ }
        }
        if (!p.url) {
            // Плейлист только из копии (код без ссылки): пустой URL не грузим.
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
        updateLoadingFlag();
        http(p.url, 20000, function (err, text) {
            // Поколение устарело (удаление/reset/смена URL) — ответ в мусор,
            // ожидающие уже получили ошибку при инвалидации.
            if (!hasOwn(S.loads, p.id) || S.loads[p.id] !== entry || entry.gen !== gen) return;
            delete S.loads[p.id];
            updateLoadingFlag();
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
                // Не влезло в localStorage: работаем из памяти, старый кэш и его время не трогаем.
                warn("Плейлист большой и не помещается в память телевизора — кэш не обновлён, но каналы загружены.");
            }
            S.loadTimes[p.id] = Date.now();
            var wasLoaded = S.loadedFor === p.id;
            if (curNow) {
                applyPlaylist(text, p.id);
                if (entry.force || !wasLoaded) info("Плейлист «" + p.name + "»: каналов — " + S.channels.length);
            } else if (entry.force) {
                info("Плейлист «" + p.name + "» обновлён в фоне: каналов — " + parseM3u(text).channels.length);
            }
            flushCallbacks(entry, null);
        });
    }

    /** EPG — опционально и неблокирующе: меню и списки его не ждут.
        Сначала /epg/ своего хоста, при отсутствии/битой форме — EPG
        существующего приложения (veeiptv.duckdns.org). Нет файлов — молча без программы. */
    function loadEpg() {
        if (S.epgLoading) return;
        S.epgLoading = true;
        var roots = [BASE + "../epg/", "http://veeiptv.duckdns.org/epg/"];
        var pending = 2;
        function done() { if (--pending <= 0) S.epgLoading = false; }
        function load(file, validate, apply) {
            (function tryRoot(n) {
                if (n >= roots.length) { done(); return; }
                httpJson(roots[n] + file, 12000, function (err, d) {
                    if (!err && validate(d)) { apply(d); done(); return; }
                    tryRoot(n + 1);
                });
            })(0);
        }
        load("index.json", validEpgIndex, function (d) { S.epgIndex = d; });
        load("now.json", validEpgNow, function (d) { S.epgNow = d.d; });
    }
    function startEpgTimer() {
        if (S.epgTimer) return; // без дублей таймеров при повторном ready
        S.epgTimer = setInterval(loadEpg, EPG_REFRESH_MS);
    }
    function epgFor(ch) {
        if (!S.epgIndex || !S.epgNow) return null;
        var id = null;
        if (ch.tvgId && isObj(S.epgIndex.i) && hasOwn(S.epgIndex.i, ch.tvgId)) id = S.epgIndex.i[ch.tvgId];
        else if (isObj(S.epgIndex.n)) {
            var nk = ch.norm || normName(ch.name);
            if (hasOwn(S.epgIndex.n, nk)) id = S.epgIndex.n[nk];
        }
        // id может быть 0 — проверяем именно null и наличие ключа, а не истинность.
        if (id == null || !hasOwn(S.epgNow, String(id))) return null;
        return nowNext(S.epgNow[String(id)], Math.floor(Date.now() / 60000));
    }
    function fmtTime(minEpoch) {
        var d = new Date(minEpoch * 60000);
        var h = d.getHours(), m = d.getMinutes();
        return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m;
    }

    /* ============================ Экраны ============================ */
    /** Скрытые каналы/категории при showHidden=false не показываются НИГДЕ:
        ни во всех каналах и категориях, ни в избранном, недавних и поиске.
        Единое правило предсказуемее исключений. */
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
    function favIndices() { return indicesByKeys(S.fav); }
    function recentIndices() { return indicesByKeys(S.recent); }
    function catIndices(name) {
        var i;
        for (i = 0; i < S.groups.length; i++) {
            if (S.groups[i].name === name) return visibleIndices(S.groups[i].indices);
        }
        return [];
    }

    function channelItem(idx, number) {
        var ch = S.channels[idx], epg = epgFor(ch);
        var label = (number ? number + ". " : "") + (S.favSet[ch.key] ? "★ " : "") + ch.name;
        var sub = "";
        if (epg && epg.cur) {
            sub = fmtTime(epg.cur[0]) + " " + epg.cur[2];
            if (epg.next) sub += "  →  " + fmtTime(epg.next[0]) + " " + epg.next[2];
        } else sub = ch.group;
        // Вместе с индексом передаём ключ: если список устарел после обновления
        // каналов, play/panel найдут канал по ключу, а не сыграют чужой по индексу.
        var item = {
            label: esc(label),
            extensionLabel: esc(sub),
            icon: "live-tv",
            action: "interaction:commit",
            data: { a: "play", idx: idx, key: ch.key },
            "button:yellow:icon": "more-vert",
            "button:yellow:action": "panel:" + req("chan:" + idx + ":" + encodeURIComponent(ch.key))
        };
        if (ch.logo) item.image = ch.logo;
        return item;
    }

    /** Постраничный список каналов: в MSX уходит не больше PAGE_SIZE пунктов. */
    function channelListPage(title, indices, page, numbered, kind, param) {
        var pg = paginate(indices, page), items = [], i;
        S.listCtx = { title: title, indices: indices.slice(), ver: S.chanVer,
                      page: pg.page, numbered: !!numbered, kind: kind || "", param: param || "" };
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
    /** Пересобрать индексы открытого списка по его виду (после избранного/скрытия). */
    function rebuildListIndices(ctx) {
        if (ctx.kind === "fav") return favIndices();
        if (ctx.kind === "recent") return recentIndices();
        if (ctx.kind === "all") return allIndices();
        if (ctx.kind === "cat") return catIndices(ctx.param);
        if (ctx.kind === "search") return visibleIndices(searchChannels(S.channels, ctx.param));
        return null;
    }
    /** Перерисовать текущий список на той же странице свежими данными. */
    function refreshList() {
        var ctx = S.listCtx;
        if (!ctx) return false;
        var indices = rebuildListIndices(ctx);
        if (indices == null) {
            if (ctx.ver !== S.chanVer) return false; // неизвестный вид и данные устарели
            indices = ctx.indices;
        }
        act("content:data", channelListPage(ctx.title, indices, ctx.page, ctx.numbered, ctx.kind, ctx.param));
        return true;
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

    /** Категории постранично, как каналы: по PAGE_SIZE с навигацией.
        Категория без видимых каналов при showHidden=false не показывается. */
    function categoriesPage(page) {
        var visible = [], i, g, cnt;
        for (i = 0; i < S.groups.length; i++) {
            g = S.groups[i];
            if (!S.settings.showHidden && S.hiddenGroups[g.name]) continue;
            cnt = visibleIndices(g.indices).length;
            if (!S.settings.showHidden && cnt === 0) continue;
            visible.push({ name: g.name, count: cnt });
        }
        var pg = paginate(visible, page), items = [];
        S.catsPage = pg.page;
        if (pg.page > 0) items.push({ icon: "arrow-upward", label: "← Предыдущая страница (" + pg.page + " из " + pg.pages + ")",
            action: "content:" + req("catspage:" + (pg.page - 1)) });
        for (i = 0; i < pg.items.length; i++) {
            g = pg.items[i];
            items.push({
                icon: "folder", label: esc(g.name), extensionLabel: g.count + " каналов",
                action: "content:" + req("cat:" + encodeURIComponent(g.name) + ":0"),
                "button:yellow:icon": "visibility-off",
                "button:yellow:action": "panel:" + req("catmenu:" + encodeURIComponent(g.name))
            });
        }
        if (pg.page < pg.pages - 1) items.push({ icon: "arrow-downward", label: "Следующая страница → (" + (pg.page + 2) + " из " + pg.pages + ")",
            action: "content:" + req("catspage:" + (pg.page + 1)) });
        if (!items.length) items.push({ icon: "info", label: "Категорий нет" });
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" },
            headline: "Категории" + (pg.pages > 1 ? " · стр. " + (pg.page + 1) + "/" + pg.pages : "") + " · жёлтая кнопка — скрыть категорию",
            items: items };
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
    /** На экране код маскируется точками; настоящее значение хранится в kb.value. */
    function kbDisplay() {
        if (!S.kb) return "";
        if (S.kb.mode !== "code") return S.kb.value;
        var s = "", i;
        for (i = 0; i < S.kb.value.length; i++) s += "•";
        return s;
    }
    function keyboardPage() {
        var kb = S.kb, rows = KB_LAYOUTS[kb.layout], items = [], r, c, ch;
        items.push({ id: "kv", type: "space", layout: "0,0,12,1", color: "msx-black-soft",
            text: "{col:msx-white}" + esc(kbDisplay()) + "{col}{txt:msx-white-soft:▏}" });
        for (r = 0; r < rows.length; r++) {
            for (c = 0; c < rows[r].length; c++) {
                ch = rows[r].charAt(c);
                if (kb.upper) ch = ch.toUpperCase();
                items.push({ id: "k" + r + "_" + c, type: "button", layout: c + "," + (r + 1) + ",1,1",
                    label: esc(ch), action: "interaction:commit", data: { a: "key", k: ch, fid: "k" + r + "_" + c } });
            }
        }
        function ctl(id, layout, icon, label, a, k) {
            items.push({ id: id, type: "button", layout: layout, icon: icon || null, label: label || null,
                action: "interaction:commit", data: { a: a, k: k, fid: id } });
        }
        ctl("kupper", "0,5,1,1", kb.upper ? "keyboard-capslock" : "keyboard-arrow-up", "", "kbupper");
        ctl("klang", "1,5,2,1", "", kb.layout === "ru" ? "EN" : "РУС", "kblayout");
        ctl("ksym", "3,5,1,1", "", "#+=", "kbsym");
        ctl("kspace", "4,5,3,1", "space-bar", "", "key", " ");
        ctl("kback", "7,5,1,1", "backspace", "", "kbback");
        ctl("kclear", "8,5,2,1", "", "Очистить", "kbclear");
        ctl("kdone", "10,5,2,1", "", "Готово", "kbdone");
        // Фокус остаётся на той же клавише при смене раскладки/регистра:
        // id клавиши передаётся в data (fid) и возвращается сюда; если в новой
        // раскладке такой позиции нет — ближайшая в том же ряду.
        var focusId = kb.focusId || null, found = null, i;
        for (i = 0; i < items.length; i++) if (items[i].id === focusId) found = items[i];
        if (!found && focusId) {
            var m = /^k(\d+)_(\d+)$/.exec(focusId);
            if (m) {
                var rr = Math.min(parseInt(m[1], 10), rows.length - 1);
                var cc = Math.min(parseInt(m[2], 10), rows[rr].length - 1);
                focusId = "k" + rr + "_" + cc;
                for (i = 0; i < items.length; i++) if (items[i].id === focusId) found = items[i];
            }
        }
        if (!found) found = items[1];
        if (found) found.focus = true;
        return { type: "pages", headline: kbTitle(), cache: false, reuse: false, restore: false,
            pages: [{ items: items }] };
    }
    function openKeyboard(mode, initial, layout) {
        S.kb = { mode: mode, value: initial || "", layout: layout || "en", upper: false, plId: null, focusId: null };
        return keyboardPage();
    }
    function refreshKeyboard() {
        if (S.kb) act("update:content:kv", { text: "{col:msx-white}" + esc(kbDisplay()) + "{col}{txt:msx-white-soft:▏}" });
    }
    function refreshKeyboardFull(focusId) {
        if (!S.kb) return;
        if (focusId) S.kb.focusId = focusId;
        act("content:data", keyboardPage());
    }

    /* ============================ Действия ============================ */
    function playAction(ch, urlOverride) {
        var url = urlOverride || ch.url;
        if (S.settings.player === "hls") {
            // HLS-плагину прокидываем User-Agent/Referer из #EXTVLCOPT.
            // Встроенному плееру MSX заголовки задать нельзя — честно никак,
            // но данные канала не теряются и сработают при смене плеера.
            var q = BASE + "video.html?url=" + encodeURIComponent(url);
            if (ch.userAgent) q += "&ua=" + encodeURIComponent(ch.userAgent);
            if (ch.referrer) q += "&ref=" + encodeURIComponent(ch.referrer);
            return "video:plugin:" + q;
        }
        return "video:" + url;
    }
    /** Индекс канала по паре (idx, key) со старого экрана: если индекс уже
        указывает на другой канал, ищем по ключу; не нашли — -1 (не играем чужой). */
    function resolveIdx(idx, key) {
        idx = parseInt(idx, 10);
        if (key) {
            if (S.channels[idx] && S.channels[idx].key === key) return idx;
            return hasOwn(S.byKey, key) ? S.byKey[key] : -1;
        }
        return (idx >= 0 && S.channels[idx]) ? idx : -1;
    }
    function rememberRecent(ch) {
        var i = S.recent.indexOf(ch.key);
        if (i >= 0) S.recent.splice(i, 1);
        S.recent.unshift(ch.key);
        if (S.recent.length > 20) S.recent.length = 20;
        saveUserData();
    }
    /** Играть канал с соседями по текущему списку (страница целиком, до 100). */
    function playChannel(idx, key) {
        idx = resolveIdx(idx, key);
        var ch = S.channels[idx];
        if (!ch) { warn("Список устарел — откройте раздел заново."); return; }
        rememberRecent(ch);
        var ctxOk = S.listCtx && S.listCtx.ver === S.chanVer;
        var indices = (ctxOk && S.listCtx.indices.indexOf(idx) >= 0) ? S.listCtx.indices : [idx];
        var pos = indices.indexOf(idx);
        var pageStart = Math.floor(pos / PAGE_SIZE) * PAGE_SIZE;
        var slice = indices.slice(pageStart, pageStart + PAGE_SIZE);
        var items = [], i, c;
        for (i = 0; i < slice.length; i++) {
            c = S.channels[slice[i]];
            if (c) items.push({ title: esc(c.name), playerLabel: esc(c.name), action: playAction(c) });
        }
        act("playlist:data", { items: items, index: pos - pageStart, startIndex: pos - pageStart });
    }
    function toggleFav(idx, key) {
        idx = resolveIdx(idx, key);
        var ch = S.channels[idx], i;
        if (!ch) { warn("Список устарел — откройте раздел заново."); return false; }
        i = S.fav.indexOf(ch.key);
        if (i >= 0) { S.fav.splice(i, 1); info("Убрано из избранного: " + ch.name); }
        else { S.fav.push(ch.key); info("В избранном №" + S.fav.length + ": " + ch.name); }
        rebuildFavSet();
        saveUserData();
        return true;
    }
    function moveFav(idx, dir, key) {
        idx = resolveIdx(idx, key);
        var ch = S.channels[idx];
        if (!ch) { warn("Список устарел — откройте раздел заново."); return; }
        var i = S.fav.indexOf(ch.key), j = i + dir, t;
        if (i < 0 || j < 0 || j >= S.fav.length) return;
        t = S.fav[i]; S.fav[i] = S.fav[j]; S.fav[j] = t;
        rebuildFavSet();
        saveUserData();
        // Страница сохраняется: перерисовываем текущий список избранного как есть,
        // а не прыгаем на первую страницу.
        if (S.listCtx && S.listCtx.kind === "fav") refreshList();
        else act("content:data", channelListPage("Избранное", favIndices(), Math.floor(j / PAGE_SIZE), true, "fav"));
    }

    function channelPanel(idx, key) {
        idx = resolveIdx(idx, key);
        var ch = S.channels[idx], items = [], epg;
        if (!ch) return messagePage("Канал", "Канал не найден — список устарел, откройте раздел заново.");
        epg = epgFor(ch);
        items.push({ icon: "play-arrow", label: "Смотреть", action: "interaction:commit", data: { a: "play", idx: idx, key: ch.key } });
        items.push({ icon: "star", label: S.favSet[ch.key] ? "Убрать из избранного" : "В избранное",
                     action: "interaction:commit", data: { a: "fav", idx: idx, key: ch.key } });
        if (S.favSet[ch.key]) {
            items.push({ icon: "arrow-upward", label: "В избранном выше", action: "interaction:commit", data: { a: "favup", idx: idx, key: ch.key } });
            items.push({ icon: "arrow-downward", label: "В избранном ниже", action: "interaction:commit", data: { a: "favdown", idx: idx, key: ch.key } });
        }
        items.push({ icon: S.hidden[ch.key] ? "visibility" : "visibility-off",
                     label: S.hidden[ch.key] ? "Показать канал" : "Скрыть канал",
                     action: "interaction:commit", data: { a: "hide", idx: idx, key: ch.key } });
        if (ch.catchup || ch.catchupSource) {
            // Смещения больше catchup-days не предлагаем, если срок архива известен;
            // если неизвестен (0) — оставляем стандартный набор.
            var offsets = [1, 3, 6, 12, 24], i;
            for (i = 0; i < offsets.length; i++) {
                if (ch.catchupDays && offsets[i] > ch.catchupDays * 24) continue;
                items.push({ icon: "history", label: "Архив: " + offsets[i] + " ч назад",
                             action: "interaction:commit", data: { a: "archive", idx: idx, key: ch.key, hours: offsets[i] } });
            }
        }
        if (epg && epg.cur) {
            items.push({ icon: "schedule", label: "Сейчас: " + fmtTime(epg.cur[0]) + " " + esc(epg.cur[2]) });
            if (epg.next) items.push({ icon: "schedule", label: "Далее: " + fmtTime(epg.next[0]) + " " + esc(epg.next[2]) });
        }
        items.push({ icon: "folder", label: "Категория: " + esc(ch.group) });
        return { type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: esc(ch.name), items: items };
    }

    /**
     * Добавить плейлист; повторное добавление по тому же URL или коду не плодит
     * дубль: существующий обновляется (имя/URL/копия) и делается текущим.
     * opts: {codeId, freshCopy} — freshCopy=true, если копия только что скачана
     * (тогда TTL не даст качать её второй раз).
     */
    function addPlaylist(name, url, m3uCopy, opts) {
        opts = opts || {};
        url = trim(url || "");
        var existing = null, i, p;
        for (i = 0; i < S.playlists.length; i++) {
            p = S.playlists[i];
            if ((opts.codeId && p.codeId === opts.codeId) || (url && p.url && trim(p.url) === url)) { existing = p; break; }
        }
        var id, wasExisting = !!existing;
        if (existing) {
            id = existing.id;
            invalidateLoad(id, "Плейлист обновлён"); // летящий ответ по старому URL не применится
            if (name) existing.name = name;
            if (url) existing.url = url;
            if (opts.codeId) existing.codeId = opts.codeId;
        } else {
            id = "pl" + new Date().getTime().toString(36);
            p = { id: id, name: name || "Плейлист", url: url };
            if (opts.codeId) p.codeId = opts.codeId;
            S.playlists.push(p);
            existing = p;
        }
        S.curId = id;
        Store.set("cur", id);
        savePlaylists();
        if (m3uCopy) {
            Store.set("raw." + id, m3uCopy);
            if (opts.freshCopy) Store.set("rawtime." + id, Date.now());
            else Store.del("rawtime." + id); // возраст копии неизвестен — обновим по URL, если он есть
        }
        clearChannels();
        loadUserData();
        if (m3uCopy) { try { applyPlaylist(m3uCopy, id); } catch (e) {} }
        loadPlaylist(false, null);
        act("menu:data", menuData());
        act("content:data", messagePage(wasExisting ? "Плейлист уже был — обновлён" : "Плейлист добавлен",
            "«" + existing.name + "» — теперь текущий. Каналы в разделах меню слева."));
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
            // Без #PLAYLIST имя не передаём: у существующего плейлиста оно сохранится.
            addPlaylist(parsed.name || null, url, text, { freshCopy: true });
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
                    addPlaylist(data.n || "Плейлист по коду", data.u || "", data.m || null, { codeId: k.id });
                });
            })(0);
        }, 50);
    }

    function handleCommit(d) {
        if (!d || !d.a) return;
        var kb = S.kb;
        switch (d.a) {
            case "play": playChannel(d.idx, d.key); break;
            case "fav": toggleFav(d.idx, d.key); act("close"); refreshList(); break;
            case "favup": moveFav(d.idx, -1, d.key); break;
            case "favdown": moveFav(d.idx, 1, d.key); break;
            case "hide": {
                var hidx = resolveIdx(d.idx, d.key), ch = S.channels[hidx];
                if (ch) {
                    if (S.hidden[ch.key]) delete S.hidden[ch.key]; else S.hidden[ch.key] = true;
                    saveUserData();
                    info(S.hidden[ch.key] ? "Канал скрыт: " + ch.name : "Канал снова виден: " + ch.name);
                } else warn("Список устарел — откройте раздел заново.");
                act("close");
                refreshList();
                break;
            }
            case "archive": {
                var aidx = resolveIdx(d.idx, d.key), c2 = S.channels[aidx];
                if (!c2) { warn("Список устарел — откройте раздел заново."); break; }
                if (c2.catchupDays && d.hours > c2.catchupDays * 24) {
                    warn("Архив этого канала доступен только за " + c2.catchupDays + " дн.");
                    break;
                }
                var start = Math.floor(Date.now() / 1000) - d.hours * 3600;
                rememberRecent(c2);
                act(playAction(c2, archiveUrl(c2, start, 3600)));
                break;
            }
            case "plselect":
                if (!findPlaylist(d.id)) break;
                S.curId = d.id; Store.set("cur", d.id);
                clearChannels();
                loadPlaylist(false, null);
                act("menu:data", menuData());
                act("content:data", playlistsPage());
                break;
            case "plreload":
                // Предсказуемое поведение: «Обновить» обновляет именно указанный
                // плейлист (d.id из меню плейлиста; без id — текущий из настроек).
                // Не текущий обновляется в фоне (только его кэш), текущий не переключается.
                if (d.id && d.id !== S.curId) {
                    if (!findPlaylist(d.id)) break;
                    info("Обновление плейлиста в фоне…");
                    act("close");
                    loadPlaylist(true, null, d.id);
                } else if (d.id) {
                    act("close");
                    loadPlaylist(true, null, d.id);
                } else {
                    loadPlaylist(true, function () { act("content:data", settingsPage()); });
                }
                break;
            case "pldelete": {
                var i, wasCur = S.curId === d.id;
                invalidateLoad(d.id, "Плейлист удалён");
                for (i = S.playlists.length - 1; i >= 0; i--) {
                    if (S.playlists[i].id === d.id) S.playlists.splice(i, 1);
                }
                Store.del("raw." + d.id); Store.del("rawtime." + d.id); Store.del("fav." + d.id);
                Store.del("hid." + d.id); Store.del("hidg." + d.id); Store.del("rec." + d.id);
                delete S.loadTimes[d.id];
                if (wasCur) {
                    S.curId = S.playlists.length ? S.playlists[0].id : null;
                    Store.set("cur", S.curId);
                    clearChannels();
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
                act("content:data", categoriesPage(S.catsPage));
                break;
            case "togglehidden":
                S.settings.showHidden = !S.settings.showHidden;
                saveSettings();
                act("content:data", settingsPage());
                break;
            case "setplayer":
                S.settings.player = d.v === "hls" ? "hls" : "native"; saveSettings();
                act("content:data", settingsPage());
                break;
            case "resetall":
                invalidateAllLoads("Сброс настроек");
                try {
                    var keys = [], i2;
                    for (i2 = 0; i2 < localStorage.length; i2++) {
                        var kk = localStorage.key(i2);
                        if (kk && kk.indexOf(NS) === 0) keys.push(kk);
                    }
                    for (i2 = 0; i2 < keys.length; i2++) localStorage.removeItem(keys[i2]);
                } catch (e) {}
                S.playlists = []; S.curId = null;
                S.settings = { player: "native", showHidden: false };
                S.loadTimes = dict(); S.epgIndex = null; S.epgNow = null; S.kb = null; S.catsPage = 0;
                clearChannels();
                loadUserData();
                act("menu:data", menuData());
                act("content:data", messagePage("Сброшено", "Все данные Muse TV удалены с телевизора."));
                break;
            case "key": if (kb) { kb.value += d.k; if (d.fid) kb.focusId = d.fid; refreshKeyboard(); } break;
            case "kbback": if (kb) { kb.value = kb.value.slice(0, -1); if (d.fid) kb.focusId = d.fid; refreshKeyboard(); } break;
            case "kbclear": if (kb) { kb.value = ""; if (d.fid) kb.focusId = d.fid; refreshKeyboard(); } break;
            case "kbupper": if (kb) { kb.upper = !kb.upper; refreshKeyboardFull(d.fid); } break;
            case "kblayout": if (kb) { kb.layout = kb.layout === "ru" ? "en" : "ru"; refreshKeyboardFull(d.fid); } break;
            case "kbsym": if (kb) { kb.layout = kb.layout === "sym" ? "en" : "sym"; refreshKeyboardFull(d.fid); } break;
            case "kbdone": {
                if (!kb) break;
                var mode = kb.mode, value = kb.value, plId = kb.plId;
                S.kb = null;
                if (mode === "add") addByUrl(value);
                else if (mode === "code") addByCode(value);
                else if (mode === "search") {
                    var found = visibleIndices(searchChannels(S.channels, value));
                    act("content:data", channelListPage("Поиск: " + value, found, 0, false, "search", value));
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
        if (isLoadedCur()) { cb(makePage()); return; }
        loadPlaylist(false, function (err) {
            if (isLoadedCur()) cb(makePage());
            else cb(messagePage("Плейлист не загрузился", S.loadError || err || "Неизвестная ошибка", "all"));
        });
    }

    function Handler() {
        this.init = function () {};
        this.ready = function () {
            // Меню не ждёт ни плейлист, ни EPG: всё грузится параллельно в фоне.
            loadPlaylist(false, null);
            loadEpg();
            startEpgTimer();
        };
        this.handleEvent = function () {};
        this.handleData = function (data) { handleCommit(data && data.data ? data.data : data); };
        this.handleRequest = function (dataId, data, callback) {
            dataId = String(dataId).replace(/^kbd\./, "kbd:"); // старые кэшированные экраны
            var parts = dataId.split(":");
            var head = parts[0];
            if (dataId === "start") { callback(menuData()); return; }
            if (head === "fav") return needChannels(callback, function () {
                return channelListPage("Избранное", favIndices(), 0, true, "fav");
            });
            if (head === "recent") return needChannels(callback, function () {
                return channelListPage("Недавние", recentIndices(), 0, false, "recent");
            });
            if (head === "all") return needChannels(callback, function () {
                return channelListPage("Все каналы", allIndices(), 0, true, "all");
            });
            if (head === "listpage") {
                var page = parseInt(parts[1], 10) || 0;
                if (S.listCtx && S.listCtx.ver === S.chanVer) {
                    callback(channelListPage(S.listCtx.title, S.listCtx.indices, page,
                        S.listCtx.numbered, S.listCtx.kind, S.listCtx.param));
                } else callback(messagePage("Список", "Список устарел, откройте раздел заново."));
                return;
            }
            if (head === "cats") return needChannels(callback, function () { return categoriesPage(0); });
            if (head === "catspage") {
                var cpage = parseInt(parts[1], 10) || 0;
                return needChannels(callback, function () { return categoriesPage(cpage); });
            }
            if (head === "cat") {
                var gname = decodeURIComponent(parts.slice(1, -1).join(":"));
                var gpage = parseInt(parts[parts.length - 1], 10) || 0;
                return needChannels(callback, function () {
                    return channelListPage(gname, catIndices(gname), gpage, false, "cat", gname);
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
            if (head === "chan") {
                var chanKey = parts.length > 2 ? decodeURIComponent(parts.slice(2).join(":")) : null;
                callback(channelPanel(parseInt(parts[1], 10), chanKey));
                return;
            }
            if (head === "pls") { callback(playlistsPage()); return; }
            if (head === "plmenu") {
                var pid = parts[1], pl = findPlaylist(pid);
                callback({ type: "list", cache: false, template: { type: "control", layout: "0,0,12,1" }, headline: pl ? esc(pl.name) : "Плейлист", items: [
                    { icon: "check-circle", label: "Сделать текущим", action: "interaction:commit", data: { a: "plselect", id: pid } },
                    { icon: "edit", label: "Переименовать", action: "content:" + req("kbd:rename:" + pid) },
                    { icon: "refresh", label: "Обновить", action: "interaction:commit", data: { a: "plreload", id: pid } },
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
                    var rid = parts[2], rpl = findPlaylist(rid);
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
