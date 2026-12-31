// PLAN ROKU RADAR - servidor completo en un solo archivo
// (para pegar directo en el editor web de Cloudflare, sin necesitar computadora)

function json(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
}
function error(message, status = 400) { return json({ error: message }, status); }
function newId() { return crypto.randomUUID(); }
function newToken() { return crypto.randomUUID() + crypto.randomUUID(); }
function now() { return Date.now(); }

function proximityZone(postalA, postalB) {
    if (postalA === postalB) return "Muy cerca";
    if (postalA.slice(0, 3) === postalB.slice(0, 3)) return "Cerca";
    if (postalA.slice(0, 2) === postalB.slice(0, 2)) return "En tu ciudad";
    return null;
}

async function authenticate(request, db) {
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
    if (!token) return null;
    const row = await db.prepare("SELECT * FROM users WHERE token = ?").bind(token).first();
    return row || null;
}

async function pushToUser(env, userId, payload) {
    const id = env.USER_ROOMS.idFromName(userId);
    const stub = env.USER_ROOMS.get(id);
    const res = await stub.fetch("https://internal/push", {
        method: "POST",
        body: JSON.stringify(payload)
    });
    const data = await res.json();
    return data.delivered;
}

export class UserRoom {
    constructor(state, env) {
        this.state = state;
        this.env = env;
        this.sockets = new Set();
    }
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/connect")) {
            if (request.headers.get("Upgrade") !== "websocket") {
                return new Response("Se esperaba una conexion websocket", { status: 426 });
            }
            const pair = new WebSocketPair();
            const [client, server] = Object.values(pair);
            server.accept();
            this.sockets.add(server);
            server.addEventListener("close", () => this.sockets.delete(server));
            server.addEventListener("error", () => this.sockets.delete(server));
            return new Response(null, { status: 101, webSocket: client });
        }
        if (url.pathname.endsWith("/push") && request.method === "POST") {
            const payload = await request.text();
            let delivered = false;
            for (const socket of this.sockets) {
                try { socket.send(payload); delivered = true; }
                catch (e) { this.sockets.delete(socket); }
            }
            return new Response(JSON.stringify({ delivered }), { headers: { "Content-Type": "application/json" } });
        }
        return new Response("No encontrado", { status: 404 });
    }
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const db = env.DB;

        if (request.method === "OPTIONS") {
            return new Response(null, {
                headers: {
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
                    "Access-Control-Allow-Headers": "Authorization,Content-Type"
                }
            });
        }

        if (url.pathname === "/connect") {
            const token = url.searchParams.get("token");
            const user = token
                ? await db.prepare("SELECT * FROM users WHERE token = ?").bind(token).first()
                : null;
            if (!user) return error("Token invalido", 401);
            const id = env.USER_ROOMS.idFromName(user.id);
            const stub = env.USER_ROOMS.get(id);
            return stub.fetch("https://internal/connect", request);
        }

        if (url.pathname === "/register" && request.method === "POST") {
            const body = await request.json();
            const nickname = (body.nickname || "").trim();
            const postalCode = (body.postal_code || "").trim();
            if (!nickname || !postalCode) return error("Falta nickname o codigo postal");
            if (nickname.length > 20) return error("El nickname es muy largo");
            const existing = await db.prepare("SELECT id FROM users WHERE nickname = ?").bind(nickname).first();
            if (existing) return error("Ese nickname ya esta en uso", 409);
            const id = newId();
            const token = newToken();
            await db.prepare(
                `INSERT INTO users (id, nickname, token, postal_code, radar_enabled, age_confirmed, share_watching, created_at)
                 VALUES (?, ?, ?, ?, 0, ?, 0, ?)`
            ).bind(id, nickname, token, postalCode, body.age_confirmed ? 1 : 0, now()).run();
            return json({ user_id: id, token });
        }

        const user = await authenticate(request, db);
        if (!user) return error("No autenticado", 401);

        if (url.pathname === "/radar/toggle" && request.method === "POST") {
            const body = await request.json();
            if (body.enabled && !user.age_confirmed) {
                return error("Debes confirmar que tienes 16 anos o mas para activar Radar", 403);
            }
            await db.prepare("UPDATE users SET radar_enabled = ? WHERE id = ?")
                .bind(body.enabled ? 1 : 0, user.id).run();
            return json({ ok: true });
        }

        if (url.pathname === "/watching" && request.method === "POST") {
            const body = await request.json();
            await db.prepare("UPDATE users SET watching_now = ? WHERE id = ?")
                .bind(body.title || null, user.id).run();
            return json({ ok: true });
        }

        if (url.pathname === "/discover" && request.method === "GET") {
            const candidates = await db.prepare(
                "SELECT id, nickname, postal_code FROM users WHERE radar_enabled = 1 AND id != ?"
            ).bind(user.id).all();
            const results = [];
            for (const c of candidates.results) {
                const zone = proximityZone(user.postal_code, c.postal_code);
                if (zone) results.push({ id: c.id, nickname: c.nickname, zone });
            }
            const order = { "Muy cerca": 0, "Cerca": 1, "En tu ciudad": 2 };
            results.sort((a, b) => order[a.zone] - order[b.zone]);
            return json({ results });
        }

        if (url.pathname === "/search" && request.method === "GET") {
            const nickname = url.searchParams.get("nickname") || "";
            const found = await db.prepare(
                "SELECT id, nickname FROM users WHERE nickname = ? AND id != ?"
            ).bind(nickname, user.id).first();
            return json({ result: found || null });
        }

        if (url.pathname === "/friend/request" && request.method === "POST") {
            const body = await request.json();
            const target = await db.prepare("SELECT * FROM users WHERE id = ?").bind(body.to).first();
            if (!target) return error("Usuario no encontrado", 404);
            const todayStart = now() - 24 * 60 * 60 * 1000;
            const sentToday = await db.prepare(
                "SELECT COUNT(*) as c FROM friendships WHERE user_a = ? AND created_at > ?"
            ).bind(user.id, todayStart).first();
            if (sentToday.c >= 10) return error("Llegaste al limite de 10 invitaciones por dia", 429);
            const id = newId();
            try {
                await db.prepare(
                    "INSERT INTO friendships (id, user_a, user_b, status, created_at) VALUES (?, ?, ?, 'pending', ?)"
                ).bind(id, user.id, target.id, now()).run();
            } catch (e) {
                return error("Ya existe una invitacion o amistad con ese usuario", 409);
            }
            await pushToUser(env, target.id, { type: "friend_request", from_nickname: user.nickname });
            return json({ ok: true });
        }

        if (url.pathname === "/friend/respond" && request.method === "POST") {
            const body = await request.json();
            const fr = await db.prepare("SELECT * FROM friendships WHERE id = ? AND user_b = ?")
                .bind(body.request_id, user.id).first();
            if (!fr) return error("Invitacion no encontrada", 404);
            if (body.accept) {
                await db.prepare("UPDATE friendships SET status = 'accepted' WHERE id = ?").bind(fr.id).run();
                await pushToUser(env, fr.user_a, { type: "friend_accepted", nickname: user.nickname });
            } else {
                await db.prepare("DELETE FROM friendships WHERE id = ?").bind(fr.id).run();
            }
            return json({ ok: true });
        }

        if (url.pathname === "/friends" && request.method === "GET") {
            const rows = await db.prepare(
                `SELECT u.id, u.nickname, u.share_watching, u.watching_now
                 FROM friendships f
                 JOIN users u ON (u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END)
                 WHERE (f.user_a = ? OR f.user_b = ?) AND f.status = 'accepted'`
            ).bind(user.id, user.id, user.id).all();
            const friends = rows.results.map(r => ({
                id: r.id, nickname: r.nickname, watching: r.share_watching ? r.watching_now : null
            }));
            return json({ friends });
        }

        if (url.pathname === "/message/send" && request.method === "POST") {
            const body = await request.json();
            if (!["text", "emoji", "portada"].includes(body.kind)) return error("Tipo invalido");
            if (body.kind === "text" && body.body.length > 210) return error("Mensaje muy largo (max 210)");
            let targets = [];
            if (body.to === "all") {
                const rows = await db.prepare(
                    `SELECT CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END as fid
                     FROM friendships f WHERE (f.user_a = ? OR f.user_b = ?) AND f.status = 'accepted'`
                ).bind(user.id, user.id, user.id).all();
                targets = rows.results.map(r => r.fid);
            } else {
                targets = [body.to];
            }
            for (const targetId of targets) {
                const id = newId();
                const delivered = await pushToUser(env, targetId, {
                    type: "message", from: user.id, from_nickname: user.nickname,
                    kind: body.kind, body: body.body
                });
                await db.prepare(
                    "INSERT INTO messages (id, from_user, to_user, kind, body, delivered, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
                ).bind(id, user.id, targetId, body.kind, body.body, delivered ? 1 : 0, now()).run();
            }
            return json({ ok: true, sent_to: targets.length });
        }

        if (url.pathname === "/messages/pending" && request.method === "GET") {
            const rows = await db.prepare(
                "SELECT id, from_user, kind, body, created_at FROM messages WHERE to_user = ? AND delivered = 0 ORDER BY created_at ASC"
            ).bind(user.id).all();
            if (rows.results.length > 0) {
                const ids = rows.results.map(r => r.id);
                await db.prepare(
                    `UPDATE messages SET delivered = 1 WHERE id IN (${ids.map(() => "?").join(",")})`
                ).bind(...ids).run();
            }
            return json({ messages: rows.results });
        }

        if (url.pathname === "/block" && request.method === "POST") {
            const body = await request.json();
            await db.prepare(
                `UPDATE friendships SET status = 'blocked'
                 WHERE (user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?)`
            ).bind(user.id, body.target, body.target, user.id).run();
            return json({ ok: true });
        }

        if (url.pathname === "/report" && request.method === "POST") {
            const body = await request.json();
            await db.prepare(
                "INSERT INTO reports (id, reporter_id, reported_id, reason, created_at) VALUES (?, ?, ?, ?, ?)"
            ).bind(newId(), user.id, body.target, body.reason || "", now()).run();
            return json({ ok: true });
        }

        return error("Ruta no encontrada", 404);
    }
};
