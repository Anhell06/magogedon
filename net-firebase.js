/*
 * Magogedon network backend on Firebase Realtime Database. Same window.MagoNet API as net.js (the two-tab stub):
 * create() / join(code) / quick() / send(line) / leave(), answers go to Unity via SendMessage("MagoNet", "OnNet", ...).
 * Add ?net=local to the page address to use the offline stub instead.
 *
 * Data (access rules: Assets/../firebase-rules.json):
 *   rooms/<6 digits>: host uid, guest uid, t, m_h/* and m_g/* (move lines host->guest and guest->host),
 *                     p_h / p_g (heartbeats), gl (guest left). The host's disconnect removes the room.
 *   quick/<6 digits>: host uid, t: rooms waiting for a quick match.
 * Only short strings of digits, capital letter, ':' and '-' pass (checked here, in the rules and in C#);
 * nothing received is ever executed.
 */
(function () {
  if (window.MagoNet) return;
  if (/[?&]net=local\b/.test(location.search)) return;   // let net.js (two tabs, no internet) take over

  var CONFIG = {
    apiKey: "AIzaSyAvK2FfTFUYXL2N7QDFrXN6mSIsXT83s2o",
    authDomain: "magogedon.firebaseapp.com",
    databaseURL: "https://magogedon-default-rtdb.europe-west1.firebasedatabase.app",
    projectId: "magogedon",
    appId: "1:890724489826:web:796ece444523f6709f0f3b"
  };
  var HB_MS = 3000, LOST_MS = 15000, QUICK_FRESH_MS = 45000, CREATE_TRIES = 6;

  function noop() {}
  function emit(s) { setTimeout(function () { if (window.unityInstance) window.unityInstance.SendMessage("MagoNet", "OnNet", s); }, 0); }
  function validCode(c) { return typeof c === "string" && /^\d{6}$/.test(c); }
  function validLine(s) { return typeof s === "string" && s.length > 0 && s.length <= 64 && /^[A-Z]:[-0-9:]*$/.test(s); }
  function newCode() { var s = ""; for (var i = 0; i < 6; i++) s += Math.floor(Math.random() * 10); return s; }
  function isDenied(e) { return !!e && (e.code === "PERMISSION_DENIED" || /permission/i.test(String(e.message || e))); }

  if (typeof firebase === "undefined") {   // SDK did not load (offline, blocked)
    var down = function () { emit("error:unavailable"); };
    window.MagoNet = { create: down, join: down, quick: down, send: noop, leave: noop };
    return;
  }

  var db, uid = null, ready, offset = 0, TS;
  try {
    firebase.initializeApp(CONFIG);
    db = firebase.database();
    TS = firebase.database.ServerValue.TIMESTAMP;
    db.ref(".info/serverTimeOffset").on("value", function (s) { offset = s.val() || 0; });
    // per-tab identity: two tabs of one browser are two players, and nothing is kept after the tab closes
    var auth = firebase.auth();
    ready = auth.setPersistence(firebase.auth.Auth.Persistence.SESSION)
      .then(function () { return auth.signInAnonymously(); })
      .then(function (c) { uid = c.user.uid; });
  } catch (e) { console.warn("[MagoNet]", e); ready = Promise.reject(e); }
  ready.catch(function (e) { console.warn("[MagoNet] sign-in failed", e); });
  function serverNow() { return Date.now() + offset; }

  // one session at a time; every callback checks it still belongs to the current session (sid)
  var sid = 0, room = null, code = null, role = null, peer = false, quickRef = null, offs = [], hbTimer = null, lastSeen = 0;

  function listen(q, ev, fn) {
    var my = sid;
    var h = q.on(ev, function (s) { if (my === sid) fn(s); }, noop);
    offs.push(function () { q.off(ev, h); });
  }

  function dropQuickEntry() {
    if (!quickRef) return;
    quickRef.onDisconnect().cancel(); quickRef.remove().catch(noop); quickRef = null;
  }

  function close(notifyPeer) {
    sid++;
    offs.forEach(function (f) { f(); }); offs = [];
    clearInterval(hbTimer); hbTimer = null;
    dropQuickEntry();
    if (room) {
      if (role === "host") { room.onDisconnect().cancel(); room.remove().catch(noop); }
      else if (role === "guest") { room.child("gl").onDisconnect().cancel(); if (notifyPeer) room.child("gl").set(true).catch(noop); }
    }
    room = null; code = null; role = null; peer = false;
  }

  function peerLeft() { close(false); emit("left"); }

  function startHeartbeat() {
    var mine = room.child(role === "host" ? "p_h" : "p_g"), theirs = room.child(role === "host" ? "p_g" : "p_h");
    var my = sid;
    lastSeen = Date.now();
    mine.set(TS).catch(noop);
    listen(theirs, "value", function (s) { if (s.exists()) lastSeen = Date.now(); });
    hbTimer = setInterval(function () {
      if (my !== sid) return;
      mine.set(TS).catch(noop);
      if (Date.now() - lastSeen > LOST_MS) peerLeft();
    }, HB_MS);
  }

  function listenMoves(list) {
    listen(room.child(list), "child_added", function (s) { var v = s.val(); if (validLine(v)) emit("msg:" + v); });
  }

  function whenReady(my, fn) {
    ready.then(function () { if (my === sid) fn(); }, function () { if (my === sid) emit("error:unavailable"); });
  }

  // create a room with a free 6-digit code; onCreated runs inside the new session
  function host(isQuick, onCreated) {
    close(false);
    var my = sid;
    whenReady(my, function () { attempt(0); });
    function attempt(n) {
      var c = newCode(), ref = db.ref("rooms/" + c);
      ref.set({ host: uid, t: TS }).then(function () {
        if (my !== sid) { ref.remove().catch(noop); return; }
        ref.onDisconnect().remove();
        room = ref; code = c; role = "host";
        listen(ref.child("guest"), "value", function (s) {
          if (!s.exists() || peer) return;
          peer = true; dropQuickEntry(); startHeartbeat(); emit("peer");
        });
        listen(ref.child("gl"), "value", function (s) { if (s.val() === true) peerLeft(); });
        listenMoves("m_g");
        emit((isQuick ? "created_quick:" : "created:") + c);
        if (onCreated) onCreated();
      }, function (e) {
        if (my !== sid) return;
        if (isDenied(e) && n + 1 < CREATE_TRIES) attempt(n + 1);   // code taken: try another
        else { console.warn("[MagoNet] create failed", e); emit("error:network"); }
      });
    }
  }

  // take the guest seat of room c; onFail(kind) runs inside this session instead of reporting an error
  function guest(c, isQuick, onFail) {
    close(false);
    var my = sid;
    var fail = function (k) { if (my !== sid) return; if (onFail) onFail(k); else emit("error:" + k); };
    whenReady(my, function () {
      var ref = db.ref("rooms/" + c);
      ref.child("guest").set(uid).then(function () {
        if (my !== sid) { ref.child("gl").set(true).catch(noop); return; }
        room = ref; code = c; role = "guest"; peer = true;
        ref.child("gl").onDisconnect().set(true);
        if (isQuick) db.ref("quick/" + c).remove().catch(noop);
        listen(ref.child("host"), "value", function (s) { if (!s.exists()) peerLeft(); });
        listenMoves("m_h");
        startHeartbeat();
        emit((isQuick ? "joined_quick:" : "joined:") + c);
      }, function (e) {
        if (my !== sid) return;
        if (!isDenied(e)) { console.warn("[MagoNet] join failed", e); fail("network"); return; }
        ref.child("host").once("value").then(function (s) { fail(s.exists() ? "full" : "not_found"); }, function () { fail("network"); });
      });
    });
  }

  function freshQuickEntries(snap, skipCode) {
    var list = [];
    snap.forEach(function (ch) {
      var v = ch.val();
      if (!v || ch.key === skipCode || !validCode(ch.key) || v.host === uid || typeof v.t !== "number") return;
      if (serverNow() - v.t < QUICK_FRESH_MS) list.push({ c: ch.key, t: v.t });
    });
    list.sort(function (a, b) { return a.t - b.t || (a.c < b.c ? -1 : 1); });
    return list;
  }

  function quickQueue() { return db.ref("quick").orderByChild("t").limitToFirst(20); }

  // quick match: join the oldest waiting room, or wait in our own one
  function quick() {
    close(false);
    var my = sid;
    whenReady(my, function () {
      quickQueue().once("value").then(function (snap) {
        if (my === sid) tryJoin(freshQuickEntries(snap, null), 0);
      }, function () { if (my === sid) quickHost(); });
    });
  }

  function tryJoin(list, i) {
    if (i >= list.length) { quickHost(); return; }
    var c = list[i].c;
    guest(c, true, function (kind) {
      if (kind === "not_found") db.ref("quick/" + c).remove().catch(noop);   // stale entry
      tryJoin(list, i + 1);
    });
  }

  function quickHost() {
    host(true, function () {
      var my = sid, ref = db.ref("quick/" + code), mine = code;
      quickRef = ref;
      ref.set({ host: uid, t: TS }).then(function () {
        if (my !== sid) return;
        ref.onDisconnect().remove();
        // two players waiting at once: the later one joins the earlier one
        listen(quickQueue(), "value", function (snap) {
          if (peer) return;
          var me = null;
          snap.forEach(function (ch) { if (ch.key === mine && ch.val()) me = ch.val().t; });
          var older = freshQuickEntries(snap, mine);
          if (me === null || !older.length) return;
          var o = older[0];
          if (o.t < me || (o.t === me && o.c < mine)) guest(o.c, true, function () { quickHost(); });
        });
      }, function (e) { console.warn("[MagoNet] quick queue failed", e); });
    });
  }

  window.MagoNet = {
    create: function () { host(false, null); },
    join: function (c) { if (!validCode(c)) { emit("error:not_found"); return; } guest(c, false, null); },
    quick: quick,
    send: function (line) {
      if (!peer || !room || !validLine(line)) return;
      room.child(role === "host" ? "m_h" : "m_g").push(line).catch(function (e) { console.warn("[MagoNet] send failed", e); });
    },
    leave: function () { close(true); }
  };
  window.addEventListener("pagehide", function () { if (window.MagoNet) window.MagoNet.leave(); });
})();
