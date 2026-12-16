"use strict";
const MAX_ITEMS = 10;
const $app = document.getElementById("app");
let thanksTimer = null, spotlightTimer = null, lastRevealed = null, liveLatest = null;
let me = { admin: false }, route = { view: "home" }, draft = null, es = null, voteSel, tiles = [], flash = "", gen = 0;

/* ---------- helpers ---------- */
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat()) { if (c == null || c === false) continue; e.append(c.nodeType ? c : document.createTextNode(String(c))); }
  return e;
}
const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
const imgUrl = (id) => "/api/items/" + id + "/img";
const linkFor = (kind, id) => location.origin + "/" + kind + "/" + id;
function toast(msg) { const t = h("div", { class: "toast" }, msg); document.body.append(t); setTimeout(() => t.remove(), 2200); }

async function api(method, url, body) {
  const r = await fetch(url, {
    method, credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const e = new Error((data && data.error) || "Request failed (" + r.status + ")"); e.status = r.status;
    // A rejected session (password changed, cookie expired): go back to the sign-in screen.
    if (r.status === 401 && !url.startsWith("/api/admin/login") && me.admin) {
      me = { admin: false }; draft = null;
      renderLogin("Your session ended. Please sign in again.");
    }
    throw e;
  }
  return data;
}

function fileToThumb(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = () => {
      const S = 420, c = document.createElement("canvas"); c.width = c.height = S;
      const m = Math.min(im.width, im.height);
      c.getContext("2d").drawImage(im, (im.width - m) / 2, (im.height - m) / 2, m, m, 0, 0, S, S);
      URL.revokeObjectURL(url); res(c.toDataURL("image/jpeg", 0.8));
    };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error("Could not read that image.")); };
    im.src = url;
  });
}

/* ---------- routing ---------- */
function parsePath() {
  const m = /^\/(v|live)\/([a-z0-9]+)$/.exec(location.pathname);
  return m ? { view: m[1] === "v" ? "vote" : "live", pid: m[2] } : { view: "home" };
}
function go(url) { history.pushState(null, "", url); start(); }
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest("a[data-nav]");
  if (a && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) { e.preventDefault(); go(a.getAttribute("href")); }
});
window.addEventListener("popstate", start);

async function start() {
  const my = ++gen;
  if (es) { es.close(); es = null; }
  clearTimeout(thanksTimer); clearTimeout(spotlightTimer); closeSpotlight(); lastRevealed = null;
  draft = null; voteSel = undefined;
  route = parsePath();
  document.body.classList.toggle("live", route.view === "live");
  try { me = await api("GET", "/api/me"); } catch { me = { admin: false }; }
  if (my !== gen) return;
  try {
    if (route.view === "vote") await renderVote();
    else if (route.view === "live") await renderLive();
    else await renderHome();
  } catch (e) {
    if (my === gen) $app.replaceChildren(shell(h("div", { class: "notice" }, e.status === 404 ? "This poll was not found. It may have been removed." : e.message)));
  }
}

/* ---------- shell ---------- */
function shell(...kids) {
  const actions = [];
  if (route.view === "home" && me.admin && !draft) {
    actions.push(h("button", { class: "btn primary", onclick: startDraft }, "+ New poll"));
    actions.push(h("button", { class: "btn", onclick: async () => { await api("POST", "/api/admin/logout"); me = { admin: false }; renderHome(); } }, "Sign out"));
  }
  return h("div", {},
    h("div", { class: "top" },
      h("a", { class: "brand", href: "/", "data-nav": true }, h("i"), "VoteVeil"),
      h("div", { class: "row" }, actions)),
    ...kids);
}

/* ---------- home / organizer ---------- */
async function renderHome() {
  if (!me.admin) return renderLogin();
  const { polls } = await api("GET", "/api/polls");
  const body = h("div", { class: "polls" }, polls.map(pollCard));
  if (!polls.length) body.append(h("div", { class: "empty" }, "No polls yet. Create one with “New poll”: add up to 10 items, each with a picture and a name."));
  const kids = [h("h1", {}, "Your polls"), h("p", { class: "sub" }, "Create a poll, share the voting link, and put the live results on a big screen.")];
  if (flash) { kids.push(h("div", { class: "done" }, flash)); flash = ""; }
  $app.replaceChildren(shell(...kids, body));
}
function renderLogin(message) {
  const err = h("div", { class: "err" }, message || "");
  const pw = h("input", { class: "t", type: "password", autocomplete: "current-password", placeholder: "Organizer password", required: true });
  const form = h("form", { class: "card", style: "max-width:420px", onsubmit: async (e) => {
    e.preventDefault(); err.textContent = "";
    try { await api("POST", "/api/admin/login", { password: pw.value }); me = { admin: true }; renderHome(); }
    catch (x) { err.textContent = x.message; }
  } }, h("label", { class: "f" }, "Organizer sign-in"), pw, err,
    h("div", { class: "row", style: "margin-top:14px" }, h("button", { class: "btn primary", type: "submit" }, "Sign in")));
  $app.replaceChildren(shell(h("h1", {}, "VoteVeil"),
    h("p", { class: "sub" }, "Voting happens through a poll link the organizer shares. Organizers sign in here to manage polls."), form));
  pw.focus();
}
function linkRow(label, url) {
  const inp = h("input", { readonly: true, value: url, onclick: (e) => e.target.select() });
  const btn = h("button", { class: "btn sm", onclick: async () => {
    try { await navigator.clipboard.writeText(url); btn.textContent = "Copied"; setTimeout(() => (btn.textContent = "Copy"), 1500); }
    catch { inp.select(); btn.textContent = "Press Ctrl+C"; }
  } }, "Copy");
  return h("div", { class: "link" }, h("label", {}, label), inp, btn);
}
function pollCard(p) {
  const open = p.status === "open";
  const card = h("div", { class: "card poll" },
    h("div", { class: "head" },
      h("div", {}, h("h3", {}, p.title),
        h("div", { style: "margin-top:6px" },
          h("span", { class: "chip " + (open ? "green" : "gray") }, open ? "Voting open" : "Voting closed"),
          p.revealed ? h("span", { class: "chip gold" }, "Revealed") : null,
          p.kiosk ? h("span", { class: "chip" }, "Shared device") : null,
          h("span", { class: "chip" }, plural(p.itemCount, "item") + " · " + plural(p.total, "vote")))),
      h("div", { class: "row" },
        h("a", { class: "btn primary sm", href: "/v/" + p.id, "data-nav": true, style: "text-decoration:none" }, "Vote page"),
        h("a", { class: "btn sm", href: "/live/" + p.id, "data-nav": true, style: "text-decoration:none" }, "Live results"))),
    h("div", { class: "links" }, linkRow("Voting link", linkFor("v", p.id)), linkRow("Live results", linkFor("live", p.id))));
  let armed = false;
  const del = h("button", { class: "btn sm danger", onclick: async () => {
    if (!armed) { armed = true; del.textContent = "Click again to delete"; setTimeout(() => { armed = false; del.textContent = "Delete"; }, 3000); return; }
    try { await api("DELETE", "/api/polls/" + p.id); renderHome(); } catch (e) { toast(e.message); }
  } }, "Delete");
  card.append(h("div", { class: "row" },
    h("button", { class: "btn sm", onclick: async () => { try { await api("PATCH", "/api/polls/" + p.id, { status: open ? "closed" : "open" }); renderHome(); } catch (e) { toast(e.message); } } }, open ? "Close voting" : "Reopen voting"),
    h("button", { class: "btn sm", title: "On: several people can vote on one device, and each submission counts as a new vote. Off: one vote per browser.",
      onclick: async () => { try { await api("PATCH", "/api/polls/" + p.id, { kiosk: !p.kiosk }); renderHome(); } catch (e) { toast(e.message); } } },
      "Shared-device mode: " + (p.kiosk ? "On" : "Off")),
    del));
  return card;
}

/* --- create --- */
function startDraft() {
  draft = { title: "", kiosk: true, items: [{ name: "", img: "" }, { name: "", img: "" }, { name: "", img: "" }] };
  renderDraft();
}
function renderDraft() {
  const list = h("div", { class: "items" });
  const addBtn = h("button", { class: "btn", onclick: () => { if (draft.items.length < MAX_ITEMS) { draft.items.push({ name: "", img: "" }); drawItems(); } } }, "+ Add item");
  const err = h("div", { class: "err" });
  function drawItems() {
    list.replaceChildren(...draft.items.map((it, i) => {
      const pick = h("label", { class: "pick" + (it.img ? " has" : "") }, it.img ? null : h("span", {}, "Add picture"),
        h("input", { type: "file", accept: "image/*", onchange: async (e) => {
          const f = e.target.files[0]; if (!f) return;
          try { it.img = await fileToThumb(f); drawItems(); } catch (x) { err.textContent = x.message; }
        } }));
      if (it.img) pick.style.backgroundImage = "url(" + it.img + ")";
      return h("div", { class: "irow" }, h("span", { class: "n" }, i + 1), pick,
        h("input", { class: "t", placeholder: "Name", maxlength: "60", value: it.name, oninput: (e) => { it.name = e.target.value; } }),
        draft.items.length > 2 ? h("button", { class: "btn sm", title: "Remove", onclick: () => { draft.items.splice(i, 1); drawItems(); } }, "✕") : null);
    }));
    addBtn.disabled = draft.items.length >= MAX_ITEMS;
    addBtn.textContent = draft.items.length >= MAX_ITEMS ? "10 items max" : "+ Add item";
  }
  drawItems();
  const create = h("button", { class: "btn primary", onclick: async () => {
    err.textContent = "";
    const title = draft.title.trim();
    if (!title) return (err.textContent = "Give the poll a title.");
    if (draft.items.some((i) => !i.img || !i.name.trim())) return (err.textContent = "Every item needs a picture and a name.");
    create.disabled = true; create.textContent = "Creating…";
    try {
      await api("POST", "/api/polls", { title, kiosk: draft.kiosk, items: draft.items.map((i) => ({ name: i.name.trim(), image: i.img })) });
      flash = "Poll created. Copy the voting link below to share it."; draft = null; renderHome();
    } catch (e) { create.disabled = false; create.textContent = "Create poll"; err.textContent = e.message; }
  } }, "Create poll");
  $app.replaceChildren(shell(
    h("h1", {}, "New poll"), h("p", { class: "sub" }, "2 to 10 items. Each needs a picture and a name."),
    h("div", { class: "card" },
      h("label", { class: "f" }, "Poll title"),
      h("input", { class: "t", placeholder: "e.g. Best parol design", maxlength: "80", value: draft.title, oninput: (e) => { draft.title = e.target.value; } }),
      h("div", { style: "height:18px" }), h("label", { class: "f" }, "Items"), list, addBtn,
      h("label", { class: "opt" },
        h("input", { type: "checkbox", checked: draft.kiosk, onchange: (e) => { draft.kiosk = e.target.checked; } }),
        h("span", {}, h("b", {}, "Shared-device mode"), h("br"), "Several people can vote on the same phone or tablet. Each submission counts as a new vote, and the ballot resets for the next person. Turn off for one vote per browser.")),
      err,
      h("div", { class: "row", style: "margin-top:18px" }, create, h("button", { class: "btn", onclick: () => { draft = null; renderHome(); } }, "Cancel")))));
}

/* ---------- vote ---------- */
async function renderVote() {
  const d = await api("GET", "/api/polls/" + route.pid);
  drawVote(d);
}
// Shared-device mode: thank the voter, then hand the device to the next person with a fresh ballot.
function showThanks(d) {
  let left = 6;
  const next = () => { clearTimeout(thanksTimer); voteSel = null; drawVote(d); window.scrollTo(0, 0); };
  const note = h("p", { class: "sub" });
  const tick = () => {
    note.textContent = "Next voter in " + left + "…";
    if (left-- <= 0) return next();
    thanksTimer = setTimeout(tick, 1000);
  };
  $app.replaceChildren(shell(h("div", { class: "thanks" },
    h("div", { class: "bigcheck" }, "✓"), h("h1", {}, "Thank you!"),
    h("p", { class: "sub" }, "Your vote for " + d.title + " is in."), note,
    h("button", { class: "btn primary", onclick: next }, "Next voter"))));
  tick();
}
function drawVote(d) {
  const open = d.status === "open";
  if (voteSel === undefined) voteSel = d.myVote;
  const msg = h("div");
  const grid = h("div", { class: "vgrid" }, d.items.map((it) => h("button", {
    class: "vcard" + (voteSel === it.id ? " sel" : ""), disabled: !open,
    onclick: () => { voteSel = it.id; drawVote(d); },
  }, h("img", { src: imgUrl(it.id), alt: "" }), h("div", { class: "nm" }, it.name), h("span", { class: "ck" }, "✓"))));
  const submit = h("button", { class: "btn primary", disabled: !open || !voteSel || voteSel === d.myVote, onclick: async () => {
    submit.disabled = true; submit.textContent = "Sending…";
    try {
      await api("POST", "/api/polls/" + d.id + "/vote", { itemId: voteSel });
      if (d.kiosk) return showThanks(d);
      d.myVote = voteSel; toast("Vote recorded");
    } catch (e) { msg.replaceChildren(h("div", { class: "notice warn" }, e.message)); }
    drawVote(d);
  } }, d.myVote ? "Change my vote" : "Submit vote");
  $app.replaceChildren(shell(
    h("h1", {}, d.title), h("p", { class: "sub" }, open ? "Pick one, then submit your vote." : "Voting is closed for this poll."),
    d.myVote ? h("div", { class: "done" }, "Your vote is in. " + (open ? "You can change it until voting closes." : "Thanks for voting.")) : null,
    grid, h("div", { class: "row" }, submit), msg));
}

/* ---------- live results ---------- */
async function renderLive() {
  const first = await api("GET", "/api/polls/" + route.pid + "/live");
  let built = "";
  const apply = (p) => {
    const key = p.id + ":" + p.tiles.length;
    if (built !== key || !document.getElementById("board")) { buildLive(p); built = key; }
    patchLive(p);
  };
  apply(first);
  const my = gen;
  es = new EventSource("/api/polls/" + route.pid + "/stream");
  es.onmessage = (ev) => { if (my === gen) apply(JSON.parse(ev.data)); };
  es.addEventListener("gone", () => { if (my === gen) $app.replaceChildren(shell(h("div", { class: "notice" }, "This poll was removed."))); });
  es.onerror = () => { const f = document.getElementById("lf"); if (f) f.dataset.offline = "1"; };
  es.onopen = () => { const f = document.getElementById("lf"); if (f) delete f.dataset.offline; };
}
function buildLive(p) {
  const n = p.tiles.length;
  const board = h("div", { class: "board" + (p.revealed ? " noanim" : ""), id: "board" });
  tiles = [];
  for (let i = 0; i < n; i++) {
    const t = h("div", { class: "tile " + (i < 3 ? "big" : "small") + " r" + (i + 1) },
      h("div", { class: "inner" },
        h("div", { class: "face front" }, h("div", { class: "q" }, "?"), h("div", { class: "rank" }), h("div", { class: "meta" }, h("div", { class: "cnt" }), h("div", { class: "bar" }, h("i")))),
        h("div", { class: "face back" }, h("img", { alt: "" }), h("span", { class: "badge" }), h("div", { class: "cap" }, h("span", { class: "name" }), h("span", { class: "c" })))));
    tiles.push(t); board.append(t);
  }
  $app.replaceChildren(shell(
    h("div", { class: "livehead" }, h("div", {}, h("div", { class: "livedot" }, "LIVE"), h("h1", { style: "margin-top:6px" }, p.title)),
      h("div", { class: "headright" }, h("div", { class: "total", id: "total" }), qrBox(p))),
    board, h("div", { class: "ctrl", id: "ctrl" }), h("div", { class: "foot", id: "lf" })));
  if (p.revealed) requestAnimationFrame(() => requestAnimationFrame(() => board.classList.remove("noanim")));
}
/* ---------- winner spotlight + confetti ---------- */
let spotlight = null;
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSpotlight(); });

function closeSpotlight() {
  if (!spotlight) return;
  spotlight.stop(); spotlight.el.remove(); spotlight = null;
}
function showSpotlight(p, fromTile) {
  closeSpotlight();
  const top = p.tiles[0];
  if (!top || !top.id || top.votes < 1) return;           // nothing to celebrate without votes
  const winners = p.tiles.filter((t) => t.id && t.votes === top.votes);
  const tie = winners.length > 1;
  const panel = h("div", { class: "wpanel" + (tie ? " tie" : "") },
    h("div", { class: "wbadge" }, tie ? "IT'S A TIE!" : "\u2605 WINNER \u2605"),
    h("div", { class: "wrow" }, winners.map((w) => h("div", { class: "wcard" },
      h("img", { src: imgUrl(w.id), alt: "" }), h("div", { class: "wname" }, w.name), h("div", { class: "wvotes" }, plural(w.votes, "vote"))))),
    h("div", { class: "whint" }, "Click anywhere to continue"));
  const over = h("div", { class: "winover", role: "dialog", "aria-label": "Winner", onclick: closeSpotlight }, panel);
  document.body.append(over);
  // glide from the #1 tile to the center of the screen
  if (!tie && fromTile && !reducedMotion()) {
    const a = fromTile.getBoundingClientRect(), b = panel.getBoundingClientRect();
    const dx = a.left + a.width / 2 - (b.left + b.width / 2), dy = a.top + a.height / 2 - (b.top + b.height / 2);
    const sc = Math.min(a.width / b.width, 1);
    panel.style.transition = "none";
    panel.style.transform = "translate(" + dx + "px," + dy + "px) scale(" + sc + ")";
    panel.style.opacity = "0.2";
    void panel.offsetWidth;
    panel.style.transition = "transform .9s cubic-bezier(.2,.8,.2,1), opacity .5s";
    panel.style.transform = ""; panel.style.opacity = "1";
  } else panel.classList.add("pop");
  spotlight = { el: over, stop: startConfetti() };
}

function startConfetti() {
  if (reducedMotion()) return () => {};
  const cv = h("canvas", { class: "confetti", "aria-hidden": "true" });
  document.body.append(cv);
  const ctx = cv.getContext("2d"), dpr = Math.min(window.devicePixelRatio || 1, 2);
  let W = 0, H = 0, raf = 0, stopped = false;
  const size = () => { W = innerWidth; H = innerHeight; cv.width = W * dpr; cv.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
  size(); window.addEventListener("resize", size);
  const colors = ["#ffffff", "#dbeaff", "#8ec1ff", "#4a90e8", "#1d5fd0", "#f6d27a", "#e6465a"];
  const rand = (a, b) => a + Math.random() * (b - a);
  const parts = [];
  const add = (x, y, vx, vy) => parts.push({ x, y, vx, vy, w: rand(7, 13), h: rand(4, 8), rot: rand(0, 6.3), vr: rand(-0.25, 0.25), tilt: rand(0, 6.3), vt: rand(0.08, 0.22), c: colors[(Math.random() * colors.length) | 0] });
  const cannon = (fromLeft) => { for (let i = 0; i < 90; i++) {
    const deg = fromLeft ? rand(-80, -45) : rand(-135, -100), a = deg * Math.PI / 180, v = rand(14, 30);
    add(fromLeft ? -10 : W + 10, H + 10, Math.cos(a) * v, Math.sin(a) * v); } };
  const t0 = performance.now(); let shot2 = false;
  cannon(true); cannon(false);
  function frame(now) {
    if (stopped) return;
    const t = now - t0;
    if (!shot2 && t > 1300) { shot2 = true; cannon(true); cannon(false); }
    if (t < 6000) for (let i = 0; i < 3; i++) add(rand(0, W), -12, rand(-1.5, 1.5), rand(1.5, 4.5));   // a gentle rain from the top
    ctx.clearRect(0, 0, W, H);
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.vy += 0.42; p.vx *= 0.985; p.vy *= 0.985; p.x += p.vx + Math.sin(p.tilt) * 0.8; p.y += p.vy; p.rot += p.vr; p.tilt += p.vt;
      if (p.y > H + 30) { parts.splice(i, 1); continue; }
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.scale(1, Math.cos(p.tilt));
      ctx.fillStyle = p.c; ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore();
    }
    if (t < 6000 || parts.length) raf = requestAnimationFrame(frame); else stop();
  }
  function stop() { stopped = true; cancelAnimationFrame(raf); window.removeEventListener("resize", size); cv.remove(); }
  raf = requestAnimationFrame(frame);
  return stop;
}

// "Scan to vote" box: small in the header, click to enlarge for the room. Hidden once voting ends.
function qrBox(p) {
  const url = linkFor("v", p.id);
  let svg;
  try { svg = qrSvg(url); } catch { return h("span", { id: "qrbox" }); }
  const box = h("button", { class: "qrbox", id: "qrbox", title: "Click to enlarge", onclick: () => {
    const big = qrSvg(url); big.classList.add("qrbig");
    const over = h("div", { class: "qrover", role: "dialog", "aria-label": "Scan to vote", onclick: () => over.remove() },
      h("div", { class: "qrpanel" }, h("div", { class: "qrtitle" }, "Scan to vote"), big, h("div", { class: "qrurl" }, url)));
    document.body.append(over);
  } }, svg, h("div", { class: "qrcap" }, "Scan to vote"));
  return box;
}
function patchLive(p) {
  liveLatest = p;
  const justRevealed = p.revealed && lastRevealed === false;
  lastRevealed = p.revealed;
  if (!p.revealed) { clearTimeout(spotlightTimer); closeSpotlight(); }
  if (justRevealed) {
    // wait for the last tile (#1) to finish flipping, then bring the winner to the center
    clearTimeout(spotlightTimer);
    spotlightTimer = setTimeout(() => showSpotlight(liveLatest, tiles[0]), ((p.tiles.length - 1) * 0.6 + 0.9 + 0.8) * 1000);
  }
  const qb = document.getElementById("qrbox");
  if (qb) qb.style.display = p.status === "open" && !p.revealed ? "" : "none";
  if (p.status !== "open" || p.revealed) document.querySelector(".qrover")?.remove();
  const n = p.tiles.length, max = Math.max(1, ...p.tiles.map((t) => t.votes));
  document.getElementById("total").replaceChildren(h("b", {}, p.total), plural(p.total, "vote").replace(/^\d+ /, "") + " so far");
  tiles.forEach((el, i) => {
    const d = p.tiles[i], cnt = el.querySelector(".cnt"), txt = plural(d.votes, "vote");
    el.querySelector(".rank").textContent = "#" + (i + 1);
    if (cnt.textContent !== txt) { if (cnt.textContent) { el.classList.remove("bump"); void el.offsetWidth; el.classList.add("bump"); } cnt.textContent = txt; }
    el.querySelector(".bar i").style.width = (d.votes / max * 100) + "%";
    const back = el.querySelector(".back");
    if (p.revealed && d.id) {
      back.querySelector("img").src = imgUrl(d.id);
      back.querySelector(".name").textContent = d.name;
      back.querySelector(".c").textContent = txt;
      back.querySelector(".badge").textContent = "#" + (i + 1);
    } else {
      back.querySelector("img").removeAttribute("src");
      for (const s of [".name", ".c", ".badge"]) back.querySelector(s).textContent = "";
    }
    const inner = el.querySelector(".inner");
    if (p.revealed && !el.classList.contains("flipped")) { inner.style.transitionDelay = (n - 1 - i) * 0.6 + "s"; el.classList.add("flipped"); }
    else if (!p.revealed && el.classList.contains("flipped")) { inner.style.transitionDelay = "0s"; el.classList.remove("flipped"); }
  });
  const ctrl = document.getElementById("ctrl");
  ctrl.replaceChildren();
  if (me.admin) {
    const patch = (b) => api("PATCH", "/api/polls/" + p.id, b).catch((e) => toast(e.message));
    const open = p.status === "open";
    if (p.revealed) ctrl.append(
      h("button", { class: "btn gold", onclick: () => showSpotlight(liveLatest || p, tiles[0]) }, "Show winner"),
      h("button", { class: "btn", onclick: () => patch({ revealed: false }) }, "Hide again"));
    else ctrl.append(
      h("button", { class: "btn gold", disabled: open, title: open ? "Close voting first" : "", onclick: () => patch({ revealed: true }) }, "Reveal results"),
      h("button", { class: "btn", onclick: () => patch({ status: open ? "closed" : "open" }) }, open ? "Close voting" : "Reopen voting"));
  }
  document.getElementById("lf").textContent = p.revealed ? "Final results"
    : p.status === "open" ? "Voting is open. Close voting to enable the reveal." : "Voting is closed. Ready to reveal.";
}

start();
