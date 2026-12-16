import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, "public");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const COOKIE_SECURE = process.env.COOKIE_SECURE === "1";
const MAX_ITEMS = 10;
const MAX_IMAGE_BYTES = 600 * 1024;

if (ADMIN_PASSWORD.length < 8) {
  console.error("Set ADMIN_PASSWORD to at least 8 characters, e.g. ADMIN_PASSWORD='something-long' node server.js");
  process.exit(1);
}

/* ---------- database ---------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "votes.db"));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS polls (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  revealed INTEGER NOT NULL DEFAULT 0, kiosk INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, poll_id TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  name TEXT NOT NULL, ord INTEGER NOT NULL, img BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS votes (
  poll_id TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE, voter_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, updated_at INTEGER NOT NULL,
  PRIMARY KEY (poll_id, voter_id));
`);
// Databases created before shared-device mode existed need the column added.
if (!db.prepare("PRAGMA table_info(polls)").all().some((c) => c.name === "kiosk"))
  db.exec("ALTER TABLE polls ADD COLUMN kiosk INTEGER NOT NULL DEFAULT 0");
// Results can only be revealed once voting is closed. Fix up anything saved before that rule existed.
db.exec("UPDATE polls SET revealed = 0 WHERE status = 'open' AND revealed = 1");
const q = {
  getSetting: db.prepare("SELECT value FROM settings WHERE key = ?"),
  setSetting: db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)"),
  poll: db.prepare("SELECT id, title, status, revealed, kiosk, created_at FROM polls WHERE id = ?"),
  polls: db.prepare(`SELECT p.id, p.title, p.status, p.revealed, p.kiosk, p.created_at,
      (SELECT COUNT(*) FROM items i WHERE i.poll_id = p.id) AS itemCount,
      (SELECT COUNT(*) FROM votes v WHERE v.poll_id = p.id) AS total
    FROM polls p ORDER BY p.created_at DESC`),
  items: db.prepare("SELECT id, name FROM items WHERE poll_id = ? ORDER BY ord"),
  itemImg: db.prepare("SELECT img FROM items WHERE id = ?"),
  counts: db.prepare("SELECT item_id, COUNT(*) AS c FROM votes WHERE poll_id = ? GROUP BY item_id"),
  myVote: db.prepare("SELECT item_id FROM votes WHERE poll_id = ? AND voter_id = ?"),
  itemInPoll: db.prepare("SELECT id FROM items WHERE id = ? AND poll_id = ?"),
  upsertVote: db.prepare(`INSERT INTO votes (poll_id, voter_id, item_id, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (poll_id, voter_id) DO UPDATE SET item_id = excluded.item_id, updated_at = excluded.updated_at`),
  insertPoll: db.prepare("INSERT INTO polls (id, title, status, revealed, kiosk, created_at) VALUES (?, ?, 'open', 0, ?, ?)"),
  insertItem: db.prepare("INSERT INTO items (id, poll_id, name, ord, img) VALUES (?, ?, ?, ?, ?)"),
  setStatus: db.prepare("UPDATE polls SET status = ? WHERE id = ?"),
  setRevealed: db.prepare("UPDATE polls SET revealed = ? WHERE id = ?"),
  setKiosk: db.prepare("UPDATE polls SET kiosk = ? WHERE id = ?"),
  deletePoll: db.prepare("DELETE FROM polls WHERE id = ?"),
};

let secret = q.getSetting.get("secret")?.value;
if (!secret) { secret = crypto.randomBytes(32).toString("hex"); q.setSetting.run("secret", secret); }
const hmac = (s) => crypto.createHmac("sha256", secret).update(s).digest("hex");
const ADMIN_TOKEN = hmac("admin:" + crypto.createHash("sha256").update(ADMIN_PASSWORD).digest("hex"));

/* ---------- helpers ---------- */
const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = (n = 10) => Array.from(crypto.randomBytes(n), (b) => ALNUM[b % 36]).join("");
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookie(name, value, { maxAge, httpOnly = true } = {}) {
  return `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax; Max-Age=${maxAge}` +
    (httpOnly ? "; HttpOnly" : "") + (COOKIE_SECURE ? "; Secure" : "");
}
const isAdmin = (req) => safeEqual(parseCookies(req).admin || "", ADMIN_TOKEN);
const requireAdmin = (req) => {
  if (isAdmin(req)) return;
  // Log why (never the cookie value) so "signed in but rejected" can be diagnosed.
  const sent = parseCookies(req).admin;
  console.warn(`401 ${req.method} ${req.url} admin cookie: ${sent ? "present but does not match" : "not sent"}; host=${req.headers.host}`);
  throw new HttpError(401, "Organizer sign-in required.");
};
const clientIp = (req) =>
  (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";

const KIOSK_MIN_GAP_MS = 1500;
const lastKioskVote = new Map();
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  if (++b.n > max) throw new HttpError(429, "Too many requests. Try again in a moment.");
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
  for (const [k, t] of lastKioskVote) if (now - t > 60_000) lastKioskVote.delete(k);
}, 60_000).unref();

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Cache-Control": "no-store", ...headers });
  res.end(body);
}
const sendJson = (res, status, obj, headers = {}) =>
  send(res, status, JSON.stringify(obj), { "Content-Type": "application/json; charset=utf-8", ...headers });

async function readJson(req, limit) {
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) throw new HttpError(415, "Expected JSON.");
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "Request too large.");
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(400, "Invalid JSON."); }
}

/* ---------- live results (hidden until reveal) ---------- */
function liveData(pollId) {
  const poll = q.poll.get(pollId);
  if (!poll) return null;
  const items = q.items.all(pollId);
  const counts = Object.fromEntries(q.counts.all(pollId).map((r) => [r.item_id, r.c]));
  const ranked = items.map((it, i) => ({ it, i, v: counts[it.id] || 0 })).sort((a, b) => b.v - a.v || a.i - b.i);
  const revealed = !!poll.revealed && poll.status === "closed";
  return {
    id: poll.id, title: poll.title, status: poll.status, revealed,
    total: ranked.reduce((s, r) => s + r.v, 0),
    // Until the reveal the server sends only counts, never which item holds a position.
    tiles: ranked.map((r, k) => ({ rank: k + 1, votes: r.v, ...(revealed ? { id: r.it.id, name: r.it.name } : {}) })),
  };
}
const streams = new Map();
const pending = new Set();
function notify(pollId) {
  if (pending.has(pollId)) return;
  pending.add(pollId);
  setTimeout(() => {
    pending.delete(pollId);
    const subs = streams.get(pollId);
    if (!subs || !subs.size) return;
    const data = liveData(pollId);
    const msg = data ? `data: ${JSON.stringify(data)}\n\n` : "event: gone\ndata: {}\n\n";
    for (const r of subs) r.write(msg);
  }, 150);
}
setInterval(() => { for (const subs of streams.values()) for (const r of subs) r.write(": ping\n\n"); }, 25_000).unref();

/* ---------- api ---------- */
function validateImage(dataUrl) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) throw new HttpError(400, "Each picture must be a JPEG.");
  const buf = Buffer.from(m[1], "base64");
  if (buf.length > MAX_IMAGE_BYTES) throw new HttpError(413, "A picture is too large.");
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw new HttpError(400, "A picture is not a valid JPEG.");
  return buf;
}

async function api(req, res, url) {
  const { pathname } = url, method = req.method;
  let m;

  if (pathname === "/api/me" && method === "GET") return sendJson(res, 200, { admin: isAdmin(req) });

  if (pathname === "/api/admin/login" && method === "POST") {
    rateLimit("login:" + clientIp(req), 8, 60_000);
    const body = await readJson(req, 4096);
    const given = crypto.createHash("sha256").update(String(body.password || "")).digest("hex");
    const want = crypto.createHash("sha256").update(ADMIN_PASSWORD).digest("hex");
    if (!safeEqual(given, want)) throw new HttpError(401, "Wrong password.");
    return sendJson(res, 200, { admin: true }, { "Set-Cookie": cookie("admin", ADMIN_TOKEN, { maxAge: 60 * 60 * 24 * 14 }) });
  }
  if (pathname === "/api/admin/logout" && method === "POST")
    return sendJson(res, 200, { admin: false }, { "Set-Cookie": cookie("admin", "", { maxAge: 0 }) });

  if (pathname === "/api/polls" && method === "GET") {
    requireAdmin(req);
    return sendJson(res, 200, { polls: q.polls.all().map((p) => ({ ...p, revealed: !!p.revealed, kiosk: !!p.kiosk })) });
  }
  if (pathname === "/api/polls" && method === "POST") {
    requireAdmin(req);
    const body = await readJson(req, 8 * 1024 * 1024);
    const title = String(body.title || "").trim();
    const items = Array.isArray(body.items) ? body.items : [];
    if (!title || title.length > 80) throw new HttpError(400, "Title is required (80 characters max).");
    if (items.length < 2 || items.length > MAX_ITEMS) throw new HttpError(400, `A poll needs 2 to ${MAX_ITEMS} items.`);
    const rows = items.map((it) => {
      const name = String(it.name || "").trim();
      if (!name || name.length > 60) throw new HttpError(400, "Every item needs a name (60 characters max).");
      return { name, img: validateImage(it.image) };
    });
    const id = newId();
    db.exec("BEGIN");
    try {
      q.insertPoll.run(id, title, body.kiosk ? 1 : 0, Date.now());
      rows.forEach((r, i) => q.insertItem.run(newId(12), id, r.name, i, r.img));
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    return sendJson(res, 201, { id });
  }

  if ((m = /^\/api\/polls\/([a-z0-9]+)$/.exec(pathname))) {
    const poll = q.poll.get(m[1]);
    if (!poll) throw new HttpError(404, "Poll not found.");
    if (method === "GET") {
      const vid = parseCookies(req).vid;
      // Shared-device polls never remember who voted: every visit starts a fresh ballot.
      const mine = vid && !poll.kiosk ? q.myVote.get(poll.id, vid)?.item_id || null : null;
      return sendJson(res, 200, { id: poll.id, title: poll.title, status: poll.status, kiosk: !!poll.kiosk, items: q.items.all(poll.id), myVote: mine });
    }
    if (method === "PATCH") {
      requireAdmin(req);
      const body = await readJson(req, 4096);
      if (body.status !== undefined && !["open", "closed"].includes(body.status)) throw new HttpError(400, "Bad status.");
      const status = body.status ?? poll.status;
      if (body.revealed === true && status !== "closed") throw new HttpError(409, "Close voting before revealing the results.");
      if (body.status !== undefined) q.setStatus.run(status, poll.id);
      // Reopening voting covers the results again so they can never be shown while votes are still coming in.
      if (body.revealed !== undefined || status === "open") q.setRevealed.run(status === "open" ? 0 : (body.revealed ? 1 : 0), poll.id);
      if (body.kiosk !== undefined) q.setKiosk.run(body.kiosk ? 1 : 0, poll.id);
      notify(poll.id);
      return sendJson(res, 200, { ok: true });
    }
    if (method === "DELETE") {
      requireAdmin(req);
      q.deletePoll.run(poll.id);
      notify(poll.id);
      return sendJson(res, 200, { ok: true });
    }
  }

  if ((m = /^\/api\/polls\/([a-z0-9]+)\/vote$/.exec(pathname)) && method === "POST") {
    // Many people share one public IP on a venue's Wi-Fi, so the per-IP cap is only a flood guard.
    // The tighter limit is per voter cookie.
    rateLimit("vote:" + clientIp(req), 3000, 60_000);
    const poll = q.poll.get(m[1]);
    if (!poll) throw new HttpError(404, "Poll not found.");
    if (poll.status !== "open") throw new HttpError(409, "Voting is closed.");
    const body = await readJson(req, 1024);
    if (!q.itemInPoll.get(String(body.itemId || ""), poll.id)) throw new HttpError(400, "Unknown item.");
    let vid = parseCookies(req).vid;
    const headers = {};
    if (/^[a-f0-9]{48}$/.test(vid || "")) rateLimit("vid:" + vid, poll.kiosk ? 40 : 20, 60_000);
    else {
      vid = crypto.randomBytes(24).toString("hex");
      headers["Set-Cookie"] = cookie("vid", vid, { maxAge: 60 * 60 * 24 * 365 });
    }
    let voterId = vid;
    if (poll.kiosk) {
      // Shared device: each submission is a different person, so it always counts as a new vote.
      // A short pause between submissions slows down scripted ballot stuffing.
      const last = lastKioskVote.get(vid) || 0;
      if (Date.now() - last < KIOSK_MIN_GAP_MS) throw new HttpError(429, "Please wait a moment before the next vote.");
      lastKioskVote.set(vid, Date.now());
      voterId = "k" + crypto.randomBytes(12).toString("hex");
    }
    q.upsertVote.run(poll.id, voterId, body.itemId, Date.now());
    notify(poll.id);
    return sendJson(res, 200, { ok: true }, headers);
  }

  if ((m = /^\/api\/polls\/([a-z0-9]+)\/live$/.exec(pathname)) && method === "GET") {
    const data = liveData(m[1]);
    if (!data) throw new HttpError(404, "Poll not found.");
    return sendJson(res, 200, data);
  }
  if ((m = /^\/api\/polls\/([a-z0-9]+)\/stream$/.exec(pathname)) && method === "GET") {
    if (!q.poll.get(m[1])) throw new HttpError(404, "Poll not found.");
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive", "X-Accel-Buffering": "no",
    });
    res.write("retry: 2000\n\n");
    res.write(`data: ${JSON.stringify(liveData(m[1]))}\n\n`);
    if (!streams.has(m[1])) streams.set(m[1], new Set());
    streams.get(m[1]).add(res);
    req.on("close", () => streams.get(m[1])?.delete(res));
    return;
  }

  if ((m = /^\/api\/items\/([a-z0-9]+)\/img$/.exec(pathname)) && method === "GET") {
    const row = q.itemImg.get(m[1]);
    if (!row) throw new HttpError(404, "Not found.");
    return send(res, 200, Buffer.from(row.img), { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable" });
  }
  throw new HttpError(404, "Not found.");
}

/* ---------- static files ---------- */
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
function serveStatic(res, pathname) {
  const spa = pathname === "/" || /^\/(v|live)\/[a-z0-9]+$/.test(pathname);
  const rel = spa ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile())
    return send(res, 404, "Not found", { "Content-Type": "text/plain" });
  send(res, 200, fs.readFileSync(file), {
    "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
    "Cache-Control": spa ? "no-cache" : "public, max-age=300",
  });
}

const SECURITY = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
  try {
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed.");
    serveStatic(res, url.pathname);
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
    console.error(e);
    sendJson(res, 500, { error: "Something went wrong." });
  }
});
server.listen(PORT, HOST, () => console.log(`VoteVeil listening on http://${HOST}:${PORT}  (data: ${DATA_DIR})`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { server.close(); db.close(); process.exit(0); });
