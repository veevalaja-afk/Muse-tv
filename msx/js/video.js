/******************************************************************************
 * Muse TV — видеоплагин для Media Station X (ES5).
 *
 * Порядок попыток:
 *   1) HLS.js (грузится лениво) — понимает HEVC и AC-3 внутри MPEG-TS;
 *   2) кодек не принят браузером, нет картинки или отброшен звук (AC-3) —
 *      встроенный HLS-плеер телевизора с аппаратными декодерами;
 *   3) встроенный не смог, а через HLS.js была картинка без звука —
 *      возвращаемся к видео без звука, а не к ошибке;
 *   4) &alt= — запасные линии канала, &nat= — линия для встроенного
 *      плеера MSX (RuTube/НТВ), когда свои линии кончились.
 *
 * Параметры: ?url=&alt=&nat=&clk=tl|tr|bl|br&keys=1&arc=1&ua=&ref=
 *            &tl=1&ts=&te=&live=1&lu=&ct=&cs=  (шкала эфира/архива)
 * Кнопки пульта при keys=1: ◄► соседние каналы (в записи — перемотка
 * ∓1 мин), ▲ список поверх видео, ▼ программа, цифры — номер канала.
 ******************************************************************************/
(function () {
    "use strict";

    var HLS_SRC = "js/lib/hls-1.7.4.min.js";
    var LINE_TIMEOUT = 25000;   // линия не запустилась — следующая
    var PICTURE_TIMEOUT = 6000; // звук есть, картинки нет — кодек не принят

    var video = null, hls = null;
    var lines = [], lineIdx = 0, url = "", natUrl = "";
    var engine = "";            // "hls" | "native"
    var started = false, ended = false, disposed = false;
    var hasVideoTrack = false, audioDropped = false, retriedHls = false;
    var nativeTried = false, mediaRecovered = false, netRetries = 0;
    var picTimer = null, lineTimer = null, statusTimer = null;
    var codecInfo = "";
    var ua = "", ref = "";
    var hlsLoading = false, hlsWaiters = [];
    var suppressErrorUntil = 0;

    /* ---- Шкала эфира/архива: поток «живой», перемотка — перезапуск
       с нужного момента (utc/lutc, flussonic, catchup-source). ---- */
    var TL = null, seekTimer = null, seekTarget = null;
    function nowSec() { return Math.floor(Date.now() / 1000); }
    function pad2(n) { return n < 10 ? "0" + n : "" + n; }
    function fillTemplate(tpl, start, dur, now) {
        var d = new Date(start * 1000);
        var map = {
            "${start}": start, "${end}": start + dur, "${timestamp}": now,
            "${offset}": now - start, "${duration}": dur,
            "{utc}": start, "{start}": start, "{utcend}": start + dur,
            "{end}": start + dur, "{lutc}": now, "{now}": now,
            "{timestamp}": now, "{duration}": dur, "{offset}": now - start,
            "{Y}": d.getUTCFullYear(), "{m}": pad2(d.getUTCMonth() + 1),
            "{d}": pad2(d.getUTCDate()), "{H}": pad2(d.getUTCHours()),
            "{M}": pad2(d.getUTCMinutes()), "{S}": pad2(d.getUTCSeconds())
        }, k;
        for (k in map) {
            if (Object.prototype.hasOwnProperty.call(map, k)) {
                tpl = tpl.split(k).join(String(map[k]));
            }
        }
        return tpl;
    }
    function archiveUrl(start) {
        var u = TL.lu, now = nowSec(), dur = Math.max(60, TL.te - start), f;
        if (TL.cs) {
            f = fillTemplate(TL.cs, start, dur, now);
            return (TL.ct === "append" || (f.indexOf("http") !== 0 && f.charAt(0) !== "/"))
                ? u + f : f;
        }
        if (/^(flussonic|flussonic-hls|fs|flussonic-ts)$/.test(TL.ct || "")) {
            var q = u.indexOf("?") >= 0 ? u.substring(u.indexOf("?")) : "";
            var path = u.replace(/\?.*$/, "");
            var base = path.replace(/\/[^\/]*$/, ""), file = path.replace(/^.*\//, ""), nf, nm;
            if (/\.m3u8$/.test(file)) {
                nm = file.replace(/\.m3u8$/, "");
                nf = (/^(index|mono|video)$/.test(nm) ? nm : "index") +
                     "-" + start + "-" + dur + ".m3u8";
            } else if (/\.ts$/.test(file)) {
                nf = "timeshift_abs-" + start + ".ts";
            } else {
                nf = file + "/index-" + start + "-" + dur + ".m3u8";
            }
            return base + "/" + nf + q;
        }
        return u + (u.indexOf("?") >= 0 ? "&" : "?") + "utc=" + start + "&lutc=" + now;
    }
    function setupTimeline() {
        var P = TVXServices.urlParams;
        var ts = parseInt(P.get("ts"), 10), te = parseInt(P.get("te"), 10), n = nowSec();
        if (P.get("tl") !== "1" || !(ts > 0) || !(te > 0) || !P.get("lu")) return;
        TL = { ts: ts, te: te, lu: P.get("lu"), ct: P.get("ct") || "",
               cs: P.get("cs") || "", isLiveScale: P.get("live") === "1",
               live: P.get("live") === "1", base: ts };
        // Список мог быть открыт давно — шкала эфира не длиннее 4 часов.
        if (TL.isLiveScale && n - TL.ts > 4 * 3600) { TL.ts = n - 3600; TL.te = n; }
    }
    function tlPos() {
        if (seekTarget != null) return seekTarget;
        if (TL.live) return Math.max(0, nowSec() - TL.ts);
        return Math.max(0, TL.base - TL.ts + (video ? video.currentTime || 0 : 0));
    }
    function tlDur() {
        var end = TL.isLiveScale ? Math.max(TL.te, nowSec()) : TL.te;
        return Math.max(end - TL.ts, tlPos(), 1);
    }
    function tlSeek(pos) {
        var n = nowSec();
        var max = (TL.isLiveScale ? n : Math.min(n, TL.te)) - TL.ts;
        pos = Math.max(0, Math.min(pos, max));
        seekTarget = pos;
        // Нажатия подряд складываются: поток перезапускаем один раз.
        if (seekTimer) clearTimeout(seekTimer);
        seekTimer = setTimeout(function () {
            var t = TL.ts + seekTarget;
            var live = TL.isLiveScale && t >= nowSec() - 20;
            seekTimer = null;
            seekTarget = null;
            if (live && TL.live) return;
            if (!live && !TL.live &&
                    Math.abs(t - (TL.base + (video ? video.currentTime || 0 : 0))) < 5) return;
            TL.live = live;
            TL.base = live ? 0 : t;
            restart(live ? TL.lu : archiveUrl(t));
        }, 900);
    }
    function restart(newUrl) {
        if (!video || disposed) return;
        clearPic();
        url = newUrl;
        netRetries = 0;
        mediaRecovered = false;
        ended = false;
        tvx("startLoading");
        if (engine === "native") {
            video.src = url;
            safePlay();
        } else {
            destroyHls();
            resetElement();
            startHls();
        }
    }

    /* ---- Служебное ---- */
    function tvx(method) {
        try {
            if (typeof TVXVideoPlugin !== "undefined" &&
                    typeof TVXVideoPlugin[method] === "function") {
                TVXVideoPlugin[method].apply(TVXVideoPlugin,
                    Array.prototype.slice.call(arguments, 1));
            }
        } catch (e) {}
    }
    function log(t) { tvx("debug", "Muse TV video: " + t); }
    /** Строка внизу экрана — только когда что-то пошло не так. */
    function status(t) {
        var el = document.getElementById("status");
        if (!el) return;
        el.innerHTML = "";
        el.appendChild(document.createTextNode(t));
        el.style.display = "block";
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = setTimeout(function () { el.style.display = "none"; }, 15000);
    }
    function mseInfo() {
        var MS = window.MediaSource || window.WebKitMediaSource;
        function s(t) {
            try { return MS && MS.isTypeSupported(t) ? "+" : "-"; }
            catch (e) { return "?"; }
        }
        return "MSE hvc1" + s('video/mp4; codecs="hvc1.1.6.L120.90"') +
            " hev1" + s('video/mp4; codecs="hev1.1.6.L120.90"') +
            " avc" + s('video/mp4; codecs="avc1.64001f"') +
            " ac3" + s('audio/mp4; codecs="ac-3"') +
            " ec3" + s('audio/mp4; codecs="ec-3"');
    }
    function safePlay() {
        if (!video || disposed) return;
        try {
            var p = video.play();
            if (p && typeof p.catch === "function") p.catch(function () {});
        } catch (e) {}
    }
    function clearPic() { if (picTimer) { clearTimeout(picTimer); picTimer = null; } }
    function clearLineTimer() {
        if (lineTimer) { clearTimeout(lineTimer); lineTimer = null; }
    }
    function destroyHls() {
        if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    }
    function resetElement() {
        suppressErrorUntil = Date.now() + 600;
        if (!video) return;
        try { video.removeAttribute("src"); } catch (e) {}
        try { video.load(); } catch (e) {}
    }
    function loadHlsLibrary(cb) {
        if (typeof Hls !== "undefined") { cb(true); return; }
        hlsWaiters.push(cb);
        if (hlsLoading) return;
        hlsLoading = true;
        var done = false;
        function finish(ok) {
            if (done) return;
            done = true;
            hlsLoading = false;
            var waiters = hlsWaiters;
            hlsWaiters = [];
            for (var i = 0; i < waiters.length; i++) waiters[i](ok);
        }
        var script = document.createElement("script");
        script.type = "text/javascript";
        script.src = HLS_SRC;
        script.onload = function () { finish(typeof Hls !== "undefined"); };
        script.onerror = function () { finish(false); };
        script.onreadystatechange = function () {
            if (script.readyState === "loaded" || script.readyState === "complete") {
                finish(typeof Hls !== "undefined");
            }
        };
        (document.head || document.documentElement).appendChild(script);
    }

    /* ---- События элемента video ---- */
    function audioOnly() {
        var levels = hls && hls.levels, i;
        if (hasVideoTrack || !levels || !levels.length) return false;
        for (i = 0; i < levels.length; i++) {
            if (levels[i].videoCodec || !levels[i].audioCodec) return false;
        }
        return true;
    }
    function onWaiting() { tvx("startLoading"); }
    function onPlaying() {
        tvx("stopLoading");
        tvx("setState", typeof TVXVideoState !== "undefined" ? TVXVideoState.PLAYING : 2);
        netRetries = 0;
        mediaRecovered = false;
        clearPic();
        // Звук идёт, картинки нет — видеокодек не принят браузером.
        picTimer = setTimeout(function () {
            picTimer = null;
            if (disposed || !video || video.videoWidth || audioOnly()) return;
            if (engine === "hls") fallback("нет картинки (видеокодек)");
            else status("Встроенный плеер: звук без картинки. " + codecInfo + " " + mseInfo());
        }, PICTURE_TIMEOUT);
    }
    function onPaused() {
        tvx("stopLoading");
        tvx("setState", typeof TVXVideoState !== "undefined" ? TVXVideoState.PAUSED : 3);
    }
    function onReady() {
        if (!video || disposed) return;
        clearLineTimer();
        if (!started) {
            started = true;
            log("ready (" + engine + ")");
            tvx("applyVolume");
            tvx("stopLoading");
            tvx("startPlayback", true);
        } else {
            tvx("stopLoading");
            safePlay();
        }
    }
    function onError() {
        if (!video || !video.error || disposed) return;
        if (Date.now() < suppressErrorUntil) {
            setTimeout(function () {
                if (!disposed && video && video.error && video.readyState === 0) onError();
            }, 700);
            return;
        }
        var code = video.error.code;
        if (engine === "hls") { fallback("ошибка " + code); return; }
        // Встроенный не смог, а через HLS.js была картинка без звука —
        // лучше видео без звука, чем ошибка.
        if (audioDropped && !retriedHls) {
            retriedHls = true;
            resetElement();
            status("Звук этого канала (AC3/Dolby) телевизор не воспроизводит — показываю без звука." +
                (/Android/i.test(navigator.userAgent || "")
                    ? " Со звуком: программа канала → «Смотреть во внешнем плеере»." : ""));
            startHls();
            return;
        }
        if (nextLine("ошибка " + code)) return;
        tvx("stopLoading");
        tvx("error", (code === 3 || code === 4)
            ? "Телевизор не может воспроизвести формат этого канала (код " + code + ")"
            : "Ошибка видео (код " + code + ")");
    }
    function onEnded() {
        if (!ended) { ended = true; tvx("stopPlayback"); }
    }

    /* ---- Линии и движки ---- */
    function startLine() {
        url = lines[lineIdx];
        hasVideoTrack = false;
        mediaRecovered = false;
        netRetries = 0;
        nativeTried = false;
        audioDropped = false;
        retriedHls = false;
        codecInfo = "";
        clearLineTimer();
        if (lines.length > 1 || natUrl) {
            lineTimer = setTimeout(function () {
                lineTimer = null;
                if (!disposed && video && !(video.currentTime > 0)) {
                    nextLine("нет ответа 25 с");
                }
            }, LINE_TIMEOUT);
        }
        tvx("startLoading");
        startHls();
    }
    function nextLine(reason) {
        if (lineIdx + 1 >= lines.length) {
            clearLineTimer();
            if (!natUrl) return false;
            log("линии кончились (" + reason + ") -> встроенный плеер MSX");
            destroyHls();
            resetElement();
            tvx("executeAction", "video:" + natUrl);
            return true;
        }
        log("линия " + (lineIdx + 1) + " не работает (" + reason + ")");
        clearPic();
        destroyHls();
        resetElement();
        lineIdx++;
        status("Резервная линия " + (lineIdx + 1) + " из " + lines.length);
        startLine();
        return true;
    }
    function startNative() {
        engine = "native";
        nativeTried = true;
        log("native " + (video.canPlayType
            ? video.canPlayType("application/vnd.apple.mpegurl") : "?"));
        video.src = url;
        try { video.load(); } catch (e) {}
        safePlay();
    }
    var fallbackPending = false;
    function fallback(reason) {
        if (fallbackPending || disposed) return;
        fallbackPending = true;
        setTimeout(function () {
            fallbackPending = false;
            if (!disposed) doFallback(reason);
        }, 0);
    }
    function doFallback(reason) {
        clearPic();
        if (nativeTried) {
            if (nextLine(reason)) return;
            tvx("stopLoading");
            status("Не воспроизводится: " + reason + ". " + codecInfo + " " + mseInfo());
            tvx("error", "Канал не воспроизводится: " + reason);
            return;
        }
        status("HLS.js: " + reason + " -> встроенный плеер. " + codecInfo + " " + mseInfo());
        tvx("warn", "Встроенный плеер телевизора: " + reason);
        destroyHls();
        resetElement();
        tvx("startLoading");
        startNative();
    }
    function startHls() {
        loadHlsLibrary(function (ok) {
            if (disposed) return;
            if (!ok || typeof Hls === "undefined" || !Hls.isSupported()) {
                // Нет MSE/hls.js — встроенный плеер телевизора.
                if (!nativeTried) { startNative(); return; }
                if (nextLine("hls.js недоступен")) return;
                tvx("stopLoading");
                tvx("error", "Канал не воспроизводится: плеер HLS.js недоступен");
                return;
            }
            engine = "hls";
            destroyHls();
            var config = {
                enableWorker: true,
                lowLatencyMode: false,
                backBufferLength: 30,
                startPosition: TL && !TL.live ? 0 : -1
            };
            if (ua || ref) {
                config.xhrSetup = function (xhr) {
                    if (ua) { try { xhr.setRequestHeader("User-Agent", ua); } catch (e) {} }
                    if (ref) { try { xhr.setRequestHeader("Referer", ref); } catch (e) {} }
                };
            }
            var instance = new Hls(config);
            hls = instance;
            instance.subtitleDisplay = false;
            instance.on(Hls.Events.FRAG_PARSING_INIT_SEGMENT, function (ev, data) {
                if (hls !== instance) return;
                var t = data && data.tracks;
                if (!t) return;
                if (t.video || t.audiovideo) hasVideoTrack = true;
                codecInfo = "Поток: " +
                    (t.video ? t.video.codec
                        : t.audiovideo ? t.audiovideo.codec : "без видео") +
                    " / " + (t.audio ? t.audio.codec : "-") + ".";
                log(codecInfo);
                // hls.js отбросил звук, который браузер не принимает (AC-3):
                // пробуем встроенный плеер с аппаратным декодером.
                if (!retriedHls && t.video && !t.audio && !t.audiovideo &&
                        !(instance.audioTracks && instance.audioTracks.length)) {
                    audioDropped = true;
                    fallback("звук не поддерживается браузером (AC3?)");
                }
            });
            instance.on(Hls.Events.BUFFER_CODECS, function (ev, data) {
                if (hls === instance && data && (data.video || data.audiovideo)) {
                    hasVideoTrack = true;
                }
            });
            instance.on(Hls.Events.ERROR, function (ev, data) {
                if (disposed || hls !== instance || !data) return;
                var d = data.details, E = Hls.ErrorDetails;
                if (d === E.BUFFER_ADD_CODEC_ERROR ||
                        d === E.BUFFER_INCOMPATIBLE_CODECS_ERROR ||
                        d === E.MANIFEST_INCOMPATIBLE_CODECS_ERROR) {
                    fallback("кодек не поддерживается браузером");
                    return;
                }
                if (!data.fatal) return;
                if (d === E.MANIFEST_LOAD_ERROR || d === E.MANIFEST_LOAD_TIMEOUT ||
                        d === E.MANIFEST_PARSING_ERROR) {
                    fallback(d);
                    return;
                }
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRetries < 3) {
                    netRetries++;
                    log("network error, retry " + netRetries);
                    try { instance.startLoad(); } catch (e) {}
                } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
                    mediaRecovered = true;
                    try { instance.recoverMediaError(); } catch (e) {}
                } else {
                    fallback(data.details || "ошибка");
                }
            });
            instance.loadSource(url);
            instance.attachMedia(video);
        });
    }

    /* ---- Часы поверх видео ---- */
    var clockTimer = null;
    function startClock(pos) {
        var el = document.getElementById("clock");
        if (!el || !pos) return;
        el.className = pos;
        function tick() {
            var d = new Date();
            el.innerHTML = "";
            el.appendChild(document.createTextNode(
                pad2(d.getHours()) + ":" + pad2(d.getMinutes())));
            el.style.display = "block";
        }
        tick();
        clockTimer = setInterval(tick, 10000);
    }

    /* ---- Кнопки пульта ----
       MSX не даёт переназначить стрелки в плеере, поэтому фокус забирает
       плагин; необработанное отдаём MSX действием key:code:N. Пока открыто
       окно MSX (панель/список/программа), все кнопки — MSX. */
    var RemoteKeys = (function () {
        var on = false, archive = false, forward = false;
        var num = "", numTimer = null;
        var BACK = { 8: 1, 27: 1, 461: 1, 10009: 1, 4: 1, 166: 1 };
        function act(a) { tvx("executeAction", a); }
        function grab() {
            try { window.focus(); } catch (e) {}
            try {
                document.body.setAttribute("tabindex", "-1");
                document.body.focus();
            } catch (e) {}
        }
        function release() {
            forward = true;
            try {
                if (document.activeElement && document.activeElement.blur) {
                    document.activeElement.blur();
                }
            } catch (e) {}
            try { window.parent.focus(); } catch (e) {}
        }
        function digit(e) {
            var c = e.keyCode;
            if (c >= 48 && c <= 57) return c - 48;
            if (c >= 96 && c <= 105) return c - 96;
            return -1;
        }
        function showNum() {
            var el = document.getElementById("num");
            if (!el) return;
            el.innerHTML = num || "";
            el.style.display = num ? "block" : "none";
        }
        function gotoNum() {
            var n = parseInt(num, 10);
            if (numTimer) { clearTimeout(numTimer); numTimer = null; }
            num = "";
            showNum();
            if (n > 0) act("player:goto:number:" + n);
        }
        function onKey(e) {
            if (!on) return;
            var c = e.keyCode, d = digit(e);
            if (e.preventDefault) e.preventDefault();
            if (e.stopPropagation) e.stopPropagation();
            if (forward) {
                // Окно MSX открыто: все кнопки принадлежат ему.
                act("key:code:" + c);
                if (BACK[c]) forward = false;
                return;
            }
            if (d >= 0) {
                if (num.length >= 4) num = "";
                num += String(d);
                showNum();
                if (numTimer) clearTimeout(numTimer);
                numTimer = setTimeout(gotoNum, num.length >= 4 ? 300 : 2000);
                return;
            }
            if (num) {
                if (c === 13) { gotoNum(); return; }
                if (BACK[c]) {
                    if (numTimer) clearTimeout(numTimer);
                    numTimer = null; num = ""; showNum();
                    return;
                }
            }
            switch (c) {
                case 37: // ◄
                    act(archive ? "player:seek:-60" : "player:prev");
                    return;
                case 39: // ►
                    act(archive ? "player:seek:+60" : "player:next");
                    return;
                case 38: // ▲ список каналов поверх видео
                    release();
                    act("interaction:commit:message:keep");
                    return;
                case 40: // ▼ программа передач поверх панели плеера
                    release();
                    act("player:show");
                    setTimeout(function () { act("player:button:content:execute"); }, 300);
                    return;
                case 13: // OK — панель плеера MSX
                    act("key:code:" + c);
                    release();
                    return;
                default:
                    act("key:code:" + c);
                    return;
            }
        }
        return {
            start: function () {
                var P = TVXServices.urlParams;
                on = P.get("keys") === "1";
                archive = P.get("arc") === "1";
                forward = false;
                num = "";
                showNum();
                if (!on) return;
                document.addEventListener("keydown", onKey, true);
                window.addEventListener("blur", function () {
                    if (on && !forward) setTimeout(grab, 200);
                });
                grab();
            },
            stop: function () {
                on = false;
                document.removeEventListener("keydown", onKey, true);
                if (numTimer) clearTimeout(numTimer);
            },
            scene: function (message) {
                if (!on) return;
                if (message === "fg") { forward = false; grab(); }
                else if (message === "pl") release();
            }
        };
    })();

    /* ---- Плагин MSX ---- */
    function Player() {
        this.init = function () {
            video = document.getElementById("player");
            if (!video) return;
            video.addEventListener("canplay", onReady);
            video.addEventListener("error", onError);
            video.addEventListener("ended", onEnded);
            video.addEventListener("waiting", onWaiting);
            video.addEventListener("playing", onPlaying);
            video.addEventListener("pause", onPaused);
            video.addEventListener("seeked", function () { tvx("stopLoading"); });
        };
        this.ready = function () {
            if (!video) { tvx("error", "Плеер не инициализирован"); return; }
            var P = TVXServices.urlParams;
            url = P.get("url") || "";
            ua = P.get("ua") || "";
            ref = P.get("ref") || "";
            natUrl = P.get("nat") || "";
            setupTimeline();
            if (!url) { tvx("warn", "Нет адреса потока"); return; }
            lines = [url].concat((P.get("alt") || "").split(" "))
                .filter(function (u) { return !!u; });
            lineIdx = 0;
            startClock(P.get("clk"));
            RemoteKeys.start();
            startLine();
        };
        this.dispose = function () {
            disposed = true;
            clearPic();
            clearLineTimer();
            if (seekTimer) clearTimeout(seekTimer);
            if (clockTimer) clearInterval(clockTimer);
            RemoteKeys.stop();
            destroyHls();
            if (video) {
                try { video.pause(); } catch (e) {}
                resetElement();
                video = null;
            }
        };
        this.play = function () { safePlay(); };
        this.pause = function () { if (video) try { video.pause(); } catch (e) {} };
        this.stop = function () { if (video) try { video.pause(); } catch (e) {} };
        this.getDuration = function () {
            return TL ? tlDur() : video && isFinite(video.duration) ? video.duration : 0;
        };
        this.getPosition = function () {
            return TL ? tlPos() : video ? video.currentTime : 0;
        };
        this.setPosition = function (pos) {
            if (TL) tlSeek(pos);
            else if (video && isFinite(pos)) {
                try { video.currentTime = pos; } catch (e) {}
            }
        };
        this.setVolume = function (v) {
            if (video) video.volume = Math.max(0, Math.min(1, v / 100));
        };
        this.getVolume = function () {
            return video ? Math.round(video.volume * 100) : 100;
        };
        this.setMuted = function (m) { if (video) video.muted = !!m; };
        this.isMuted = function () { return video ? video.muted : false; };
        this.getSpeed = function () { return video ? video.playbackRate : 1; };
        this.setSpeed = function (s) { if (video && s > 0) video.playbackRate = s; };
        this.handleData = function (data) {
            RemoteKeys.scene(data && data.message);
        };
        this.getUpdateData = function () {
            return { position: this.getPosition(), duration: this.getDuration(),
                     speed: this.getSpeed() };
        };
    }

    if (typeof TVXPluginTools !== "undefined" &&
            typeof TVXPluginTools.onReady === "function") {
        TVXPluginTools.onReady(function () {
            TVXVideoPlugin.setupPlayer(new Player());
            TVXVideoPlugin.init();
        });
    }
})();
