/*
 * Телегид Muse TV (ES5) — как в Android-плеере: строки — каналы избранного, по горизонтали — время.
 * Открывается как видеоплагин MSX: только так страница получает стрелки пульта (см. RemoteKeys в video.js).
 *
 * Пульт: ◄ ► — передачи по времени, ▲ ▼ — каналы, ▲ с первой строки — кнопки «Папка» и «День»,
 * OK — смотреть (эфир или запись из архива), «Назад» — закрыть.
 * Открыт ▼ при просмотре — страница лежит поверх плеера (?over=1, фрейм в video.html, см. Guide в video.js):
 * видео не прерывается, плеер сам уменьшает его в окошко справа вверху, «Назад» просто закрывает фрейм.
 *
 * Список каналов даёт app.js (запрос «guide»), программу каждого канала берём из epg/c/<id>.json —
 * только для видимых строк. Запуск — сообщением «guide.<канал>.<начало передачи, мин | 0>».
 * Время везде — минуты unix, передача — [начало, длительность, название, описание].
 */
(function () {
    "use strict";
    var SPAN = 120, DAY = 1440, ROWS = 7, PAGE = 5, BACK_MAX = 7 * DAY, AHEAD_MAX = 2 * DAY;
    var D = null;          // ответ app.js: { epg, rows: [{ i, num, n, e, sh, a, o, g }], groups: [{ g, n, c }], sel, at }
    var rows = [], groupIdx = 0, selRow = 0, first = 0, selTime = 0, winStart = 0;
    var mode = "grid";     // grid — сетка, head — кнопки шапки, pick — выбор из списка
    var headBtn = 0, pick = null, toastTimer = null;
    var full = {}, queue = [], loading = {}, active = 0;

    function $(id) { return document.getElementById(id); }
    var HOST = /[?&]over=1(&|$)/.test(window.location.search) && window.parent !== window ? window.parent.GuideHost : null;
    function act(a) { if (HOST) HOST.act(a); else TVXVideoPlugin.executeAction(a); }
    function nowMin() { return Math.floor(new Date().getTime() / 60000); }
    function two(n) { return n < 10 ? "0" + n : "" + n; }
    function hm(t) { var d = new Date(t * 60000); return two(d.getHours()) + ":" + two(d.getMinutes()); }
    function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
    function floor30(t) { var d = new Date(t * 60000); return t - (d.getMinutes() % 30); }
    function dayStart(t) { var d = new Date(t * 60000); d.setHours(0, 0, 0, 0); return Math.floor(d.getTime() / 60000); }
    /** Полночь дня со сдвигом off от сегодняшнего (через setDate — верно и при переводе часов). */
    function midnight(off) { var d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + off); return Math.floor(d.getTime() / 60000); }
    var WD = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
    var MON = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
    function dayLabel(t) {
        var s = dayStart(t), d;
        if (s === midnight(0)) return "Сегодня";
        if (s === midnight(-1)) return "Вчера";
        if (s === midnight(1)) return "Завтра";
        d = new Date(s * 60000);
        return WD[d.getDay()] + ", " + d.getDate() + " " + MON[d.getMonth()];
    }
    function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
    function clampTime(t) { var n = nowMin(); return clamp(t, n - BACK_MAX, n + AHEAD_MAX); }

    /* ------------------------------ Программа ------------------------------ */
    /** Программа канала: список, null — нет программы, undefined — ещё грузится. */
    function progs(ch) {
        var l = ch.e ? full[ch.e] : null, r, i;
        if (!l || !ch.sh) return l;
        if (!ch.sl) { // «Канал +2» — та же программа со сдвигом
            r = [];
            for (i = 0; i < l.length; i++) r.push([l[i][0] + ch.sh].concat(l[i].slice(1)));
            ch.sl = r;
        }
        return ch.sl;
    }
    /** Передача, идущая в момент t. */
    function progAt(ch, t) {
        var l = progs(ch), lo = 0, hi, mid, p;
        if (!l) return null;
        hi = l.length - 1;
        while (lo <= hi) {
            mid = (lo + hi) >> 1; p = l[mid];
            if (t < p[0]) hi = mid - 1; else if (t >= p[0] + p[1]) lo = mid + 1; else return p;
        }
        return null;
    }
    function isLive(p, n) { return p[0] <= n && n < p[0] + p[1]; }
    function hasRecord(ch, p, n) { return ch.a > 0 && p[0] < n - 1 && p[0] >= ch.o - 1; }
    /** Видимые строки и соседние — в очередь загрузки (не больше трёх запросов сразу). */
    function need() {
        var k;
        function add(x) {
            var e = rows[x] && rows[x].e;
            if (e && !(e in full) && !loading[e] && queue.indexOf(e) < 0) queue.push(e);
        }
        queue = [];
        for (k = first; k < first + ROWS; k++) add(k);
        for (k = 0; k < 3; k++) { add(first + ROWS + k); add(first - 1 - k); }
        pump();
    }
    function pump() { while (active < 3 && queue.length) load(queue.shift()); }
    function load(e) {
        var x = new XMLHttpRequest(), done = false;
        loading[e] = true; active++;
        function end(list) {
            if (done) return;
            done = true; active--; delete loading[e];
            full[e] = list;
            // Не загрузилось — через полминуты можно попробовать снова.
            if (!list) setTimeout(function () { delete full[e]; need(); }, 30000);
            draw(); pump();
        }
        x.open("GET", D.epg + "c/" + encodeURIComponent(e) + ".json", true);
        x.timeout = 20000;
        x.onload = function () { var d = null; try { if (x.status === 200) d = JSON.parse(x.responseText); } catch (err) { } end(d); };
        x.onerror = x.ontimeout = function () { end(null); };
        x.send();
    }

    /* ------------------------------ Отрисовка ------------------------------ */
    function pct(t) { return (t - winStart) * 100 / SPAN; }
    function draw() {
        if (!D) return;
        var n = nowMin(), h = "", k, t, many = D.groups.length > 1;
        for (t = winStart; t < winStart + SPAN; t += 30) h += '<span style="left:' + pct(t) + '%">' + hm(t) + "</span>";
        $("ruler").innerHTML = h;
        h = "";
        for (k = first; k < Math.min(first + ROWS, rows.length); k++) h += rowHtml(k, n);
        $("rows").innerHTML = h;
        $("nowbox").style.height = (2.6 + 4.6 * Math.min(ROWS, rows.length - first)) + "rem";
        $("now").style.display = n >= winStart && n < winStart + SPAN ? "block" : "none";
        $("now").style.left = pct(n) + "%";
        $("clock").innerHTML = hm(n);
        $("bgroup").style.display = many ? "block" : "none";
        $("bgroup").innerHTML = "★ " + esc(D.groups[groupIdx].n) + " ▾";
        $("bday").innerHTML = esc(dayLabel(selTime)) + " ▾";
        $("bgroup").className = "btn one" + (mode !== "grid" && headBtn === 0 ? " sel" : "");
        $("bday").className = "btn one" + (mode !== "grid" && headBtn === 1 ? " sel" : "");
        $("hint").innerHTML = mode === "pick" ? "▲ ▼ — выбор  ·  OK — выбрать  ·  ◄ — закрыть список"
            : mode === "head" ? (many ? "◄ ► — между кнопками  ·  " : "") + "OK — выбрать  ·  ▼ — к передачам"
            : "◄ ► время  ·  ▲ ▼ каналы  ·  OK смотреть  ·  ▲ с первой строки — " + (many ? "папка и день" : "день") + "  ·  Назад — закрыть";
        details(n);
    }
    function rowHtml(k, n) {
        var ch = rows[k], l = progs(ch), sel = k === selRow, on = sel && mode === "grid", h, i, p, x1, x2, cls, rec, thin, drawn = 0;
        h = '<div class="row" style="top:' + (2.6 + (k - first) * 4.6) + 'rem"><div class="ch one' + (sel ? " sel" : "") + '">' +
            ch.num + "  " + esc(ch.n) + '</div><div class="line">';
        for (i = 0; l && i < l.length; i++) {
            p = l[i];
            if (p[0] + p[1] <= winStart) continue;
            if (p[0] >= winStart + SPAN) break;
            drawn++;
            x1 = pct(Math.max(p[0], winStart)); x2 = pct(Math.min(p[0] + p[1], winStart + SPAN));
            thin = x2 - x1 < 4; // в узкой ячейке текст не помещается
            rec = hasRecord(ch, p, n);
            cls = (isLive(p, n) ? " live" : p[0] + p[1] <= n && !rec ? " past" : "") + (thin ? " thin" : "");
            if (on && selTime >= p[0] && selTime < p[0] + p[1]) cls += " sel";
            h += '<div class="p one' + cls + '" style="left:' + (x1 + 0.12) + "%;width:" + Math.max(0.2, x2 - x1 - 0.24) + '%">' +
                (thin ? "" : (rec ? "<b>⟲ </b>" : "") + esc(p[2])) + "</div>";
        }
        if (!drawn) h += '<div class="p one past' + (on ? " sel" : "") + '" style="left:0.12%;width:99.76%">' + (l === undefined ? "Загрузка…" : "Нет программы") + "</div>";
        return h + "</div></div>";
    }
    function details(n) {
        var ch = rows[selRow], p = ch && progAt(ch, selTime), s;
        if (!ch) return text("", "Нет каналов", "", "");
        if (!p) return text(ch.num + ". " + ch.n, progs(ch) === undefined ? "Загрузка программы…" : "Нет программы на это время", "", "OK — смотреть прямой эфир");
        s = isLive(p, n) ? "● В эфире  ·  OK — смотреть" : p[0] > n ? "Ещё не началась"
            : hasRecord(ch, p, n) ? "⟲ Есть запись  ·  OK — смотреть" : ch.a > 0 ? "Запись недоступна" : "Для этого канала архив недоступен";
        text(ch.num + ". " + ch.n + "   ·   " + dayLabel(p[0]) + ", " + hm(p[0]) + "–" + hm(p[0] + p[1]), p[2], p[3], s);
    }
    function text(a, b, c, d) {
        $("dhead").innerHTML = esc(a); $("dtitle").innerHTML = esc(b); $("ddesc").innerHTML = esc(c); $("dstat").innerHTML = esc(d);
    }
    function toast(t) {
        var el = $("toast");
        el.innerHTML = esc(t); el.style.display = "block";
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { el.style.display = "none"; }, 2500);
    }

    /* ------------------------------ Движение ------------------------------- */
    function showRow() {
        if (selRow < first) first = selRow;
        if (selRow >= first + ROWS) first = selRow - ROWS + 1;
        first = clamp(first, 0, Math.max(0, rows.length - ROWS));
    }
    function moveRow(d) {
        selRow = clamp(selRow + d, 0, Math.max(0, rows.length - 1));
        showRow(); draw(); need();
    }
    /** ◄ ► — к предыдущей / следующей передаче этого канала. */
    function moveTime(dir) {
        var ch = rows[selRow], l, cur, k, p = null;
        if (!ch) return;
        l = progs(ch) || []; cur = progAt(ch, selTime);
        if (dir > 0) {
            for (k = 0; k < l.length; k++) if (cur ? l[k][0] >= cur[0] + cur[1] : l[k][0] > selTime) { p = l[k]; break; }
            selTime = p ? p[0] : floor30(selTime) + 30;
        } else {
            for (k = l.length - 1; k >= 0; k--) if (l[k][0] + l[k][1] <= (cur ? cur[0] : selTime)) { p = l[k]; break; }
            selTime = p ? p[0] : floor30(selTime - 1);
        }
        selTime = clampTime(selTime);
        // Держим выбранную передачу на экране.
        if (selTime < winStart) winStart = floor30(selTime);
        if (selTime >= winStart + SPAN - 20) winStart = floor30(selTime) - 30;
        draw();
    }
    function setGroup(x) {
        var cur = rows[selRow], g = D.groups[x].g, k;
        groupIdx = x; rows = []; selRow = 0;
        for (k = 0; k < D.rows.length; k++) if (g == null || D.rows[k].g === g) {
            if (cur && D.rows[k].i === cur.i) selRow = rows.length;
            rows.push(D.rows[k]);
        }
        first = selRow - 2; showRow(); need();
    }
    function setDay(off) {
        // Тот же час, но в выбранный день.
        selTime = clampTime(midnight(off) + (selTime - dayStart(selTime)));
        winStart = floor30(selTime - 30);
    }
    function openPick() {
        var k, off;
        pick = { items: [], sel: 0 };
        if (headBtn === 0) {
            for (k = 0; k < D.groups.length; k++) pick.items.push({ t: D.groups[k].n + "  (" + D.groups[k].c + ")", v: k });
            pick.sel = groupIdx;
        } else for (off = -6; off <= 1; off++) { // архив — сегодня и 6 дней назад, плюс завтра
            if (dayStart(selTime) === midnight(off)) pick.sel = pick.items.length;
            pick.items.push({ t: dayLabel(midnight(off)), v: off });
        }
        mode = "pick"; drawPick(); draw();
    }
    function drawPick() {
        var el = $("pick"), h = "", k, from = clamp(pick.sel - 4, 0, Math.max(0, pick.items.length - 8));
        for (k = from; k < Math.min(from + 8, pick.items.length); k++) h += '<div class="one' + (k === pick.sel ? " sel" : "") + '">' + esc(pick.items[k].t) + "</div>";
        el.innerHTML = h; el.style.display = "block";
    }
    function closePick(next) { $("pick").style.display = "none"; pick = null; mode = next; draw(); }

    function play() {
        var ch = rows[selRow], p = ch && progAt(ch, selTime), n = nowMin();
        if (!ch) return;
        if (!p || isLive(p, n)) return act("interaction:commit:message:guide." + ch.i + ".0");
        if (p[0] > n) return toast("Передача ещё не началась");
        if (hasRecord(ch, p, n)) return act("interaction:commit:message:guide." + ch.i + "." + p[0]);
        toast(ch.a > 0 ? "Запись этой передачи уже недоступна" : "Для этого канала архив недоступен");
    }

    /* -------------------------------- Пульт -------------------------------- */
    var BACK = { 8: 1, 27: 1, 461: 1, 10009: 1, 4: 1, 166: 1 };
    var openedAt = 0;
    function grab() {
        try { window.focus(); } catch (e) { }
        try { document.body.setAttribute("tabindex", "-1"); document.body.focus(); } catch (e) { }
    }
    function onKey(e) {
        var c = e.keyCode;
        e.preventDefault(); e.stopPropagation();
        if (BACK[c]) {
            if (mode === "pick") return closePick("head");
            if (HOST) return HOST.close();
            return act("interaction:commit:message:" + (D && D.win ? "gback" : "bgexit"));
        }
        if (!D) return;
        // Нажатие, которым открыли телегид, ещё может повторяться.
        if (c === 13 && (e.repeat || new Date().getTime() - openedAt < 500)) return;
        if (mode === "pick") {
            if (c === 38 || c === 40) { pick.sel = clamp(pick.sel + (c === 38 ? -1 : 1), 0, pick.items.length - 1); return drawPick(); }
            if (c === 37) return closePick("head");
            if (c === 13) {
                if (headBtn === 0) setGroup(pick.items[pick.sel].v); else setDay(pick.items[pick.sel].v);
                return closePick("grid");
            }
            return;
        }
        if (mode === "head") {
            if (c === 40) { mode = "grid"; return draw(); }
            if ((c === 37 || c === 39) && D.groups.length > 1) { headBtn = c === 37 ? 0 : 1; return draw(); }
            if (c === 13) return openPick();
            return;
        }
        switch (c) {
            case 37: return moveTime(-1);
            case 39: return moveTime(1);
            case 38:
                if (selRow > 0) return moveRow(-1);
                if (e.repeat) return;
                mode = "head"; headBtn = D.groups.length > 1 ? 0 : 1;
                return draw();
            case 40: return moveRow(1);
            case 34: case 427: return moveRow(PAGE);
            case 33: case 428: return moveRow(-PAGE);
            case 13: return play();
        }
        act("key:code:" + c); // громкость и прочее — MSX
    }

    /* ------------------------------ Окошко эфира ---------------------------- */
    var hls = null;
    function startWin(url) {
        var v = $("wv");
        document.body.className = "win";
        try {
            if (window.Hls && Hls.isSupported()) {
                hls = new Hls({ maxBufferLength: 10 });
                hls.loadSource(url); hls.attachMedia(v);
                // Не пошло через hls.js — встроенным плеером телевизора (как в video.js).
                hls.on(Hls.Events.ERROR, function (ev, d) { if (d && d.fatal) { stopWin(); try { v.src = url; v.play(); } catch (e) { } } });
            } else v.src = url;
            v.play();
        } catch (e) { stopWin(); }
    }
    function stopWin() {
        var v = $("wv");
        try { if (hls) hls.destroy(); } catch (e) { }
        hls = null;
        try { v.pause(); v.removeAttribute("src"); v.load(); } catch (e) { }
    }

    /* ------------------------------ Плагин MSX ----------------------------- */
    function start(data) {
        var k;
        if (data && data.response) data = data.response; // MSX заворачивает ответ
        if (!data || data.error || !data.rows) return text("", "Программа передач не открылась", data && data.error, "Назад — закрыть");
        D = data; selTime = data.at || nowMin(); winStart = floor30(selTime - 30);
        if (data.win) startWin(data.win);
        setGroup(0);
        for (k = 0; k < rows.length; k++) if (rows[k].i === data.sel) selRow = k;
        first = selRow - 2; showRow(); draw(); need();
        setInterval(draw, 30000);
    }
    function Player() {
        this.init = function () { };
        this.ready = function () {
            openedAt = new Date().getTime();
            document.addEventListener("keydown", onKey, true);
            window.addEventListener("blur", function () { setTimeout(grab, 200); });
            grab();
            TVXVideoPlugin.stopLoading();
            TVXVideoPlugin.startPlayback(true);
            TVXVideoPlugin.setState(TVXVideoState.PLAYING);
            TVXVideoPlugin.requestInteractionResponse("guide@" + TVXServices.urlParams.get("app"), start);
        };
        /** Сообщения MSX: fg — на экране только телегид, pl — поверх показана панель плеера MSX (она не нужна). */
        this.handleData = function (data) {
            var m = data && data.message;
            if (m === "pl") act("player:hide");
            if (m === "fg" || m === "pl") grab();
        };
        this.dispose = function () { stopWin(); };
        this.play = function () { }; this.pause = function () { }; this.stop = function () { };
        this.getDuration = function () { return 0; };
        this.getPosition = function () { return 0; };
        this.setPosition = function () { };
        this.setVolume = function () { }; this.getVolume = function () { return 100; };
        this.setMuted = function () { }; this.isMuted = function () { return false; };
        this.getSpeed = function () { return 1; }; this.setSpeed = function () { };
        this.getUpdateData = function () { return { position: 0, duration: 0, speed: 1 }; };
    }
    function scale() { document.documentElement.style.fontSize = (window.innerHeight / 54) + "px"; }
    scale();
    window.addEventListener("resize", scale);

    if (HOST) { // поверх видео: с MSX говорит video.js, кнопки передаёт он же
        document.addEventListener("DOMContentLoaded", function () {
            openedAt = new Date().getTime();
            document.body.className = "win";
            HOST.ready(onKey);
            HOST.load(start);
        });
        return;
    }
    TVXPluginTools.onReady(function () {
        TVXVideoPlugin.setupPlayer(new Player());
        TVXVideoPlugin.init();
    });
})();
