/******************************************************************************
 * Muse TV — видеоплагин на hls.js. URL потока приходит параметром ?url=.
 * Если браузер умеет HLS сам (Safari/WebView) — играем напрямую,
 * иначе через hls.js. Ошибки сети — до 3 повторов, потом сообщение.
 ******************************************************************************/
(function () {
    "use strict";
    var video = null, hls = null, url = "", state = 0, retries = 0;
    // TVXVideoState: STOPPED=0? Значения берём из библиотеки, если доступны.
    function st(name, fallback) {
        try { return TVXVideoState[name]; } catch (e) { return fallback; }
    }
    function param(name) {
        var m = new RegExp("[?&]" + name + "=([^&]*)").exec(window.location.search);
        return m ? decodeURIComponent(m[1]) : "";
    }
    function start() {
        if (!video || !url) return;
        retries = 0;
        if (/\.m3u8($|\?)/i.test(url) && typeof Hls !== "undefined" && Hls.isSupported()) {
            hls = new Hls({ enableWorker: false, maxBufferLength: 30 });
            hls.loadSource(url);
            hls.attachMedia(video);
            hls.on(Hls.Events.MANIFEST_PARSED, function () { video.play(); });
            hls.on(Hls.Events.ERROR, function (ev, data) {
                if (!data || !data.fatal) return;
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retries < 3) {
                    retries++;
                    setTimeout(function () { if (hls) hls.startLoad(); }, 1000 * retries);
                } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && retries < 3) {
                    retries++;
                    hls.recoverMediaError();
                } else {
                    TVXVideoPlugin.warn("Не удалось открыть поток. Попробуйте встроенный плеер в настройках Muse TV.");
                }
            });
        } else {
            video.src = url;
            video.play();
        }
    }
    function Player() {
        this.init = function () {
            video = document.getElementById("v");
            url = param("url");
            video.addEventListener("playing", function () { state = st("PLAYING", 2); });
            video.addEventListener("pause", function () { state = st("PAUSED", 3); });
            video.addEventListener("ended", function () { TVXVideoPlugin.stopPlayback(); });
            video.addEventListener("error", function () {
                TVXVideoPlugin.warn("Ошибка воспроизведения. Попробуйте встроенный плеер в настройках Muse TV.");
            }, true);
        };
        this.ready = function () { TVXVideoPlugin.startPlayback(); };
        this.dispose = function () { this.stop(); };
        this.getState = function () { return state; };
        this.play = function () { if (video && video.src || hls) video.play(); else start(); };
        this.pause = function () { if (video) video.pause(); };
        this.stop = function () {
            if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
            if (video) { video.pause(); video.removeAttribute("src"); }
            state = st("STOPPED", 0);
        };
        this.getDuration = function () { return video && isFinite(video.duration) ? video.duration : 0; };
        this.getPosition = function () { return video ? video.currentTime : 0; };
        this.setPosition = function (pos) { if (video) video.currentTime = pos; };
        this.setVolume = function (v) { if (video) video.volume = Math.max(0, Math.min(1, v / 100)); };
        this.getVolume = function () { return video ? Math.round(video.volume * 100) : 100; };
        this.setMuted = function (m) { if (video) video.muted = !!m; };
        this.isMuted = function () { return video ? video.muted : false; };
        this.getSpeed = function () { return video ? video.playbackRate : 1; };
        this.setSpeed = function (s) { if (video) video.playbackRate = s; };
        this.setSize = function () {};
        this.getUpdateData = function () {
            return { position: this.getPosition(), duration: this.getDuration(), speed: this.getSpeed() };
        };
        this.handleEvent = function () {};
        this.handleData = function () {};
        this.handleRequest = function (dataId, data, callback) { callback(null); };
        this.onError = function () {};
    }
    TVXPluginTools.onReady(function () {
        TVXVideoPlugin.setupPlayer(new Player());
        TVXVideoPlugin.init();
    });
})();
