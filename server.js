// ============================================================
// SURVIVE OR DIE - RELAY SERVER
//
// The GameMaker game is the HOST and decides everything.
// Phones are simple controllers: they show whatever "screen"
// the host sends and report which button was pressed.
// This server only creates rooms and passes messages along.
//
// Messages are JSON objects with a "t" (type) field.
//
// HOST -> SERVER
//   {t:"host_create"}                     -> {t:"room", code, key}
//   {t:"host_resume", code, key}          -> {t:"room", code, key, players:[...]}
//   {t:"to", pid, msg}                    send msg to one phone
//   {t:"all", msg}                        send msg to every phone
//   {t:"kick", pid}                       remove a phone player
//   {t:"voice", on}                       voice chat allowed in this room or not
//   {t:"ping"}                            keep-alive -> {t:"pong"}
//
// SERVER -> HOST
//   {t:"player_join",   pid, name}
//   {t:"player_rejoin", pid, name}
//   {t:"player_left",   pid, name}
//   {t:"from", pid, msg}                  something a phone sent
//
// PHONE -> SERVER
//   {t:"join", code, name, pid?, v}       -> {t:"joined", pid, name, code}   (v = the page's edition; {t:"reload"} if it is old)
//   {t:"voice_join"} {t:"voice_leave"} {t:"voice_mute", muted} {t:"voice_sig", to, data}
//                                         voice chat (never sent to the host, see VOICE)
//   anything else is forwarded to the host as {t:"from", pid, msg}
//
// SERVER -> PHONE
//   {t:"error", text}
//   {t:"host_gone"} / {t:"host_back"} / {t:"kicked"}
//   {t:"voice_room", on, n}               is voice allowed, how many are in it
//   {t:"voice_peers", vid, ice, peers} {t:"voice_in", vid, name, muted} {t:"voice_out", vid}
//   {t:"voice_sig", from, data} {t:"voice_mute", vid, muted} {t:"voice_end", text}
//   {t:"stream_state", live}              is the host streaming its screen (see STREAM)
//   {t:"stream_start", sid, ice, relay} {t:"stream_sig", data} {t:"stream_stop"}
//   plus whatever the host sends (e.g. {t:"screen", ...})
//
// PHONE -> SERVER (stream)
//   {t:"stream_want", on}                 this phone wants the host's screen or not
//   {t:"stream_sig", data}                to the streaming page
//
// STREAMING PAGE (/stream, on the host PC) -> SERVER
//   {t:"stream_hello", code, key}         -> {t:"stream_ok", code, ice, relay}
//   {t:"stream_sig", to, data}            to one phone
//   {t:"hostvoice_hello", code, key}      -> {t:"hostvoice_ok"}: a second connection from the same page.
//                                         The host's microphone, in the voice room as "HOST" (see VOICE);
//                                         after this it speaks the same voice_* messages as a phone
// SERVER -> STREAMING PAGE
//   {t:"stream_viewer", sid, name} {t:"stream_sig", from, data} {t:"stream_bye", sid} {t:"error", text}
// ============================================================

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;

// How long a room survives without its host (ms)
const HOST_GRACE_MS = 15 * 60 * 1000;

const MAX_PLAYERS = 8;
const MAX_NAME = 16;


// ------------------------------------------------------------
// HTTP: phone page + health check
// ------------------------------------------------------------

const INDEX_RAW = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");

// Which edition of the page this is. The page sends it when it joins: a tab that was left open since
// an older edition can't show the newer screens (it only had JUST GUARD in The Royal Tournament).
const PAGE_V = require("crypto").createHash("sha1").update(INDEX_RAW).digest("hex").slice(0, 10);
const INDEX_HTML = Buffer.from(INDEX_RAW.replace("__PAGE_V__", PAGE_V));
const STREAM_HTML = fs.readFileSync(path.join(__dirname, "public", "stream.html"));

// Files for the phone page, loaded once at start. Only these names are
// ever served: scene pictures public/bg/<key>.jpg and sounds
// public/sfx/<name>.mp3.
const FILES = new Map();   // url -> { type, data }

function loadFolder(dir, ext, type) {
    try {
        for (const f of fs.readdirSync(path.join(__dirname, "public", dir))) {
            if (new RegExp("^[a-z0-9_]+\\." + ext + "$").test(f)) {
                FILES.set("/" + dir + "/" + f, {
                    type,
                    data: fs.readFileSync(path.join(__dirname, "public", dir, f))
                });
            }
        }
    } catch (e) {
        console.log("No files in public/" + dir + ":", e.message);
    }
}

loadFolder("bg", "jpg", "image/jpeg");
loadFolder("sfx", "mp3", "audio/mpeg");

const server = http.createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];

    if (url === "/health") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
    }

    if (url === "/" || url === "/index.html" || url.startsWith("/join")) {
        res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache"
        });
        res.end(INDEX_HTML);
        return;
    }

    if (url === "/stream" || url === "/stream.html") {
        res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache"
        });
        res.end(STREAM_HTML);
        return;
    }

    if (FILES.has(url)) {
        const file = FILES.get(url);
        res.writeHead(200, {
            "Content-Type": file.type,
            "Cache-Control": "public, max-age=86400"
        });
        res.end(file.data);
        return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
});


// ------------------------------------------------------------
// ROOMS
// ------------------------------------------------------------

// code -> { code, key, host, hostGoneAt, players: Map(pid -> {pid, name, ws}) }
const rooms = new Map();

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I or O

function newCode() {
    for (let tries = 0; tries < 1000; tries++) {
        let c = "";
        for (let i = 0; i < 4; i++) {
            c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
        }
        if (!rooms.has(c)) return c;
    }
    throw new Error("no free room codes");
}

function newId() {
    return crypto.randomBytes(8).toString("hex");
}

function send(ws, obj) {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(obj));
    }
}

function cleanName(name) {
    return String(name || "")
        .replace(/[^\w \-'.!?]/g, "")
        .trim()
        .slice(0, MAX_NAME);
}

function playerList(room) {
    return [...room.players.values()].map(p => ({
        pid: p.pid,
        name: p.name,
        connected: !!(p.ws && p.ws.readyState === 1)
    }));
}

// Drop rooms whose host has been gone too long
setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
        if (room.hostGoneAt && now - room.hostGoneAt > HOST_GRACE_MS) {
            for (const p of room.players.values()) {
                send(p.ws, { t: "error", text: "This game has ended." });
                if (p.ws) p.ws.close();
            }
            streamClose(room, "This game has ended.");
            hostVoiceClose(room, "This game has ended.");
            rooms.delete(code);
        }
    }
}, 60 * 1000);


// ------------------------------------------------------------
// WEBSOCKETS
// ------------------------------------------------------------

const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });

wss.on("connection", (ws) => {
    ws.isAlive = true;
    ws.role = null;   // "host" | "player"
    ws.room = null;
    ws.pid = null;

    ws.on("pong", () => { ws.isAlive = true; });

    ws.on("message", (data) => {
        let msg;
        try {
            msg = JSON.parse(data.toString("utf8"));
        } catch (e) {
            return;
        }
        if (!msg || typeof msg.t !== "string") return;

        if (msg.t === "ping") {
            send(ws, { t: "pong" });
            return;
        }

        if (ws.role === "host") return onHostMessage(ws, msg);
        if (ws.role === "player") return onPlayerMessage(ws, msg);
        if (ws.role === "streamer") return onStreamerMessage(ws, msg);
        if (ws.role === "hostvoice") return onHostVoiceMessage(ws, msg);

        // First message decides the role
        if (msg.t === "host_create" || msg.t === "host_resume") return onHostHello(ws, msg);
        if (msg.t === "join") return onJoin(ws, msg);
        if (msg.t === "stream_hello") return onStreamerHello(ws, msg);
        if (msg.t === "hostvoice_hello") return onHostVoiceHello(ws, msg);
    });

    ws.on("close", () => onClose(ws));
    ws.on("error", () => {});
});

// Protocol-level ping so idle connections are not dropped
setInterval(() => {
    for (const ws of wss.clients) {
        if (!ws.isAlive) {
            ws.terminate();
            continue;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch (e) {}
    }
}, 25 * 1000);


// ------------------------------------------------------------
// HOST
// ------------------------------------------------------------

function onHostHello(ws, msg) {
    let room = null;

    if (msg.t === "host_resume" && msg.code && msg.key) {
        const r = rooms.get(String(msg.code).toUpperCase());
        if (r && r.key === msg.key) room = r;
    }

    if (!room) {
        const code = newCode();
        room = { code, key: newId(), host: null, hostGoneAt: null, players: new Map(), voiceOn: true };
        rooms.set(code, room);
    }

    if (room.host && room.host !== ws) {
        try { room.host.close(); } catch (e) {}
    }

    room.host = ws;
    room.hostGoneAt = null;
    ws.role = "host";
    ws.room = room;

    send(ws, { t: "room", code: room.code, key: room.key, players: playerList(room), voiceOn: room.voiceOn });

    for (const p of room.players.values()) {
        send(p.ws, { t: "host_back" });
    }
}

function onHostMessage(ws, msg) {
    const room = ws.room;
    if (!room) return;

    switch (msg.t) {
        case "to": {
            const p = room.players.get(msg.pid);
            if (p) send(p.ws, msg.msg);
            break;
        }
        case "all": {
            for (const p of room.players.values()) send(p.ws, msg.msg);
            break;
        }
        case "voice": {
            room.voiceOn = !!msg.on;
            if (!room.voiceOn) {
                for (const p of voicePeers(room)) voiceLeave(room, p, "The host turned voice chat off.");
            }
            voiceRoom(room);
            break;
        }
        case "kick": {
            const p = room.players.get(msg.pid);
            if (p) {
                voiceLeave(room, p);
                streamStop(room, p);
                send(p.ws, { t: "kicked" });
                room.players.delete(msg.pid);
                if (p.ws) {
                    p.ws.room = null;
                    p.ws.close();
                }
            }
            break;
        }
        case "close_room": {
            for (const p of room.players.values()) {
                send(p.ws, { t: "error", text: "The host closed the game." });
                if (p.ws) p.ws.close();
            }
            streamClose(room, "The host closed the game.");
            hostVoiceClose(room, "The host closed the game.");
            rooms.delete(room.code);
            ws.room = null;
            break;
        }
    }
}


// ------------------------------------------------------------
// PLAYERS
// ------------------------------------------------------------

function onJoin(ws, msg) {
    const code = String(msg.code || "").toUpperCase().trim();
    const room = rooms.get(code);

    if (!room) {
        send(ws, { t: "error", text: "No game found with code " + code + "." });
        return;
    }

    // An old copy of the page: it loads the new one by itself (once: "stay" = that didn't help),
    // or, if it is from before it could do that, the player has to
    if (msg.v !== PAGE_V && !msg.stay) {
        if (msg.v) send(ws, { t: "reload", v: PAGE_V });
        else send(ws, { t: "error", text: "This page is out of date. Refresh it (or close the tab and open the link again), then join with the same name." });
        return;
    }

    // Reconnect with a known player id
    if (msg.pid && room.players.has(msg.pid)) {
        rejoinAs(ws, room, room.players.get(msg.pid));
        return;
    }

    const name = cleanName(msg.name);

    if (!name) {
        send(ws, { t: "error", text: "Please enter a name." });
        return;
    }

    // Rejoin by name: a phone that lost power (or a new phone, or a cleared browser) has no player
    // id any more. If the player with that name is not connected, this is them coming back. If
    // their old connection still looks open, check it is really alive first - a phone that died
    // leaves its socket "open" until the next ping.
    const same = [...room.players.values()].find(p => p.name.toLowerCase() === name.toLowerCase());

    if (same) {
        const old = same.ws;

        if (!old || old.readyState !== 1) {
            rejoinAs(ws, room, same);
            return;
        }

        old.isAlive = false;
        try { old.ping(); } catch (e) {}
        setTimeout(() => {
            if (ws.readyState !== 1 || ws.role) return;
            if (same.ws === old && old.readyState === 1 && old.isAlive) {
                send(ws, { t: "error", text: "Someone already has that name. If that's you, close the game on your other phone or tab and try again." });
                return;
            }
            try { if (old.readyState === 1) old.terminate(); } catch (e) {}
            rejoinAs(ws, room, same);
        }, 4000);
        return;
    }

    if (room.players.size >= MAX_PLAYERS) {
        send(ws, { t: "error", text: "This game is full." });
        return;
    }

    for (const p of room.players.values()) {
        if (p.name.toLowerCase() === name.toLowerCase()) {
            send(ws, { t: "error", text: "Someone already has that name." });
            return;
        }
    }

    const p = { pid: newId(), name, ws };
    room.players.set(p.pid, p);

    ws.role = "player";
    ws.room = room;
    ws.pid = p.pid;

    send(ws, { t: "joined", pid: p.pid, name: p.name, code: room.code });
    voiceRoom(room, ws);
    streamState(room, ws);
    send(room.host, { t: "player_join", pid: p.pid, name: p.name });
    if (!room.host) send(ws, { t: "host_gone" });
}

// Put this connection in an existing player's place (same id, same name, same seat in the game)
function rejoinAs(ws, room, p) {
    if (p.ws && p.ws !== ws) {
        try { p.ws.close(); } catch (e) {}
    }
    p.ws = ws;
    ws.role = "player";
    ws.room = room;
    ws.pid = p.pid;

    // A fresh connection is not in the voice room yet (the page joins again)
    voiceLeave(room, p);
    streamStop(room, p);

    send(ws, { t: "joined", pid: p.pid, name: p.name, code: room.code });
    voiceRoom(room, ws);
    streamState(room, ws);
    send(room.host, { t: "player_rejoin", pid: p.pid, name: p.name });
    if (!room.host) send(ws, { t: "host_gone" });
}

function onPlayerMessage(ws, msg) {
    const room = ws.room;
    if (!room || !room.players.has(ws.pid)) return;

    if (msg.t.startsWith("voice_")) return onVoice(ws, room, room.players.get(ws.pid), msg);
    if (msg.t.startsWith("stream_")) return onPhoneStream(ws, room, room.players.get(ws.pid), msg);

    send(room.host, { t: "from", pid: ws.pid, msg });
}


// ------------------------------------------------------------
// VOICE
//
// The voice room is the game room: only phones in the same 4-letter
// room ever hear of each other. The sound goes straight from phone to
// phone (WebRTC); this server only passes the introductions along.
// The newcomer calls everyone already in the voice room.
// p.vid = this phone's number for one stay in the voice room.
//
// Some phones (mobile data) can only connect through a relay (TURN).
// Set these in the hosting environment when there is one:
//   TURN_URLS   "turn:host:3478,turns:host:5349"
//   TURN_USER + TURN_PASS   a fixed login, or
//   TURN_SECRET             the relay's shared secret (12-hour logins)
// or Cloudflare's relay (free up to 1,000 GB a month):
//   CF_TURN_KEY_ID + CF_TURN_TOKEN   the TURN key's id and API token
//   (the server asks Cloudflare for 24-hour logins and shares them)
// ------------------------------------------------------------

const VOICE_SIG_MAX = 20000;      // characters in one introduction
const VOICE_RATE = 300;           // introductions a phone may send ...
const VOICE_RATE_MS = 10000;      // ... in this time

// ---- Cloudflare relay logins (fetched once, renewed before they run out) ----
const CF_TTL = 24 * 3600;
let cfIce = null, cfAt = 0, cfBusy = null, cfFailAt = 0;

// Render values pasted with spaces, quotes or a "Bearer " in front still work
function cfVal(name) { return String(process.env[name] || "").trim().replace(/^["']|["']$/g, "").replace(/^Bearer\s+/i, "").trim(); }
function cfOn() { return !!(cfVal("CF_TURN_KEY_ID") && cfVal("CF_TURN_TOKEN")); }

function cfFetch() {
    if (cfBusy) return cfBusy;
    const url = "https://rtc.live.cloudflare.com/v1/turn/keys/" + encodeURIComponent(cfVal("CF_TURN_KEY_ID")) + "/credentials/generate-ice-servers";
    cfBusy = fetch(url, {
        method: "POST",
        headers: { "Authorization": "Bearer " + cfVal("CF_TURN_TOKEN"), "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: CF_TTL }),
        signal: AbortSignal.timeout(8000)
    })
        .then(r => {
            if (r.status === 404) throw new Error("Cloudflare relay answered 404: no TURN key with that CF_TURN_KEY_ID (" + cfVal("CF_TURN_KEY_ID").length + " characters; a TURN key ID is usually 32). Use the TURN key's ID, not the account ID or an API token ID");
            if (r.status === 401 || r.status === 403) throw new Error("Cloudflare relay answered " + r.status + ": CF_TURN_TOKEN is not this TURN key's secret");
            if (!r.ok) throw new Error("Cloudflare relay answered " + r.status);
            return r.json();
        })
        .then(j => {
            let list = j.iceServers;
            if (list && !Array.isArray(list)) list = [list];
            list = (list || []).map(x => {
                const urls = (Array.isArray(x.urls) ? x.urls : [x.urls]).filter(u => typeof u === "string" && !/:53(\?|$)/.test(u));
                return x.username ? { urls, username: x.username, credential: x.credential } : { urls };
            }).filter(x => x.urls.length && x.username);
            if (!list.length) throw new Error("Cloudflare relay sent no logins");
            cfIce = list; cfAt = Date.now();
            console.log("Voice relay: Cloudflare logins ready (" + list[0].urls.length + " addresses)");
            return list;
        })
        .catch(e => { cfFailAt = Date.now(); console.log("Voice relay: " + e.message); return null; })
        .finally(() => { cfBusy = null; });
    return cfBusy;
}

// The relay logins to hand out now (renews them 2 hours before they expire)
function relayReady() {
    if (!cfOn()) return Promise.resolve();
    const fresh = cfIce && Date.now() - cfAt < (CF_TTL - 2 * 3600) * 1000;
    if (fresh) return Promise.resolve();
    if (Date.now() - cfFailAt < 30000 && !cfIce) return Promise.resolve();
    return cfFetch();
}

function relayOn() { return !!(cfIce || (process.env.TURN_URLS && (process.env.TURN_SECRET || process.env.TURN_USER))); }

function iceServers(p) {   // p: anything with a .vid (used in the relay login name)
    const list = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
    if (cfIce) list.push(...cfIce);
    const urls = (process.env.TURN_URLS || "").split(",").map(u => u.trim()).filter(Boolean);

    if (urls.length) {
        if (process.env.TURN_SECRET) {
            const username = (Math.floor(Date.now() / 1000) + 12 * 3600) + ":" + p.vid;
            const credential = crypto.createHmac("sha1", process.env.TURN_SECRET).update(username).digest("base64");
            list.push({ urls, username, credential });
        } else if (process.env.TURN_USER) {
            list.push({ urls, username: process.env.TURN_USER, credential: process.env.TURN_PASS || "" });
        }
    }

    return list;
}

function voicePeers(room) {
    const all = [...room.players.values()];
    if (room.hostVoice) all.push(room.hostVoice);   // the host talks too
    return all.filter(p => p.vid);
}

// Tell one phone, or all of them, whether voice is allowed and how many talk
function voiceRoom(room, ws) {
    const msg = { t: "voice_room", on: room.voiceOn, n: voicePeers(room).length };

    if (ws) return send(ws, msg);
    for (const p of room.players.values()) send(p.ws, msg);
    if (room.hostVoice) send(room.hostVoice.ws, msg);
}

function voiceLeave(room, p, text) {
    if (!p.vid) return;

    const vid = p.vid;
    p.vid = null;

    if (text) send(p.ws, { t: "voice_end", text });
    for (const q of voicePeers(room)) send(q.ws, { t: "voice_out", vid });
    voiceRoom(room);
}

function onVoice(ws, room, p, msg) {
    if (p.ws !== ws) return;

    // Flood guard
    const now = Date.now();
    if (!p.vRateAt || now - p.vRateAt > VOICE_RATE_MS) { p.vRateAt = now; p.vRate = 0; }
    if ((msg.t === "voice_sig" || msg.t === "voice_join") && ++p.vRate > VOICE_RATE) return;

    switch (msg.t) {
        case "voice_join": {
            if (!room.voiceOn) {
                send(ws, { t: "voice_end", text: "The host turned voice chat off." });
                return;
            }

            voiceLeave(room, p);
            const ask = p.vAsk = (p.vAsk || 0) + 1;

            // Get relay logins first (instant once fetched), then let the phone in
            relayReady().then(() => {
                if (p.vAsk !== ask || p.ws !== ws || p.vid || !room.voiceOn) return;
                const others = voicePeers(room);
                p.vid = newId();
                p.vMuted = !!msg.muted;

                send(ws, { t: "voice_peers", vid: p.vid, ice: iceServers(p), relay: relayOn(), peers: others.map(q => ({ vid: q.vid, name: q.name, muted: q.vMuted })) });
                for (const q of others) send(q.ws, { t: "voice_in", vid: p.vid, name: p.name, muted: p.vMuted });
                voiceRoom(room);
            });
            break;
        }
        case "voice_leave":
            p.vAsk = (p.vAsk || 0) + 1;
            voiceLeave(room, p);
            break;
        case "voice_mute":
            if (!p.vid) return;
            p.vMuted = !!msg.muted;
            for (const q of voicePeers(room)) if (q !== p) send(q.ws, { t: "voice_mute", vid: p.vid, muted: p.vMuted });
            break;
        case "voice_sig": {
            if (!p.vid || typeof msg.to !== "string") return;
            const q = voicePeers(room).find(x => x.vid === msg.to);
            if (!q || q === p || !msg.data || JSON.stringify(msg.data).length > VOICE_SIG_MAX) return;
            send(q.ws, { t: "voice_sig", from: p.vid, data: msg.data });
            break;
        }
    }
}


// ---- the host in the voice room ----
// The game itself has no microphone, so the host talks from the page it opens on its own PC
// (/stream#code=...&key=...). The secret key proves it's the host. room.hostVoice looks like a
// player to the voice code ({ name, ws, vid }) but is never a player of the game.

function onHostVoiceHello(ws, msg) {
    const room = rooms.get(String(msg.code || "").toUpperCase().trim());

    if (!room || !msg.key || room.key !== msg.key) {
        send(ws, { t: "error", text: "This game room is not open any more. Open this page again from the game." });
        return;
    }

    hostVoiceClose(room, "Voice chat moved to another window.");

    ws.role = "hostvoice";
    ws.room = room;
    room.hostVoice = { name: "HOST", ws, vid: null };

    send(ws, { t: "hostvoice_ok" });
    voiceRoom(room, ws);
}

function onHostVoiceMessage(ws, msg) {
    const room = ws.room;
    if (!room || !room.hostVoice || room.hostVoice.ws !== ws || !msg.t.startsWith("voice_")) return;
    onVoice(ws, room, room.hostVoice, msg);
}

function hostVoiceClose(room, text) {
    const h = room.hostVoice;
    if (!h) return;
    voiceLeave(room, h);
    room.hostVoice = null;
    h.ws.room = null;
    if (text) send(h.ws, { t: "error", text });
    try { h.ws.close(); } catch (e) {}
}


// ------------------------------------------------------------
// STREAM
//
// The host shows its screen live on the phones. The host PC opens
// /stream#code=ABCD&key=... in Chrome or Edge (the game's ESC > Sound
// page opens it with the room's secret key) and shares the game.
// The video goes straight from that page to each phone (WebRTC, one
// copy per phone, through the TURN relay when a phone needs one);
// this server only introduces them, like voice chat.
// room.streamer = the streaming page's connection
// p.sWant = this phone wants the video, p.sid = its current link
// ------------------------------------------------------------

const STREAM_SIG_MAX = 20000;     // characters in one introduction
const STREAM_RATE = 300;          // introductions a phone may send ...
const STREAM_RATE_MS = 10000;     // ... in this time

// Tell one phone, or all of them, whether the host is streaming
function streamState(room, ws) {
    const msg = { t: "stream_state", live: !!room.streamer };

    if (ws) return send(ws, msg);
    for (const p of room.players.values()) send(p.ws, msg);
}

// Link one phone to the streaming page (the page makes the offer)
function streamStart(room, p) {
    if (!room.streamer || !p.sWant || p.sid || !p.ws) return;

    const sid = p.sid = newId();

    relayReady().then(() => {
        if (p.sid !== sid || !room.streamer) return;
        send(p.ws, { t: "stream_start", sid, ice: iceServers({ vid: sid }), relay: relayOn() });
        send(room.streamer, { t: "stream_viewer", sid, name: p.name });
    });
}

function streamStop(room, p, tellPhone) {
    if (!p.sid) return;

    const sid = p.sid;
    p.sid = null;

    send(room.streamer, { t: "stream_bye", sid });
    if (tellPhone) send(p.ws, { t: "stream_stop" });
}

// The streaming page is gone: every phone stops
function streamEnded(room) {
    room.streamer = null;
    for (const p of room.players.values()) {
        if (p.sid) { p.sid = null; send(p.ws, { t: "stream_stop" }); }
    }
    streamState(room);
}

function streamClose(room, text) {
    const s = room.streamer;
    if (!s) return;
    send(s, { t: "error", text });
    s.room = null;
    try { s.close(); } catch (e) {}
    room.streamer = null;
}

function onStreamerHello(ws, msg) {
    const room = rooms.get(String(msg.code || "").toUpperCase().trim());

    if (!room || !msg.key || room.key !== msg.key) {
        send(ws, { t: "error", text: "This game room is not open any more. Open the stream again from the game (ESC > SOUND > STREAM TO PHONES)." });
        return;
    }

    // One streaming page per room: a newer one takes over
    if (room.streamer && room.streamer !== ws) {
        streamClose(room, "Streaming moved to another window.");
        streamEnded(room);
    }

    ws.role = "streamer";
    ws.room = room;
    room.streamer = ws;

    relayReady().then(() => {
        if (room.streamer !== ws) return;
        send(ws, { t: "stream_ok", code: room.code, ice: iceServers({ vid: "streamer" }), relay: relayOn() });
        streamState(room);
        for (const p of room.players.values()) streamStart(room, p);
    });
}

function onStreamerMessage(ws, msg) {
    const room = ws.room;
    if (!room || room.streamer !== ws) return;

    if (msg.t === "stream_sig" && typeof msg.to === "string" && msg.data && JSON.stringify(msg.data).length <= STREAM_SIG_MAX) {
        for (const p of room.players.values()) {
            if (p.sid === msg.to) { send(p.ws, { t: "stream_sig", data: msg.data }); break; }
        }
    }
}

function onPhoneStream(ws, room, p, msg) {
    if (p.ws !== ws) return;

    // Flood guard
    const now = Date.now();
    if (!p.sRateAt || now - p.sRateAt > STREAM_RATE_MS) { p.sRateAt = now; p.sRate = 0; }
    if (++p.sRate > STREAM_RATE) return;

    switch (msg.t) {
        case "stream_want":
            p.sWant = !!msg.on;
            if (p.sWant) {
                if (msg.again) streamStop(room, p);   // the phone's link failed: a fresh one
                streamStart(room, p);
            } else {
                streamStop(room, p);
            }
            break;
        case "stream_sig":
            if (!p.sid || !room.streamer || !msg.data || JSON.stringify(msg.data).length > STREAM_SIG_MAX) return;
            send(room.streamer, { t: "stream_sig", from: p.sid, data: msg.data });
            break;
    }
}


// ------------------------------------------------------------
// DISCONNECTS
// ------------------------------------------------------------

function onClose(ws) {
    const room = ws.room;
    if (!room) return;

    if (ws.role === "host" && room.host === ws) {
        room.host = null;
        room.hostGoneAt = Date.now();
        for (const p of room.players.values()) send(p.ws, { t: "host_gone" });
        return;
    }

    if (ws.role === "streamer") {
        if (room.streamer === ws) streamEnded(room);
        return;
    }

    if (ws.role === "hostvoice") {
        if (room.hostVoice && room.hostVoice.ws === ws) hostVoiceClose(room);
        return;
    }

    if (ws.role === "player") {
        const p = room.players.get(ws.pid);
        if (p && p.ws === ws) {
            p.ws = null;
            voiceLeave(room, p);
            streamStop(room, p);
            send(room.host, { t: "player_left", pid: p.pid, name: p.name });
        }
    }
}


if (cfOn()) cfFetch();
else console.log("Voice relay: none set (some phones on mobile data will not connect)");

server.listen(PORT, () => {
    console.log("Survive or Die relay listening on port " + PORT);
});
