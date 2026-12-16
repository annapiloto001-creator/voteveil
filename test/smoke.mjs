// End-to-end smoke test: starts the server on a temp database and exercises the API.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(path.join(tmpdir(), "vote-"));
const port = 3100 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["server.js"], {
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dir, ADMIN_PASSWORD: "test-password-123" },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((r) => child.stdout.on("data", (d) => String(d).includes("listening") && r()));

// smallest valid-looking JPEG (magic bytes are what the server checks)
const jpeg = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString("base64");
const j = (method, url, body, cookie) => fetch(base + url, {
  method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];

try {
  assert.equal((await j("POST", "/api/polls", { title: "x", items: [] })).status, 401, "creating a poll needs sign-in");
  assert.equal((await j("POST", "/api/admin/login", { password: "nope" })).status, 401);
  const login = await j("POST", "/api/admin/login", { password: "test-password-123" });
  assert.equal(login.status, 200);
  const admin = cookieOf(login);

  assert.equal((await j("POST", "/api/polls", { title: "bad", items: [{ name: "a", image: jpeg }] }, admin)).status, 400, "needs 2+ items");
  assert.equal((await j("POST", "/api/polls", { title: "bad", items: [{ name: "a", image: "data:image/png;base64,AAAA" }, { name: "b", image: jpeg }] }, admin)).status, 400, "jpeg only");
  const created = await j("POST", "/api/polls", { title: "Best parol", items: ["Star", "Moon", "Sun"].map((name) => ({ name, image: jpeg })) }, admin);
  assert.equal(created.status, 201);
  const { id } = await created.json();

  const poll = await (await j("GET", `/api/polls/${id}`)).json();
  assert.equal(poll.items.length, 3);
  const [star, moon] = poll.items;

  // two different voters pick Moon, a third picks Star; the first changes nothing but re-votes
  const v1 = await j("POST", `/api/polls/${id}/vote`, { itemId: moon.id });
  assert.equal(v1.status, 200);
  const c1 = cookieOf(v1);
  await j("POST", `/api/polls/${id}/vote`, { itemId: moon.id }, c1);
  await j("POST", `/api/polls/${id}/vote`, { itemId: moon.id });
  await j("POST", `/api/polls/${id}/vote`, { itemId: star.id });
  assert.equal((await j("POST", `/api/polls/${id}/vote`, { itemId: "unknown" })).status, 400);

  let live = await (await j("GET", `/api/polls/${id}/live`)).json();
  assert.equal(live.total, 3, "one vote per browser");
  assert.deepEqual(live.tiles.map((t) => t.votes), [2, 1, 0]);
  assert.ok(live.tiles.every((t) => !("name" in t) && !("id" in t)), "items hidden before reveal");
  assert.equal(JSON.stringify(live).includes("Moon"), false);

  // changing a vote moves it instead of adding one
  await j("POST", `/api/polls/${id}/vote`, { itemId: star.id }, c1);
  live = await (await j("GET", `/api/polls/${id}/live`)).json();
  assert.deepEqual(live.tiles.map((t) => t.votes), [2, 1, 0]);
  assert.equal((await (await j("GET", `/api/polls/${id}`, null, c1)).json()).myVote, star.id);

  // a crowd on one venue Wi-Fi shares an IP: 60 separate voters must all get through
  for (let i = 0; i < 60; i++) assert.equal((await j("POST", `/api/polls/${id}/vote`, { itemId: moon.id })).status, 200, "crowd voter " + i);
  // ...but one browser hammering the button is cut off
  const spam = [];
  for (let i = 0; i < 30; i++) spam.push((await j("POST", `/api/polls/${id}/vote`, { itemId: moon.id }, c1)).status);
  assert.ok(spam.includes(429), "per-cookie rate limit");
  // restore the counts the checks below expect (the crowd voted for Moon)
  live = await (await j("GET", `/api/polls/${id}/live`)).json();
  assert.equal(live.total, 63);

  assert.equal((await j("PATCH", `/api/polls/${id}`, { revealed: true })).status, 401, "reveal needs sign-in");
  assert.equal((await j("PATCH", `/api/polls/${id}`, { revealed: true }, admin)).status, 409, "cannot reveal while voting is open");
  assert.equal((await (await j("GET", `/api/polls/${id}/live`)).json()).tiles[0].name, undefined, "still hidden");
  assert.equal((await j("PATCH", `/api/polls/${id}`, { status: "closed" }, admin)).status, 200);
  assert.equal((await j("PATCH", `/api/polls/${id}`, { revealed: true }, admin)).status, 200);
  live = await (await j("GET", `/api/polls/${id}/live`)).json();
  assert.equal(live.tiles[0].name, "Moon");
  assert.equal((await j("GET", `/api/items/${live.tiles[0].id}/img`)).headers.get("content-type"), "image/jpeg");

  assert.equal((await j("PATCH", `/api/polls/${id}`, { status: "open" }, admin)).status, 200);
  assert.equal((await (await j("GET", `/api/polls/${id}/live`)).json()).revealed, false, "reopening hides results again");
  await j("PATCH", `/api/polls/${id}`, { status: "closed" }, admin);
  assert.equal((await j("POST", `/api/polls/${id}/vote`, { itemId: star.id })).status, 409, "closed polls reject votes");

  // shared-device (kiosk) poll: one browser, several people, every submission counts
  const kp = await (await j("POST", "/api/polls", { title: "Kiosk", kiosk: true, items: ["A", "B"].map((name) => ({ name, image: jpeg })) }, admin)).json();
  const kiosk = await (await j("GET", `/api/polls/${kp.id}`)).json();
  assert.equal(kiosk.kiosk, true);
  const [ka, kb] = kiosk.items;
  const first = await j("POST", `/api/polls/${kp.id}/vote`, { itemId: ka.id });
  assert.equal(first.status, 200);
  const kc = cookieOf(first);
  assert.equal((await j("POST", `/api/polls/${kp.id}/vote`, { itemId: kb.id }, kc)).status, 429, "rapid repeat is slowed");
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal((await j("POST", `/api/polls/${kp.id}/vote`, { itemId: kb.id }, kc)).status, 200);
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal((await j("POST", `/api/polls/${kp.id}/vote`, { itemId: kb.id }, kc)).status, 200);
  const klive = await (await j("GET", `/api/polls/${kp.id}/live`)).json();
  assert.equal(klive.total, 3, "same browser, three people, three votes");
  assert.deepEqual(klive.tiles.map((t) => t.votes), [2, 1]);
  assert.equal((await (await j("GET", `/api/polls/${kp.id}`, null, kc)).json()).myVote, null, "ballot starts fresh");
  assert.equal((await j("PATCH", `/api/polls/${kp.id}`, { kiosk: false }, admin)).status, 200);
  assert.equal((await (await j("GET", `/api/polls/${kp.id}`)).json()).kiosk, false, "mode can be switched off");

  assert.equal((await j("DELETE", `/api/polls/${id}`, null, admin)).status, 200);
  assert.equal((await j("GET", `/api/polls/${id}`)).status, 404);
  console.log("smoke test passed");
} finally {
  const exited = new Promise((r) => child.on("exit", r));
  child.kill();
  await exited;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
