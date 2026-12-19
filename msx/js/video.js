/******************************************************************************
 * Muse TV — видеоплагин. URL потока приходит параметром ?url=,
 * необязательные ?ua= и ?ref= — User-Agent/Referer для hls.js (см. ниже).
 *
 * Порядок попыток для .m3u8:
 *   1) нативный HLS, если браузер заявляет canPlayType(mpegurl);
 *      при ошибке или тайм-ауте старта — откат на hls.js;
 *   2) иначе сразу hls.js (грузится лениво, только когда реально нужен).
 * Не-HLS (mp4 и т.п.) играет нативно, без hls.js.
 * Ошибки сети/медиа в hls.js — до 3 повторов подряд, счётчик сбрасывается
 * после MANIFEST_PARSED и после события playing.
 ******************************************************************************/
(function () {
    "use strict";

    var HLS_SRC = "js/lib/hls-1.7.4.min.js";
    var NATIVE_START_TIMEOUT = 10000; // мс на старт нативного HLS до отката на hls.js
    var MAX_RETRIES = 3;

    var video = null, hls = null;
    var url = "", ua = "", ref = "";
    var state = 1; // TVXVideoState.STOPPED
    var retries = 0;
    var generation = 0;    // растёт при каждом start()/stop(): старые колбэки игнорируются
    var stopping = true;   // до первого start() и после stop() предупреждения не показываем
    var active = false;    // есть живая сессия воспроизведения
    var mode = "";         // "native" | "hls" | "direct"
    var nativeFailed = false;
    var userPaused = false;
    var buffering = false;
    var warned = false;
    var nativeTimer = null;
    var suppressErrorsUntil = 0; // окно после переключения/остановки: чужие error не пугают
    var suppressPauseUntil = 0;  // то же для pause от сброса элемента при переключении
    var hlsLoading = false;
    var hlsWaiters = [];

    // TVXVideoState в tvx-plugin: STOPPED=1, PLAYING=2, PAUSED=3.
    // Состояния "буферизация" там нет — её показываем через startLoading/stopLoading.
    function st(name, fallback) {
        try {
            if (typeof TVXVideoState !== "undefined" && TVXVideoState[name] != null) {
                return TVXVideoState[name];
            }
        } catch (e) {}
        return fallback;
    }
    function param(name) {
        var m = new RegExp("[?&]" + name + "=([^&]*)").exec(window.location.search);
        if (!m) return "";
        try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
    }
    function isHlsUrl() { return /\.m3u8($|\?|#)/i.test(url); }
    function canNativeHls() {
        try {
            return !!(video && video.canPlayType &&
                video.canPlayType("application/vnd.apple.mpegurl"));
        } catch (e) { return false; }
    }
    function tvx(method) {
        try {
            if (typeof TVXVideoPlugin !== "undefined" &&
                    typeof TVXVideoPlugin[method] === "function") {
                TVXVideoPlugin[method].apply(TVXVideoPlugin,
                    Array.prototype.slice.call(arguments, 1));
            }
        } catch (e) {}
    }
    function warnOnce(gen, message) {
        if (warned || stopping || gen !== generation) return;
        warned = true;
        tvx("warn", message);
    }
    function setBuffering(on) {
        if (buffering === on) return;
        buffering = on;
        tvx(on ? "startLoading" : "stopLoading");
    }
    function safePlay(gen) {
        if (!video || stopping || gen !== generation) return;
        var p = null;
        try { p = video.play(); } catch (e) { p = null; }
        // play() в новых браузерах возвращает Promise: отказ (автоплей,
        // прерывание паузой/перезагрузкой) — не ошибка потока, молчим.
        if (p && typeof p.catch === "function") {
            p.catch(function () {});
        }
    }
    function clearNativeTimer() {
        if (nativeTimer !== null) { clearTimeout(nativeTimer); nativeTimer = null; }
    }
    function destroyHls() {
        if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    }
    // Снять текущий источник, не пугая пользователя ошибками от старого потока.
    function resetVideoElement() {
        suppressErrorsUntil = new Date().getTime() + 500;
        suppressPauseUntil = suppressErrorsUntil;
        if (!video) return;
        try { video.pause(); } catch (e) {}
        try { video.removeAttribute("src"); } catch (e) {}
        try { video.load(); } catch (e) {}
    }

    // Ленивая загрузка hls.js: callback(ok) ровно один раз на каждого ждущего.
    function loadHlsLibrary(callback) {
        if (typeof Hls !== "undefined") { callback(true); return; }
        hlsWaiters.push(callback);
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
        // Старые ТВ-браузеры: onload у script может не сработать.
        script.onreadystatechange = function () {
            if (script.readyState === "loaded" || script.readyState === "complete") {
                finish(typeof Hls !== "undefined");
            }
        };
        (document.head || document.documentElement).appendChild(script);
    }

    function startNative(gen, nativeMode) {
        mode = nativeMode;
        // ua/ref нативному плееру задать нельзя: браузер сам ставит свои заголовки.
        video.src = url;
        safePlay(gen);
        if (nativeMode === "native") {
            clearNativeTimer();
            nativeTimer = setTimeout(function () {
                nativeTimer = null;
                if (stopping || gen !== generation || mode !== "native") return;
                if (userPaused) return; // пользователь сам поставил на паузу — не переключаемся
                if (video.readyState >= 3) return; // данные есть, просто ещё не playing
                fallbackToHls(gen);
            }, NATIVE_START_TIMEOUT);
        }
    }

    function fallbackToHls(gen) {
        if (stopping || gen !== generation || nativeFailed) return;
        nativeFailed = true;
        clearNativeTimer();
        resetVideoElement();
        loadHlsLibrary(function (ok) {
            if (stopping || gen !== generation) return;
            if (!ok) {
                warnOnce(gen, "Не удалось загрузить библиотеку плеера (hls.js). " +
                    "Попробуйте встроенный плеер в настройках Muse TV.");
                return;
            }
            startHls(gen);
        });
    }

    function startHls(gen) {
        if (stopping || gen !== generation) return;
        if (typeof Hls === "undefined" || !Hls.isSupported()) {
            // hls.js не умеет (старый браузер без MSE), а нативный ещё не пробовали.
            if (!nativeFailed && canNativeHls()) { startNative(gen, "native"); return; }
            warnOnce(gen, "Этот браузер не поддерживает воспроизведение HLS. " +
                "Попробуйте встроенный плеер в настройках Muse TV.");
            return;
        }
        destroyHls(); // повторный старт не оставляет второй экземпляр
        mode = "hls";
        retries = 0;
        var config = { enableWorker: false, maxBufferLength: 30 };
        if (ua || ref) {
            // User-Agent и Referer — запрещённые заголовки: большинство браузеров
            // молча их игнорирует, некоторые старые могут бросить исключение.
            // Ставим каждый в своём try/catch и никогда не падаем из-за них.
            config.xhrSetup = function (xhr) {
                if (ua) { try { xhr.setRequestHeader("User-Agent", ua); } catch (e) {} }
                if (ref) { try { xhr.setRequestHeader("Referer", ref); } catch (e) {} }
            };
        }
        var instance = new Hls(config);
        hls = instance;
        instance.on(Hls.Events.MANIFEST_PARSED, function () {
            if (stopping || gen !== generation || hls !== instance) return;
            retries = 0;
            safePlay(gen);
        });
        instance.on(Hls.Events.ERROR, function (ev, data) {
            if (stopping || gen !== generation || hls !== instance) return;
            if (!data || !data.fatal) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retries < MAX_RETRIES) {
                retries++;
                var delay = 1000 * retries;
                setTimeout(function () {
                    if (!stopping && gen === generation && hls === instance) {
                        try { instance.startLoad(); } catch (e) {}
                    }
                }, delay);
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && retries < MAX_RETRIES) {
                retries++;
                try { instance.recoverMediaError(); } catch (e) {}
            } else {
                setBuffering(false);
                warnOnce(gen, "Не удалось открыть поток. " +
                    "Попробуйте встроенный плеер в настройках Muse TV.");
            }
        });
        instance.loadSource(url);
        instance.attachMedia(video);
    }

    function start() {
        if (!video) return;
        if (!url) {
            stopping = false;
            warnOnce(generation, "Не указан адрес потока.");
            return;
        }
        generation++;
        var gen = generation;
        stopping = false;
        active = true;
        warned = false;
        retries = 0;
        nativeFailed = false;
        userPaused = false;
        clearNativeTimer();
        destroyHls();
        resetVideoElement();
        setBuffering(true);
        if (isHlsUrl()) {
            if (canNativeHls()) {
                startNative(gen, "native");
            } else {
                loadHlsLibrary(function (ok) {
                    if (stopping || gen !== generation) return;
                    if (!ok) {
                        setBuffering(false);
                        warnOnce(gen, "Не удалось загрузить библиотеку плеера (hls.js). " +
                            "Попробуйте встроенный плеер в настройках Muse TV.");
                        return;
                    }
                    startHls(gen);
                });
            }
        } else {
            startNative(gen, "direct");
        }
    }

    function onVideoError() {
        if (stopping || !active) return;
        var gen = generation;
        if (new Date().getTime() < suppressErrorsUntil) {
            // Возможно, это эхо предыдущего потока после переключения.
            // Перепроверим чуть позже: если ошибка настоящая, она никуда не денется.
            setTimeout(function () {
                if (stopping || !active || gen !== generation) return;
                if (video && video.error && video.readyState === 0) onVideoError();
            }, 600);
            return;
        }
        if (mode === "hls") return; // ошибками hls.js управляет сам hls.js
        if (mode === "native" && isHlsUrl() && !nativeFailed) {
            fallbackToHls(gen);
            return;
        }
        setBuffering(false);
        warnOnce(gen, "Ошибка воспроизведения. " +
            "Попробуйте встроенный плеер в настройках Muse TV.");
    }

    function Player() {
        this.init = function () {
            video = document.getElementById("v");
            url = param("url");
            ua = param("ua");
            ref = param("ref");
            if (!video) return;
            video.addEventListener("playing", function () {
                if (stopping || !active) return;
                state = st("PLAYING", 2);
                retries = 0; // поток пошёл — прошлые повторы не в счёт
                clearNativeTimer();
                setBuffering(false);
            });
            video.addEventListener("pause", function () {
                if (stopping || !active) return;
                if (!userPaused && new Date().getTime() < suppressPauseUntil) return;
                state = st("PAUSED", 3);
                setBuffering(false);
            });
            video.addEventListener("waiting", function () {
                if (!stopping && active && !userPaused) setBuffering(true);
            });
            video.addEventListener("stalled", function () {
                if (!stopping && active && !userPaused) setBuffering(true);
            });
            video.addEventListener("canplay", function () {
                if (!stopping && active) setBuffering(false);
            });
            video.addEventListener("ended", function () {
                if (stopping || !active) return;
                active = false;
                state = st("STOPPED", 1);
                setBuffering(false);
                tvx("stopPlayback");
            });
            video.addEventListener("error", onVideoError, true);
        };
        this.ready = function () { tvx("startPlayback"); };
        this.dispose = function () { this.stop(); };
        this.getState = function () { return state; };
        this.play = function () {
            if (!stopping && video && (video.currentSrc || video.src || hls)) {
                userPaused = false;
                if (video.ended) { try { video.currentTime = 0; } catch (e) {} }
                safePlay(generation);
            } else {
                start();
            }
        };
        this.pause = function () {
            userPaused = true;
            if (video) { try { video.pause(); } catch (e) {} }
        };
        this.stop = function () {
            generation++; // все отложенные колбэки прошлой сессии мертвы
            stopping = true;
            active = false;
            userPaused = false;
            retries = 0;
            mode = "";
            nativeFailed = false;
            warned = false;
            clearNativeTimer();
            destroyHls();
            resetVideoElement(); // pause + removeAttribute("src") + load()
            setBuffering(false);
            state = st("STOPPED", 1);
        };
        this.getDuration = function () {
            return video && isFinite(video.duration) ? video.duration : 0;
        };
        this.getPosition = function () { return video ? video.currentTime : 0; };
        this.setPosition = function (pos) {
            if (video && isFinite(pos)) {
                try { video.currentTime = pos; } catch (e) {}
            }
        };
        this.setVolume = function (v) {
            if (video) video.volume = Math.max(0, Math.min(1, v / 100));
        };
        this.getVolume = function () { return video ? Math.round(video.volume * 100) : 100; };
        this.setMuted = function (m) { if (video) video.muted = !!m; };
        this.isMuted = function () { return video ? video.muted : false; };
        this.getSpeed = function () { return video ? video.playbackRate : 1; };
        this.setSpeed = function (s) { if (video && s > 0) video.playbackRate = s; };
        this.setSize = function () {};
        this.getUpdateData = function () {
            // tvx-plugin принимает state/position/duration/speed/ended/volume/muted;
            // отдельного состояния буферизации в нём нет (см. startLoading выше).
            return {
                state: state,
                position: this.getPosition(),
                duration: this.getDuration(),
                speed: this.getSpeed(),
                ended: !!(video && video.ended),
                volume: this.getVolume(),
                muted: this.isMuted()
            };
        };
        this.handleEvent = function () {};
        this.handleData = function () {};
        this.handleRequest = function (dataId, data, callback) { callback(null); };
        this.onError = function () {};
    }

    if (typeof TVXPluginTools !== "undefined" &&
            typeof TVXPluginTools.onReady === "function") {
        TVXPluginTools.onReady(function () {
            TVXVideoPlugin.setupPlayer(new Player());
            TVXVideoPlugin.init();
        });
    } else {
        // tvx-plugin не загрузился ни локально, ни с CDN: хотя бы играем поток,
        // чтобы страница не была мёртвым чёрным экраном.
        var standalone = new Player();
        standalone.init();
        start();
    }
})();
