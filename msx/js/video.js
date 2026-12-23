/*
 * Видеоплагин IPTV Player для MSX (ES5).
 * 1) hls.js 1.7 — понимает HEVC и AC-3 внутри MPEG-TS (в плагине MSX стоит 1.5.8 без HEVC-TS).
 * 2) Если браузер телевизора не принимает кодек через MSE (нет картинки или ошибка кодека) —
 *    автоматически переключаемся на встроенный HLS-плеер телевизора (<video src>), который
 *    использует аппаратные декодеры (на Hisense VIDAA он обычно умеет HEVC и AC-3).
 * 3) &alt=<ссылка ссылка …> — запасные линии эфира (через пробел): основная не работает ни в HLS.js,
 *    ни во встроенном плеере, или не запустилась за 25 с — переходим на следующую.
 * 4) &nat=<ссылка> — линия, которую браузер не загрузит (RuTube, НТВ): когда свои линии кончились,
 *    отдаём её встроенному плееру MSX.
 * 5) &keys=1 — кнопки пульта обрабатывает плагин (см. RemoteKeys): ◄► — соседние каналы
 *    (&arc=1 — запись: перемотка ∓1 мин), ▲ — к меню (канал играет фоном), ▼ — программа передач, цифры — номер канала.
 *    &app=<адрес interaction-плагина> — ▼ показывает программу поверх видео (см. Guide), не прерывая его.
 * Параметры: ?url=<поток>&e=auto|native&alt=…&nat=…&keys=1&arc=1
 */
function IptvVideo() {
    var player = null, hls = null, url = "", engine = "", started = false, ended = false;
    var hasVideo = false, mediaRecovered = false, netRetries = 0, picTimer = null, nativeTried = false;
    var audioDropped = false, retriedHls = false;
    var lines = [], lineIdx = 0, lineTimer = null, forceNative = false;

    var codecInfo = "", statusTimer = null;

    /* ---- Перемотка архива/эфира: поток провайдера «живой» (utc=начало), поэтому перематываем,
       перезапуская его с нужного момента. Шкала: от TL.ts до TL.te (секунды, unix). ---- */
    var TL = null, seekTimer = null, seekTarget = null;
    function nowSec() { return Math.floor(new Date().getTime() / 1000); }
    function two(n) { return (n < 10 ? "0" : "") + n; }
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
    /** Та же логика, что archiveUrl() в app.js. */
    function arcUrl(start) {
        var u = TL.lu, now = nowSec(), d = Math.max(60, TL.te - start), f, q, path, base, file, name, nf;
        if (TL.cs) {
            f = fill(TL.cs, start, now, d);
            return TL.ct === "append" || (f.indexOf("http") !== 0 && f.charAt(0) !== "/") ? u + f : f;
        }
        if (/^(flussonic|flussonic-hls|fs|flussonic-ts)$/.test(TL.ct || "")) {
            q = u.indexOf("?") >= 0 ? u.substring(u.indexOf("?")) : ""; path = u.replace(/\?.*$/, "");
            base = path.replace(/\/[^\/]*$/, ""); file = path.replace(/^.*\//, "");
            if (/\.m3u8$/.test(file)) { name = file.replace(/\.m3u8$/, ""); nf = (/^(index|mono|video)$/.test(name) ? name : "index") + "-" + start + "-" + d + ".m3u8"; }
            else if (/\.ts$/.test(file)) nf = "timeshift_abs-" + start + ".ts";
            else nf = file + "/index-" + start + "-" + d + ".m3u8";
            return base + "/" + nf + q;
        }
        return u + (u.indexOf("?") >= 0 ? "&" : "?") + "utc=" + start + "&lutc=" + now;
    }
    function setupTimeline() {
        var P = TVXServices.urlParams, ts = parseInt(P.get("ts"), 10), te = parseInt(P.get("te"), 10), n = nowSec();
        if (P.get("tl") !== "1" || !(ts > 0) || !(te > 0) || !P.get("lu")) return;
        var tb = parseInt(P.get("tb"), 10); // запись продолжается не с начала (после программы передач)
        TL = { ts: ts, te: te, lu: P.get("lu"), ct: P.get("ct") || "", cs: P.get("cs") || "", line: P.get("live") === "1", base: tb > ts && tb < te ? tb : ts };
        TL.live = TL.line; // line — шкала эфира (до «сейчас»), live — сейчас играет прямой эфир
        // Список каналов мог быть открыт давно — шкала эфира не длиннее 4 часов.
        if (TL.line && n - TL.ts > 4 * 3600) { TL.ts = n - 3600; TL.te = n; }
    }
    /** Позиция на шкале (секунды от TL.ts). */
    function tlPos() {
        if (seekTarget != null) return seekTarget;
        if (TL.live) return Math.max(0, nowSec() - TL.ts);
        return Math.max(0, TL.base - TL.ts + (player ? player.currentTime || 0 : 0));
    }
    /** Для кнопок пульта: секунда записи, которая сейчас на экране (▼ — продолжить с неё после программы). */
    window.arcPos = function () { return TL && !TL.live ? Math.round(TL.ts + tlPos()) : 0; };
    function tlDur() {
        var end = TL.line ? Math.max(TL.te, nowSec()) : TL.te;
        return Math.max(end - TL.ts, tlPos(), 1);
    }
    function tlSeek(p) {
        var n = nowSec(), max = (TL.line ? n : Math.min(n, TL.te)) - TL.ts;
        p = Math.max(0, Math.min(p, max));
        seekTarget = p;
        // Кнопки перемотки жмут подряд — поток перезапускаем один раз, когда нажатия закончились.
        if (seekTimer) clearTimeout(seekTimer);
        seekTimer = setTimeout(function () {
            var t = TL.ts + seekTarget, live = TL.line && t >= nowSec() - 20;
            seekTimer = null; seekTarget = null;
            if (live && TL.live) return; // уже эфир
            if (!live && !TL.live && Math.abs(t - (TL.base + (player.currentTime || 0))) < 5) return; // то же место
            TL.live = live;
            TL.base = live ? 0 : t;
            restart(live ? TL.lu : arcUrl(t));
        }, 900);
    }
    /** Перезапуск того же плеера с новой ссылкой (перемотка). */
    function restart(newUrl) {
        if (!player) return;
        clearPic();
        url = newUrl; netRetries = 0; mediaRecovered = false; ended = false;
        TVXVideoPlugin.startLoading();
        if (engine === "native") { player.src = url; player.load(); }
        else { destroyHls(); try { player.removeAttribute("src"); player.load(); } catch (e) {} startHls(); }
    }
    function log(t) { TVXVideoPlugin.debug("IPTV video: " + t); }
    /** Строка внизу экрана — только когда что-то пошло не так (видно и на фото с телевизора). */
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
        function s(t) { try { return MS && MS.isTypeSupported(t) ? "+" : "-"; } catch (e) { return "?"; } }
        return "MSE hvc1" + s('video/mp4; codecs="hvc1.1.6.L120.90"') + " hev1" + s('video/mp4; codecs="hev1.1.6.L120.90"') +
            " avc" + s('video/mp4; codecs="avc1.64001f"') + " ac3" + s('audio/mp4; codecs="ac-3"') + " ec3" + s('audio/mp4; codecs="ec-3"');
    }
    function note(t) { if (typeof TVXVideoPlugin.warn === "function") TVXVideoPlugin.warn(t); else log(t); }
    function clearPic() { if (picTimer) { clearTimeout(picTimer); picTimer = null; } }

    function onWaiting() { TVXVideoPlugin.startLoading(); }
    function onPlaying() {
        TVXVideoPlugin.stopLoading();
        TVXVideoPlugin.setState(TVXVideoState.PLAYING);
        // Звук есть, а картинки нет -> видеокодек не принят. Пробуем встроенный плеер.
        clearPic();
        if (engine === "hls") picTimer = setTimeout(function () {
            picTimer = null;
            if (player && engine === "hls" && !player.videoWidth && !audioOnly()) fallback("нет картинки (видеокодек)");
        }, 6000);
        else if (engine === "native") picTimer = setTimeout(function () {
            picTimer = null;
            if (player && !player.videoWidth && !audioOnly()) status("Встроенный плеер: звук без картинки. " + codecInfo + " " + mseInfo());
        }, 6000);
    }
    function onPaused() { TVXVideoPlugin.stopLoading(); TVXVideoPlugin.setState(TVXVideoState.PAUSED); }
    function onContinue() { TVXVideoPlugin.stopLoading(); }
    function onReady() {
        if (!player) return;
        clearLineTimer();
        if (!started) {
            started = true;
            log("ready (" + engine + ")");
            TVXVideoPlugin.applyVolume();
            TVXVideoPlugin.stopLoading();
            TVXVideoPlugin.startPlayback(true);
        } else {
            TVXVideoPlugin.stopLoading();
            try { player.play(); } catch (e) {}
        }
    }
    function onError() {
        if (!player || !player.error) return;
        var code = player.error.code;
        if (engine === "hls") { fallback("ошибка " + code); return; }
        // Встроенный плеер не смог, а через HLS.js была картинка (не было только звука) —
        // лучше показать видео без звука, чем ошибку.
        if (audioDropped && !retriedHls) {
            retriedHls = true;
            try { player.removeAttribute("src"); player.load(); } catch (e) {}
            status("Звук этого канала (AC3/Dolby) телевизор не воспроизводит — показываю без звука." +
                (/Android/i.test(navigator.userAgent) ? " Со звуком: программа канала → «Смотреть во внешнем плеере»." : ""));
            startHls();
            return;
        }
        if (nextLine("ошибка " + code)) return;
        TVXVideoPlugin.stopLoading();
        TVXVideoPlugin.error(code === 3 || code === 4
            ? "Телевизор не может воспроизвести формат этого канала (код " + code + ")"
            : "Ошибка видео (код " + code + ")");
    }
    function onEnded() { if (!ended) { ended = true; TVXVideoPlugin.stopPlayback(); } }

    /** Радио: в плейлисте варианта явно указан только аудиокодек. */
    function audioOnly() {
        var l = hls && hls.levels, i;
        if (hasVideo || !l || !l.length) return false;
        for (i = 0; i < l.length; i++) if (l[i].videoCodec || !l[i].audioCodec) return false;
        return true;
    }
    function destroyHls() {
        if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    }
    function clearLineTimer() { if (lineTimer) { clearTimeout(lineTimer); lineTimer = null; } }
    /** Запуск текущей линии; не пошло видео за 25 с — следующая линия. */
    function startLine() {
        url = lines[lineIdx];
        hasVideo = false; mediaRecovered = false; netRetries = 0; nativeTried = false;
        audioDropped = false; retriedHls = false; codecInfo = "";
        clearLineTimer();
        if (lines.length > 1 || TVXServices.urlParams.get("nat")) lineTimer = setTimeout(function () {
            lineTimer = null;
            if (player && !(player.currentTime > 0)) nextLine("нет ответа 25 с");
        }, 25000);
        TVXVideoPlugin.startLoading();
        if (!forceNative && window.Hls && Hls.isSupported()) startHls();
        else startNative();
    }
    /** Следующая запасная линия. false — линий больше нет. */
    function nextLine(reason) {
        var nat = TVXServices.urlParams.get("nat");
        if (lineIdx + 1 >= lines.length) {
            clearLineTimer();
            if (!nat) return false;
            log("линии кончились (" + reason + ") -> встроенный плеер MSX");
            destroyHls();
            try { player.removeAttribute("src"); player.load(); } catch (e) {}
            TVXVideoPlugin.executeAction("video:" + nat);
            return true;
        }
        log("линия " + (lineIdx + 1) + " не работает (" + reason + ")");
        clearPic();
        destroyHls();
        try { player.removeAttribute("src"); player.load(); } catch (e) {}
        lineIdx++;
        status("Резервная линия " + (lineIdx + 1) + " из " + lines.length);
        startLine();
        return true;
    }
    function startNative() {
        engine = "native";
        nativeTried = true;
        log("native " + (player.canPlayType ? player.canPlayType("application/vnd.apple.mpegurl") : "?"));
        player.src = url;
        player.load();
    }
    var pending = false;
    /** Переход откладываем: его вызывают изнутри обработчиков событий hls.js. */
    function fallback(reason) {
        if (pending) return;
        pending = true;
        setTimeout(function () { pending = false; if (player) doFallback(reason); }, 0);
    }
    function doFallback(reason) {
        clearPic();
        if (nativeTried) {
            if (nextLine(reason)) return;
            TVXVideoPlugin.stopLoading();
            status("Не воспроизводится: " + reason + ". " + codecInfo + " " + mseInfo());
            TVXVideoPlugin.error("Канал не воспроизводится: " + reason);
            return;
        }
        status("HLS.js: " + reason + " -> встроенный плеер. " + codecInfo + " " + mseInfo());
        note("Встроенный плеер телевизора: " + reason);
        destroyHls();
        try { player.removeAttribute("src"); player.load(); } catch (e) {}
        TVXVideoPlugin.startLoading();
        startNative();
    }
    function startHls() {
        engine = "hls";
        // Архив с перемоткой: поток провайдера «живой», но начинается ровно с utc — играем с начала, а не с «края».
        hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30, startPosition: TL && !TL.live ? 0 : -1 });
        hls.subtitleDisplay = false;
        hls.on(Hls.Events.FRAG_PARSING_INIT_SEGMENT, function (ev, data) {
            var t = data && data.tracks;
            if (!t) return;
            if (t.video || t.audiovideo) hasVideo = true;
            codecInfo = "Поток: " + (t.video ? t.video.codec : t.audiovideo ? t.audiovideo.codec : "без видео") +
                " / " + (t.audio ? t.audio.codec : "-") + ".";
            log(codecInfo);
            // Видео без звука: hls.js отбросил дорожку, которую не принимает браузер (обычно AC-3).
            // Отдельные аудиодорожки (EXT-X-MEDIA) приходят своим потоком — их не трогаем.
            if (!retriedHls && t.video && !t.audio && !t.audiovideo && !(hls.audioTracks && hls.audioTracks.length)) {
                audioDropped = true;
                fallback("звук не поддерживается браузером (AC3?)");
            }
        });
        hls.on(Hls.Events.BUFFER_CODECS, function (ev, data) {
            if (data && (data.video || data.audiovideo)) hasVideo = true;
        });
        hls.on(Hls.Events.ERROR, function (ev, data) {
            if (!hls || !data) return;
            var d = data.details, E = Hls.ErrorDetails;
            if (d === E.BUFFER_ADD_CODEC_ERROR || d === E.BUFFER_INCOMPATIBLE_CODECS_ERROR || d === E.MANIFEST_INCOMPATIBLE_CODECS_ERROR) {
                fallback("кодек не поддерживается браузером");
                return;
            }
            if (!data.fatal) return;
            // Плейлист потока не загрузился (404, нет CORS, таймаут) — startLoad() его не перезапрашивает:
            // сразу дальше (встроенный плеер → запасная линия), а не ждём впустую.
            if (d === E.MANIFEST_LOAD_ERROR || d === E.MANIFEST_LOAD_TIMEOUT || d === E.MANIFEST_PARSING_ERROR) {
                fallback(d);
                return;
            }
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRetries < 3) {
                netRetries++;
                log("network error, retry " + netRetries);
                hls.startLoad();
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
                mediaRecovered = true;
                hls.recoverMediaError();
            } else {
                fallback(data.details || "ошибка");
            }
        });
        hls.loadSource(url);
        hls.attachMedia(player);
    }

    this.init = function () {
        player = document.getElementById("player");
        player.addEventListener("canplay", onReady);
        player.addEventListener("error", onError);
        player.addEventListener("ended", onEnded);
        player.addEventListener("waiting", onWaiting);
        player.addEventListener("play", onContinue);
        player.addEventListener("playing", onPlaying);
        player.addEventListener("pause", onPaused);
        player.addEventListener("seeked", onContinue);
        player.addEventListener("abort", onContinue);
    };
    this.ready = function () {
        if (!player) { TVXVideoPlugin.error("Плеер не инициализирован"); return; }
        url = TVXServices.urlParams.get("url") || "";
        setupTimeline();
        if (!url) { TVXVideoPlugin.warn("Нет адреса потока"); return; }
        lines = [url].concat((TVXServices.urlParams.get("alt") || "").split(" ")).filter(function (u) { return !!u; });
        lineIdx = 0;
        forceNative = TVXServices.urlParams.get("e") === "native";
        RemoteKeys.start();
        startLine();
    };
    this.dispose = function () {
        clearPic();
        clearLineTimer();
        destroyHls();
        if (player) {
            player.removeEventListener("canplay", onReady);
            player.removeEventListener("error", onError);
            player.removeEventListener("ended", onEnded);
            player.removeEventListener("waiting", onWaiting);
            player.removeEventListener("play", onContinue);
            player.removeEventListener("playing", onPlaying);
            player.removeEventListener("pause", onPaused);
            player.removeEventListener("seeked", onContinue);
            player.removeEventListener("abort", onContinue);
            try { player.pause(); player.removeAttribute("src"); player.load(); } catch (e) {}
            player = null;
        }
    };
    this.play = function () { if (player) player.play(); };
    this.pause = function () { if (player) player.pause(); };
    this.stop = function () { if (player) player.pause(); };
    this.getDuration = function () { return TL ? tlDur() : player ? player.duration : 0; };
    this.getPosition = function () { return TL ? tlPos() : player ? player.currentTime : 0; };
    this.setPosition = function (p) { if (TL) tlSeek(p); else if (player) player.currentTime = p; };
    this.setVolume = function (v) { if (player) player.volume = v / 100; };
    this.getVolume = function () { return player ? player.volume * 100 : 100; };
    this.setMuted = function (m) { if (player) player.muted = m; };
    this.isMuted = function () { return player ? player.muted : false; };
    this.getSpeed = function () { return player ? player.playbackRate : 1; };
    this.setSpeed = function (s) { if (player) player.playbackRate = s; };
    /** Сообщения от MSX (свойства trigger:* канала): fg — на экране только видео, pl — панель плеера. */
    this.handleData = function (data) { RemoteKeys.scene(data && data.message); };
    this.getUpdateData = function () {
        return { position: this.getPosition(), duration: this.getDuration(), speed: this.getSpeed() };
    };
}

/**
 * Кнопки пульта. MSX сам не даёт переназначить стрелки в плеере (любая открывает панель), поэтому
 * фокус забирает наш плагин: нажатия приходят сюда, а всё, что мы не обрабатываем, отдаём MSX
 * действием «key:code:N». Пока открыто окно MSX (панель, список, программа), все кнопки передаём
 * MSX. «Назад» на Android до страницы не доходит, поэтому о возврате к видео узнаём от MSX:
 * свойство канала trigger:foreground → сообщение «fg» (handleData). Новый канал — плагин запускается заново.
 */
/**
 * Программа передач поверх видео (▼): guide.html?over=1 во фрейме, а само видео уменьшается в окошко
 * справа вверху. Плеер не перезапускается — ни при открытии, ни по «Назад» нет буферизации.
 * Фокус остаётся у этой страницы: нажатия передаёт фрейму RemoteKeys (Guide.key).
 */
var Guide = (function () {
    var frame = null, keys = null;
    function app() { return TVXServices.urlParams.get("app") || ""; }
    function act(a) { TVXVideoPlugin.executeAction(a); }
    function close() {
        if (!frame) return;
        document.documentElement.className = "";
        frame.parentNode.removeChild(frame);
        frame = null; keys = null;
    }
    // Мост для guide.js.
    window.GuideHost = {
        act: act,
        load: function (cb) { TVXVideoPlugin.requestInteractionResponse("guide@" + app(), function (d) { if (frame) cb(d); }); },
        ready: function (onKey) { keys = onKey; },
        close: function () { close(); act("interaction:commit:message:overoff"); }
    };
    return {
        can: function () { return !!app(); },
        isOpen: function () { return !!frame; },
        open: function () {
            if (frame) return;
            act("interaction:commit:message:over");
            frame = document.createElement("iframe");
            frame.id = "guide";
            frame.src = "guide.html?over=1";
            document.body.appendChild(frame);
            document.documentElement.className = "guide";
        },
        /** Нажатие пульта. Пока фрейм грузится, работает только «Назад». */
        key: function (e, isBack) {
            if (keys) keys(e); else if (isBack) window.GuideHost.close();
        },
        close: close
    };
})();

var RemoteKeys = (function () {
    var touch = false; // телефон: панель плеера MSX — это и есть управление, сами её не прячем
    var on = false, arc = false, forward = false, num = "", numTimer = null;
    var wantPanel = false; // панель плеера MSX просили (OK или перемотка записи); иначе — сразу убираем
    // ▼ открыла панель MSX (программа канала). О её закрытии MSX не сообщает, поэтому фокус не отдаём, кнопки
    // пересылаем и помним последнюю: если на неё отозвался плеер — панели уже нет, выполняем кнопку сами.
    var panel = false, passed = 0, again = 0;
    var BACK = { 8: 1, 27: 1, 461: 1, 10009: 1, 4: 1, 166: 1 };
    function act(a) { TVXVideoPlugin.executeAction(a); }
    function grab() {
        try { window.focus(); } catch (e) { }
        try { document.body.setAttribute("tabindex", "-1"); document.body.focus(); } catch (e) { }
    }
    function pass(e) { act("key:code:" + e.keyCode); }
    /** Окно MSX открыто — отдаём фокус MSX: его кнопки (пауза, перемотка) работают только от «живых» нажатий. */
    function release() {
        forward = true;
        try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) { }
        try { window.parent.focus(); } catch (e) { }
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
        num = ""; showNum();
        if (n > 0) act("player:goto:number:" + n);
    }
    /** Выполнить кнопку, как будто её нажали сейчас. */
    function press(c) { onKey({ keyCode: c, preventDefault: function () { }, stopPropagation: function () { } }); }
    function onKey(e) {
        var c = e.keyCode, d;
        if (!on) return;
        e.preventDefault(); e.stopPropagation();
        if (Guide.isOpen()) { Guide.key(e, !!BACK[c]); return; }
        if (forward) {
            if (panel) passed = BACK[c] ? 0 : c;
            pass(e);
            if (BACK[c] && !panel) forward = false;
            return;
        }
        d = digit(e);
        if (d >= 0) {
            if (num.length >= 4) num = "";
            num += String(d); showNum();
            if (numTimer) clearTimeout(numTimer);
            numTimer = setTimeout(gotoNum, num.length >= 4 ? 300 : 2000);
            return;
        }
        if (num) { // набор номера: OK — перейти сразу, «Назад» — отменить
            if (c === 13) { gotoNum(); return; }
            if (BACK[c]) { if (numTimer) clearTimeout(numTimer); numTimer = null; num = ""; showNum(); return; }
        }
        switch (c) {
            case 37: if (arc) wantPanel = true; act(arc ? "player:seek:-60" : "player:prev"); return;
            case 39: if (arc) wantPanel = true; act(arc ? "player:seek:+60" : "player:next"); return;
            // Одинаково для эфира и записи: ▲ — список каналов, ▼ — программа передач; видео идёт в них окошком.
            case 38: release(); act("interaction:commit:message:keep"); return;
            case 40:
                if (Guide.can()) { Guide.open(); return; }
                forward = true; panel = true; passed = 0;
                var pos = arc && window.arcPos ? window.arcPos() : 0;
                act("interaction:commit:message:down" + (pos > 0 ? "." + pos : ""));
                return;
            case 13: wantPanel = true; pass(e); release(); return;               // панель плеера MSX — только по OK
        }
        pass(e);
    }
    return {
        /** На экране только видео (fg) — кнопки снова наши; панель или окно MSX — отдаём кнопки MSX. */
        scene: function (m) {
            // Снова только видео — сказать интерактивному плагину, что меню поверх плеера (▲) закрыто.
            if (m === "fg") act("interaction:commit:message:fg");
            // Меню поверх канала — видео маленьким окном; снова плеер — на весь экран.
            if (m === "bg") document.body.className = "mini";
            else if (m === "fg" || m === "pl") document.body.className = "";
            if (m === "gclose") { Guide.close(); if (on) { forward = false; grab(); } return; }
            if (!on) return;
            // MSX сам показывает панель при запуске, переключении и возврате из меню ▲ — она мешает ▲ ▼.
            // Убираем её сразу; открывается она только по OK.
            if (m === "pl" && panel && passed === 13) { wantPanel = true; panel = false; } // OK — панель плеера и нужна
            if (m === "pl" && !wantPanel && !touch) {
                if (panel) again = passed;
                panel = false; passed = 0;
                act("player:hide"); return;
            }
            if (m === "fg") {
                forward = false; wantPanel = false; panel = false; grab();
                if (again) { var c = again; again = 0; press(c); }
            }
            else if (m === "pl") release();
        },
        start: function () {
            var P = TVXServices.urlParams;
            on = P.get("keys") === "1";
            arc = P.get("arc") === "1";
            touch = P.get("touch") === "1";
            forward = false; num = ""; showNum(); wantPanel = false; panel = false; passed = again = 0;
            Guide.close();
            if (!on) return;
            act("player:hide"); // панель, открытая MSX при запуске канала
            if (!this.bound) {
                this.bound = true;
                document.addEventListener("keydown", onKey, true);
                // Фокус ушёл к MSX, а окна MSX нет (мы не в режиме передачи) — забираем обратно.
                window.addEventListener("blur", function () { if (on && (!forward || panel)) setTimeout(grab, 200); });
            }
            grab();
        }
    };
})();

/** Системное время поверх видео: ?clk=tl|tr|bl|br (нет параметра — часы выключены). */
function startClock() {
    var m = /[?&]clk=(tl|tr|bl|br)(&|$)/.exec(window.location.search), el = document.getElementById("clock");
    if (!m || !el) return;
    el.className = m[1];
    el.style.display = "block";
    function two(n) { return (n < 10 ? "0" : "") + n; }
    function tick() {
        var d = new Date();
        el.innerHTML = two(d.getHours()) + ":" + two(d.getMinutes());
        setTimeout(tick, 1000 * (60 - d.getSeconds()) + 50);
    }
    tick();
}

TVXPluginTools.onReady(function () {
    startClock();
    TVXVideoPlugin.setupPlayer(new IptvVideo());
    TVXVideoPlugin.init();
});
