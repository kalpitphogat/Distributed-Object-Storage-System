// Mini-S3 replication simulator. Mirrors the real code paths:
//   packages/hash-ring        SHA-1 ring positions, 150 virtual nodes, clockwise walk over distinct nodes
//   apps/api/.../chunk.service writeChunk (dedup, RF=3, W=2), readChunk (R=1 + SHA-256 verify + read repair)
//   apps/worker               anti-entropy (verify, mark stale, repair, re-replicate) and mark-and-sweep GC
const RF = 3;
const W = 2;
const VNODES = 150;
const NODE_COLORS = ["#3b82f6", "#14b8a6", "#f59e0b", "#ec4899", "#8b5cf6", "#64748b"];
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const pause = (ms) => (reduced ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));
const $ = (s) => document.querySelector(s);
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: false });

/* ------------------------------------------------------------------ hashing (same as the server) */
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function sha256Hex(bytes) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}
// hashToPosition: first 4 bytes of SHA-1(key) as a big-endian uint32.
async function position(key) {
  const d = new DataView(await crypto.subtle.digest("SHA-1", enc.encode(key)));
  return d.getUint32(0, false);
}

/* ------------------------------------------------------------------ the ring */
async function buildRing(nodes) {
  const entries = [];
  for (const n of nodes) {
    const ps = await Promise.all(Array.from({ length: VNODES }, (_, i) => position(`${n.url}:${i}`)));
    ps.forEach((p) => entries.push({ position: p, node: n.id }));
  }
  return entries.sort((a, b) => a.position - b.position);
}
function firstGTE(ring, target) {
  let lo = 0, hi = ring.length - 1, res = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (ring[mid].position >= target) { res = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return res;
}
// getReplicaNodes: walk clockwise from hash(key), collecting `count` distinct physical nodes.
function replicaNodes(ring, pos, count) {
  const distinct = new Set(ring.map((e) => e.node)).size;
  const want = Math.min(count, distinct);
  const start = firstGTE(ring, pos);
  const out = [];
  for (let i = 0; i < ring.length && out.length < want; i++) {
    const n = ring[(start + i) % ring.length].node;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/* ------------------------------------------------------------------ state */
const NODES = [1, 2, 3, 4, 5].map((i) => ({ id: i, url: `http://minio-${i}:9000`, up: true, store: new Map() }));
let ring = [];
let chunks = new Map(); // sha -> { sha, size, pos, targets, replicas: Map(node -> "active"|"stale") }
let objects = new Map(); // key -> { versions: [{ v, chunks: [sha], size, marker }] }
let selected = null; // chunk sha highlighted on the ring
let busy = false;

const short = (sha) => sha.slice(0, 8) + "…";
const nodeName = (id) => `minio-${id}`;

/* ------------------------------------------------------------------ log */
function log(text, kind = "") {
  const li = document.createElement("li");
  if (kind) li.className = kind;
  li.textContent = text;
  const ol = $("#log");
  ol.append(li);
  while (ol.children.length > 300) ol.firstChild.remove();
  ol.scrollTop = ol.scrollHeight;
}

/* ------------------------------------------------------------------ write path */
async function putObject(key, bytes, chunkSize) {
  const parts = [];
  for (let off = 0; off < bytes.length; off += chunkSize) parts.push(bytes.subarray(off, off + chunkSize));
  if (!parts.length) parts.push(new Uint8Array(0));
  log(`PUT /buckets/demo/objects/${key} · ${bytes.length} bytes → ${parts.length} chunk${parts.length > 1 ? "s" : ""}`, "req");
  const refs = [];
  for (const part of parts) {
    const sha = await sha256Hex(part);
    if (chunks.has(sha)) {
      log(`  chunk ${short(sha)} already stored: dedup, no network write`, "dim");
      refs.push(sha);
      continue;
    }
    const pos = await position(sha);
    const targets = replicaNodes(ring, pos, RF);
    const acks = [];
    for (const id of targets) {
      const n = NODES[id - 1];
      if (n.up) { n.store.set(sha, part.slice()); acks.push(id); }
    }
    const need = Math.min(W, targets.length);
    const placed = targets.map((id) => (acks.includes(id) ? `${nodeName(id)} ✓` : `${nodeName(id)} ✗`)).join(", ");
    if (acks.length < need) {
      // The write failed: no chunk row is written, so the copies that did land are untracked. The simulator drops them.
      acks.forEach((id) => NODES[id - 1].store.delete(sha));
      log(`  chunk ${short(sha)} → ${placed}`, "bad");
      log(`  500 Write quorum not met: ${acks.length}/${targets.length} nodes acked (need ${need})`, "bad");
      if (refs.length) log(`  ${refs.length} earlier chunk(s) of this PUT keep ref_count=0 until GC reclaims them`, "dim");
      render();
      return false;
    }
    chunks.set(sha, { sha, size: part.length, pos, targets, replicas: new Map(acks.map((id) => [id, "active"])) });
    log(`  chunk ${short(sha)} → ${placed} · ${acks.length}/${targets.length} acked, quorum met`, acks.length < targets.length ? "warn" : "ok");
    if (acks.length < targets.length) log(`    missing replica left for anti-entropy to re-replicate`, "dim");
    refs.push(sha);
    selected = sha;
    render();
    await pause(260);
  }
  const obj = objects.get(key) || { versions: [] };
  const v = obj.versions.length + 1;
  obj.versions.push({ v, chunks: refs, size: bytes.length, marker: false });
  objects.set(key, obj);
  log(`  manifest committed · ${key} version v${v} · 201 Created`, "ok");
  render();
  return true;
}

/* ------------------------------------------------------------------ read path */
async function getObject(key) {
  const obj = objects.get(key);
  const latest = obj && obj.versions[obj.versions.length - 1];
  log(`GET /buckets/demo/objects/${key}`, "req");
  if (!latest || latest.marker) { log(`  404 Not Found${latest ? " (latest version is a delete marker)" : ""}`, "bad"); return null; }
  const out = [];
  for (const sha of latest.chunks) {
    const c = chunks.get(sha);
    const order = c ? [...c.replicas].filter(([, s]) => s === "active").map(([id]) => id) : [];
    const failed = [];
    let good = null;
    for (const id of order) {
      const n = NODES[id - 1];
      if (!n.up) { log(`  ${short(sha)} from ${nodeName(id)}: unreachable, trying next replica`, "warn"); failed.push(id); continue; }
      const bytes = n.store.get(sha);
      if (!bytes) { failed.push(id); continue; }
      if ((await sha256Hex(bytes)) !== sha) {
        c.replicas.set(id, "stale");
        log(`  ${short(sha)} from ${nodeName(id)}: checksum mismatch, replica marked stale`, "bad");
        failed.push(id);
        continue;
      }
      good = bytes;
      log(`  ${short(sha)} from ${nodeName(id)}: SHA-256 verified`, "ok");
      break;
    }
    if (!good) { log(`  500 All replicas failed for chunk ${short(sha)} (tried ${order.length} node(s))`, "bad"); render(); return null; }
    // Read repair: copy the good bytes to replicas that failed, when they are reachable.
    for (const id of failed) {
      const n = NODES[id - 1];
      if (n.up) { n.store.set(sha, good.slice()); c.replicas.set(id, "active"); log(`    read repair: ${nodeName(id)} rewritten from the good copy`, "ok"); }
    }
    out.push(good);
    await pause(120);
  }
  const all = new Uint8Array(out.reduce((s, b) => s + b.length, 0));
  let o = 0;
  for (const b of out) { all.set(b, o); o += b.length; }
  log(`  200 OK · ${all.length} bytes`, "ok");
  render();
  return all;
}

/* ------------------------------------------------------------------ delete (soft) and purge */
function deleteObject(key) {
  const obj = objects.get(key);
  if (!obj) return;
  const v = obj.versions.length + 1;
  obj.versions.push({ v, chunks: [], size: 0, marker: true });
  log(`DELETE /buckets/demo/objects/${key} · delete marker v${v}; older versions and their chunks are kept`, "req");
  render();
}
function purgeObject(key) {
  objects.delete(key);
  log(`Purged every version of ${key}: its chunks lose their references`, "req");
  render();
}

/* ------------------------------------------------------------------ background jobs */
async function antiEntropy() {
  log(`[anti-entropy] verifying every replica`, "req");
  let scanned = 0, repaired = 0;
  for (const c of chunks.values()) {
    scanned++;
    let good = null;
    for (const [id, state] of c.replicas) {
      const n = NODES[id - 1];
      if (state !== "active" || !n.up) continue; // an unreachable node keeps its status
      const bytes = n.store.get(c.sha);
      if (!bytes || (await sha256Hex(bytes)) !== c.sha) { c.replicas.set(id, "stale"); continue; }
      if (!good) good = bytes;
    }
    if (!good) continue;
    // Repair stale replicas, then re-replicate to any ring-assigned node that is missing a copy.
    for (const id of c.targets) {
      const n = NODES[id - 1];
      if (!n.up) continue;
      const state = c.replicas.get(id);
      if (state === "active") continue;
      n.store.set(c.sha, good.slice());
      c.replicas.set(id, "active");
      repaired++;
      log(`  ${short(c.sha)}: ${state === "stale" ? "stale replica repaired" : "missing replica re-created"} on ${nodeName(id)}`, "ok");
    }
  }
  log(`[anti-entropy] scanned=${scanned} repaired=${repaired}`, repaired ? "ok" : "dim");
  render();
}
function gc() {
  log(`[gc] mark: collecting chunks used by live (non-delete-marker) versions`, "req");
  const live = new Set();
  for (const obj of objects.values()) for (const v of obj.versions) if (!v.marker) v.chunks.forEach((s) => live.add(s));
  let deleted = 0, bytes = 0;
  for (const c of [...chunks.values()]) {
    if (live.has(c.sha)) continue;
    for (const n of NODES) n.store.delete(c.sha);
    chunks.delete(c.sha);
    deleted++;
    bytes += c.size * c.replicas.size;
    log(`  sweep: deleted chunk ${short(c.sha)} (${c.size} bytes × ${c.replicas.size} replicas)`, "ok");
  }
  if (selected && !chunks.has(selected)) selected = null;
  log(`[gc] scanned=${chunks.size + deleted} deleted=${deleted} bytesReclaimed=${bytes}`, deleted ? "ok" : "dim");
  render();
}
function corruptOne() {
  const pool = [];
  for (const c of chunks.values()) for (const [id, s] of c.replicas) if (s === "active" && NODES[id - 1].store.has(c.sha)) pool.push([c, id]);
  if (!pool.length) { log(`Nothing to corrupt: store an object first`, "dim"); return; }
  const [c, id] = pool[Math.floor(Math.random() * pool.length)];
  const b = NODES[id - 1].store.get(c.sha);
  if (b.length) b[Math.floor(Math.random() * b.length)] ^= 0x01; else NODES[id - 1].store.delete(c.sha);
  log(`Bit flip injected into ${short(c.sha)} on ${nodeName(id)}; nobody knows yet`, "warn");
  selected = c.sha;
  render();
}

/* ------------------------------------------------------------------ 6th node: how many keys move? */
async function sixthNode() {
  const out = $("#sixth-out");
  out.textContent = "Hashing 2,000 sample keys…";
  const six = { id: 6, url: "http://minio-6:9000" };
  const bigger = await buildRing([...NODES, six]);
  let movedPrimary = 0, changedSet = 0;
  const N = 2000;
  for (let i = 0; i < N; i++) {
    const p = await position(`sample-key-${i}`);
    const a = replicaNodes(ring, p, RF), b = replicaNodes(bigger, p, RF);
    if (a[0] !== b[0]) movedPrimary++;
    if (a.join() !== b.join()) changedSet++;
  }
  out.textContent = `${((movedPrimary / N) * 100).toFixed(1)}% of keys get a new primary node (theory: 1/6 ≈ 16.7%); ${((changedSet / N) * 100).toFixed(1)}% change at least one of their 3 replicas. The rest stay where they are.`;
}

/* ------------------------------------------------------------------ rendering */
const svgNS = "http://www.w3.org/2000/svg";
const el = (tag, attrs = {}) => { const n = document.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
const angle = (pos) => (pos / 2 ** 32) * Math.PI * 2 - Math.PI / 2;
const at = (pos, r) => [200 + r * Math.cos(angle(pos)), 200 + r * Math.sin(angle(pos))];

function renderRing() {
  const svg = $("#ring");
  [...svg.querySelectorAll("g")].forEach((g) => g.remove());
  const ticks = el("g");
  for (const e of ring) {
    const [x1, y1] = at(e.position, 150), [x2, y2] = at(e.position, 168);
    ticks.append(el("line", { x1, y1, x2, y2, stroke: NODE_COLORS[e.node - 1], "stroke-width": 1, opacity: NODES[e.node - 1].up ? 0.9 : 0.15 }));
  }
  const g = el("g");
  g.append(el("circle", { cx: 200, cy: 200, r: 140, fill: "none", class: "ring-base" }));
  for (const c of chunks.values()) {
    const [x, y] = at(c.pos, 140);
    const dot = el("circle", { cx: x, cy: y, r: c.sha === selected ? 6 : 4, class: `chunk-dot${c.sha === selected ? " sel" : ""}`, tabindex: 0, role: "button", "aria-label": `Chunk ${short(c.sha)}` });
    dot.addEventListener("click", () => { selected = c.sha; render(); });
    dot.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selected = c.sha; render(); } });
    g.append(dot);
  }
  if (selected && chunks.has(selected)) {
    const c = chunks.get(selected);
    const [x, y] = at(c.pos, 140);
    c.targets.forEach((id, i) => {
      const [nx, ny] = nodeAnchor(id);
      const state = c.replicas.get(id);
      g.append(el("line", { x1: x, y1: y, x2: nx, y2: ny, stroke: NODE_COLORS[id - 1], "stroke-width": i === 0 ? 2.2 : 1.4, "stroke-dasharray": state === "active" ? "" : "4 4", opacity: 0.85 }));
    });
  }
  NODES.forEach((n) => {
    const [x, y] = nodeAnchor(n.id);
    g.append(el("circle", { cx: x, cy: y, r: 15, fill: NODE_COLORS[n.id - 1], opacity: n.up ? 1 : 0.25 }));
    const t = el("text", { x, y: y + 4, "text-anchor": "middle", class: "node-label" });
    t.textContent = n.id;
    g.append(t);
  });
  svg.append(ticks, g);
  const hint = $("#ring-hint");
  if (selected && chunks.has(selected)) {
    const c = chunks.get(selected);
    hint.textContent = `Chunk ${short(c.sha)} sits at ring position ${c.pos.toLocaleString("en-US")} of 4,294,967,296; walking clockwise gives ${c.targets.map(nodeName).join(" → ")}. Dashed = no healthy copy there yet.`;
  } else hint.textContent = "Select a chunk to see where its replicas live.";
}
function nodeAnchor(id) {
  const a = ((id - 1) / 5) * Math.PI * 2 - Math.PI / 2;
  return [200 + 70 * Math.cos(a), 200 + 70 * Math.sin(a)];
}

function renderNodes() {
  const host = $("#nodes");
  host.replaceChildren(...NODES.map((n) => {
    const card = document.createElement("div");
    card.className = `node${n.up ? "" : " down"}`;
    card.style.setProperty("--c", NODE_COLORS[n.id - 1]);
    const held = [...chunks.values()].filter((c) => c.replicas.has(n.id));
    const bytes = held.reduce((s, c) => s + (n.store.get(c.sha) || []).length, 0);
    const head = document.createElement("div");
    head.className = "node-h";
    head.innerHTML = `<span class="sw"></span><b>${nodeName(n.id)}</b><span class="muted small">${held.length} chunk${held.length === 1 ? "" : "s"} · ${bytes} B</span>`;
    const toggle = document.createElement("button");
    toggle.className = "btn small";
    toggle.textContent = n.up ? "Take down" : "Bring up";
    toggle.setAttribute("aria-pressed", String(!n.up));
    toggle.addEventListener("click", () => {
      n.up = !n.up;
      log(`${nodeName(n.id)} is ${n.up ? "back up" : "DOWN"}`, n.up ? "ok" : "warn");
      render();
    });
    const chips = document.createElement("div");
    chips.className = "chips";
    held.forEach((c) => {
      const b = document.createElement("button");
      const stored = n.store.get(c.sha);
      const state = c.replicas.get(n.id);
      b.className = `chip ${state}${c.sha === selected ? " sel" : ""}`;
      b.textContent = c.sha.slice(0, 6);
      b.title = `${c.sha}\n${state}${stored ? "" : " (bytes missing)"}`;
      b.addEventListener("click", () => { selected = c.sha; render(); });
      chips.append(b);
    });
    card.append(head, toggle, chips);
    return card;
  }));
}

function renderObjects() {
  const ul = $("#objects");
  if (!objects.size) { ul.innerHTML = `<li class="muted small">No objects. PUT one above.</li>`; return; }
  ul.replaceChildren(...[...objects].map(([key, obj]) => {
    const latest = obj.versions[obj.versions.length - 1];
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.className = "obj-name";
    name.innerHTML = `<code></code> <span class="muted small"></span>`;
    name.querySelector("code").textContent = key;
    name.querySelector(".muted").textContent = latest.marker ? `deleted (marker v${latest.v}) · ${obj.versions.length} versions` : `v${latest.v} · ${latest.size} B · ${latest.chunks.length} chunk${latest.chunks.length === 1 ? "" : "s"}`;
    const act = document.createElement("span");
    act.className = "obj-act";
    const mk = (label, fn, cls = "") => { const b = document.createElement("button"); b.className = `btn small ${cls}`; b.textContent = label; b.addEventListener("click", fn); return b; };
    act.append(
      mk("GET", () => run(async () => {
        const bytes = await getObject(key);
        const r = $("#readout");
        r.hidden = false;
        r.className = `readout${bytes ? "" : " bad"}`;
        r.textContent = bytes ? `GET ${key} → "${dec.decode(bytes.subarray(0, 400))}${bytes.length > 400 ? "…" : ""}"` : `GET ${key} failed: see the event log`;
      })),
      latest.marker ? null : mk("DELETE", () => deleteObject(key)),
      mk("Purge", () => purgeObject(key), "ghost")
    );
    li.append(name, act);
    return li;
  }));
}

function render() {
  renderRing();
  renderNodes();
  renderObjects();
  $("#ring-meta").textContent = `${ring.length} virtual nodes · ${chunks.size} chunk${chunks.size === 1 ? "" : "s"} stored`;
}

/* ------------------------------------------------------------------ wiring */
async function run(fn) {
  if (busy) return;
  busy = true;
  document.body.classList.add("sim-busy");
  try { await fn(); } catch (e) { log(`Error: ${e.message}`, "bad"); } finally { busy = false; document.body.classList.remove("sim-busy"); }
}

function reset() {
  NODES.forEach((n) => { n.up = true; n.store.clear(); });
  chunks = new Map();
  objects = new Map();
  selected = null;
  $("#log").replaceChildren();
  $("#readout").hidden = true;
  log("Cluster ready: 5 nodes, 150 virtual nodes each, RF=3, W=2", "dim");
  render();
}

async function init() {
  if (!crypto.subtle) {
    $("#ring-hint").textContent = "This browser has no Web Crypto (open the page over https).";
    return;
  }
  ring = await buildRing(NODES);
  reset();
  $("#put-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const key = ($("#key").value.trim() || "object.txt").replace(/[^\w.\-\/]/g, "_");
    run(() => putObject(key, enc.encode($("#body").value), Number($("#chunk").value)));
  });
  $("#file").addEventListener("change", (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 64 * 1024 * 1024) { log(`${f.name} is over 64 MB; pick a smaller file for the demo`, "warn"); return; }
    run(async () => putObject(f.name.replace(/[^\w.\-]/g, "_"), new Uint8Array(await f.arrayBuffer()), Number($("#chunk").value)));
    e.target.value = "";
  });
  $("#corrupt").addEventListener("click", () => run(async () => corruptOne()));
  $("#ae").addEventListener("click", () => run(antiEntropy));
  $("#gc").addEventListener("click", () => run(async () => gc()));
  $("#reset").addEventListener("click", () => run(async () => reset()));
  $("#clear-log").addEventListener("click", () => $("#log").replaceChildren());
  $("#sixth").addEventListener("click", () => run(sixthNode));
}
init();
