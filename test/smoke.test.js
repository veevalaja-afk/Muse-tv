// Дымовой тест копии IPTV Player: app.js грузится на стабах MSX и отдаёт меню.
"use strict";
var fs = require("fs"), assert = require("assert");
var handler = null, actions = [];
global.window = { location: { href: "http://veemuse.duckdns.org/msx/plugin.html" } };
Object.defineProperty(global, "navigator", { value: { userAgent: "Mozilla/5.0 (Linux; Android TV)" }, configurable: true });
var store = {};
global.localStorage = {
  getItem: function (k) { return k in store ? store[k] : null; },
  setItem: function (k, v) { store[k] = String(v); },
  removeItem: function (k) { delete store[k]; }
};
global.TVXInteractionPlugin = {
  setupHandler: function (h) { handler = h; },
  init: function () {},
  executeAction: function (a, d) { actions.push(a); },
  info: function () {}, warn: function () {}, success: function () {}
};
global.TVXPluginTools = { onReady: function (cb) { cb(); } };
global.TVXPropertyTools = { getNum: function (o, k, d) { return d; } };
eval(fs.readFileSync("msx/js/app.js", "utf8"));
assert(handler, "handler registered");
handler.handleRequest("start", null, function (menu) {
  assert(menu && menu.menu && menu.menu.length >= 2, "empty-state menu");
  assert.strictEqual(menu.headline, "Muse TV");
  console.log("smoke ok: меню без плейлиста:", menu.menu.map(function (m) { return m.label; }).join(", "));
});
