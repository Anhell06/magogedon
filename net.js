/*
 * Magogedon network backend, window.MagoNet: create() / join(code) / quick() / send(line) / leave().
 * Answers go to Unity: SendMessage("MagoNet", "OnNet", "created:123456" | "created_quick:..." | "joined:..." |
 * "joined_quick:..." | "peer" | "msg:<line>" | "left" | "error:not_found|full|unavailable|network").
 *
 * This file is the LOCAL STUB: two tabs of the same browser talk over BroadcastChannel. No server, no internet.
 * The Firebase backend will provide the same window.MagoNet (net-firebase.js) and replace this one.
 * Only short strings of digits, letters ':' and '-' are ever passed on; nothing received is executed.
 */
(function () {
  if (window.MagoNet) return;
  var HB_MS = 2000, LOST_MS = 9000, JOIN_WAIT_MS = 2500, QUICK_KEY = "mago-quick";
  var me = Math.random().toString(36).slice(2, 10);
  var ch = null, code = null, role = null, peer = null, quick = false;
  var lastSeen = 0, hbTimer = null, joinTimer = null, quickTimer = null;

  function emit(s) { setTimeout(function () { if (window.unityInstance) window.unityInstance.SendMessage("MagoNet", "OnNet", s); }, 0); }
  function validCode(c) { return typeof c === "string" && /^\d{6}$/.test(c); }
  function validLine(s) { return typeof s === "string" && s.length > 0 && s.length <= 64 && /^[A-Z]:[-0-9:]*$/.test(s); }
  function newCode() { var s = ""; for (var i = 0; i < 6; i++) s += Math.floor(Math.random() * 10); return s; }
  function post(k, d, to) { if (ch) ch.postMessage({ from: me, to: to || peer || "", k: k, d: d || "" }); }

  function close() {
    clearInterval(hbTimer); clearTimeout(joinTimer); clearInterval(quickTimer);
    hbTimer = joinTimer = quickTimer = null;
    if (quick && role === "host") { try { var q = JSON.parse(localStorage.getItem(QUICK_KEY) || "null"); if (q && q.id === me) localStorage.removeItem(QUICK_KEY); } catch (e) {} }
    if (ch) ch.close();
    ch = null; code = null; role = null; peer = null; quick = false;
  }

  function startHeartbeat() {
    lastSeen = Date.now();
    clearInterval(hbTimer);
    hbTimer = setInterval(function () {
      post("ping");
      if (Date.now() - lastSeen > LOST_MS) { close(); emit("left"); }
    }, HB_MS);
  }

  function onMessage(ev) {
    var m = ev.data;
    if (!m || typeof m !== "object" || m.from === me || typeof m.k !== "string") return;
    if (m.to && m.to !== me) return;
    if (role === "host") {
      if (m.k === "knock") {
        if (peer && peer !== m.from) { post("busy", "", m.from); return; }
        peer = m.from; post("welcome");
        if (quick) { clearInterval(quickTimer); quickTimer = null; try { localStorage.removeItem(QUICK_KEY); } catch (e) {} }
        startHeartbeat(); emit("peer"); return;
      }
    } else if (role === "guest" && !peer) {
      if (m.k === "welcome") { peer = m.from; clearTimeout(joinTimer); startHeartbeat(); emit((quick ? "joined_quick:" : "joined:") + code); }
      else if (m.k === "busy") { var q = quick; close(); if (q) startQuickHost(); else emit("error:full"); }
      return;
    }
    if (m.from !== peer) return;
    lastSeen = Date.now();
    if (m.k === "m" && validLine(m.d)) emit("msg:" + m.d);
    else if (m.k === "bye") { close(); emit("left"); }
  }

  function open(c) {
    if (typeof BroadcastChannel === "undefined") { emit("error:unavailable"); return false; }
    ch = new BroadcastChannel("mago-room-" + c); ch.onmessage = onMessage; code = c; return true;
  }

  function host(isQuick) {
    close();
    if (!open(newCode())) return;
    role = "host"; quick = isQuick;
    emit((isQuick ? "created_quick:" : "created:") + code);
  }

  function guest(c, isQuick) {
    close();
    if (!open(c)) return;
    role = "guest"; quick = isQuick;
    post("knock", "", "");
    joinTimer = setTimeout(function () { var q = quick; close(); if (q) startQuickHost(); else emit("error:not_found"); }, JOIN_WAIT_MS);
  }

  function readQuick() {
    try { var q = JSON.parse(localStorage.getItem(QUICK_KEY) || "null"); if (q && validCode(q.code) && Date.now() - q.t < 5000) return q; } catch (e) {}
    return null;
  }

  // waiting room for quick match: advertise our code; if another waiting room shows up, the later one joins it
  function startQuickHost() {
    host(true);
    var adv = function () {
      if (role !== "host" || peer) return;
      var q = readQuick();
      if (q && q.id !== me) { guest(q.code, true); return; }
      try { localStorage.setItem(QUICK_KEY, JSON.stringify({ id: me, code: code, t: Date.now() })); } catch (e) {}
    };
    adv(); quickTimer = setInterval(adv, 1000);
  }

  window.MagoNet = {
    create: function () { host(false); },
    join: function (c) { if (!validCode(c)) { emit("error:not_found"); return; } guest(c, false); },
    quick: function () { var q = readQuick(); if (q && q.id !== me) guest(q.code, true); else startQuickHost(); },
    send: function (line) { if (peer && validLine(line)) post("m", line); },
    leave: function () { if (peer) post("bye"); close(); }
  };
  window.addEventListener("pagehide", function () { if (window.MagoNet) window.MagoNet.leave(); });
})();
