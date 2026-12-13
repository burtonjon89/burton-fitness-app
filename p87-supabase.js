// Burton Fitness standalone: gives the app the same `window.claude` it has on claude.ai, backed by Supabase.
//   use("db")     -> documents in the `fit_docs` table, one row per path, private to the signed-in user (row-level security)
//   use("user")   -> the Supabase user id
//   use("sample") -> Claude, through the `fit-claude` edge function (the API key stays on the server)
// The app code itself is unchanged: it only calls doc().get/set/delete and collection().get/doc.
// Reads come from a copy on the phone (IndexedDB) once the first sync has run, so the app opens offline; the app's own
// "kept on this device, will retry" logic handles writes that fail while offline.
(function () {
  const CFG = window.P87_CONFIG || {};
  const TABLE = "fit_docs", FN = "fit-claude";
  let sb = null;
  window.claude = { use: async (what) => {
    await ready;
    if (what === "db") return db;
    if (what === "user") return { id: async () => (await session()).user.id };
    if (what === "sample") return sample;
    return null;
  } };

  // ---------- phone copy (IndexedDB: room for photos, unlike localStorage) ----------
  const idb = new Promise((res, rej) => { const r = indexedDB.open("bf-cache", 1); r.onupgradeneeded = () => r.result.createObjectStore("docs"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const tx = async (mode, fn) => { const d = await idb; return new Promise((res, rej) => { const t = d.transaction("docs", mode); const out = fn(t.objectStore("docs")); t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error); }); };
  const cache = new Map(); let cacheReady = false;
  async function loadCache() {
    try { const d = await idb; await new Promise((res) => { const c = d.transaction("docs").objectStore("docs").openCursor(); c.onsuccess = () => { const k = c.result; if (!k) return res(); cache.set(k.key, k.value); k.continue(); }; c.onerror = res; }); } catch {}
    cacheReady = cache.size > 0;
  }
  const keep = (path, v) => { cache.set(path, v); tx("readwrite", (s) => s.put(v, path)).catch(() => {}); };
  const drop = (path) => { cache.delete(path); tx("readwrite", (s) => s.delete(path)).catch(() => {}); };

  // ---------- sign-in ----------
  let readyResolve; const ready = new Promise((r) => (readyResolve = r));
  const session = async () => (await sb.auth.getSession()).data.session;
  function gate() {
    const ov = document.createElement("div");
    ov.id = "p87Login";
    ov.innerHTML = `<form>
        <img src="icons/icon-192.png" alt="" width="72" height="72">
        <strong>Burton Fitness</strong>
        <span id="p87Msg">Sign in with the same email and password as the Baby Tracker.</span>
        <input id="p87Email" type="email" autocomplete="email" placeholder="Email" required>
        <input id="p87Pw" type="password" autocomplete="current-password" placeholder="Password" required>
        <button>Sign in</button>
      </form>`;
    document.body.append(ov);
    const f = ov.querySelector("form"), msg = ov.querySelector("#p87Msg"), btn = ov.querySelector("button");
    f.addEventListener("submit", async (e) => {
      e.preventDefault(); btn.disabled = true; btn.textContent = "Signing in…";
      try {
        const { error } = await sb.auth.signInWithPassword({ email: f.p87Email.value.trim(), password: f.p87Pw.value });
        if (error) throw error;
        ov.remove();
      } catch (err) {
        msg.textContent = /invalid/i.test(err.message || "") ? "That email or password isn't right." : (navigator.onLine ? "Couldn't sign in. Try again." : "No connection. Check your internet and try again.");
      } finally { btn.disabled = false; btn.textContent = "Sign in"; }
    });
  }

  // ---------- server sync: one full pull at start and whenever the app comes back to the front ----------
  let pulling = null;
  function pull() {
    if (pulling) return pulling;
    pulling = (async () => {
      const rows = [];
      for (let from = 0; ; from += 500) {
        const { data, error } = await sb.from(TABLE).select("path,data").order("path").range(from, from + 499);
        if (error) throw error;
        rows.push(...data); if (data.length < 500) break;
      }
      const seen = new Set(rows.map((r) => r.path));
      for (const r of rows) keep(r.path, r.data);
      for (const p of [...cache.keys()]) if (!seen.has(p)) drop(p);
      cacheReady = true;
    })().finally(() => { pulling = null; });
    return pulling;
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && sb) session().then((s) => s && pull().catch(() => {})); });

  // ---------- db: same shape as the artifact runtime ----------
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const snap = (path, v) => ({ id: path.split("/").pop(), exists: v !== undefined, data: () => clone(v) });
  const parentOf = (p) => p.slice(0, p.lastIndexOf("/"));
  const fail = (error) => { const e = new Error(error.message || "Database error"); e.code = /JWT|PGRST301|42501/.test((error.code || "") + error.message) ? "not_granted" : "db_error"; throw e; };
  async function fresh() { if (!cacheReady) await pull(); }
  const doc = (path) => ({
    async get() { await fresh(); return snap(path, cache.get(path)); },
    async set(v) {
      const data = clone(v), owner = (await session()).user.id;
      const { error } = await sb.from(TABLE).upsert({ owner, path, col: parentOf(path), data, updated_at: new Date().toISOString() });
      if (error) fail(error); keep(path, data);
    },
    async delete() { const { error } = await sb.from(TABLE).delete().eq("path", path); if (error) fail(error); drop(path); },
  });
  const collection = (c) => ({
    doc: (id) => doc(c + "/" + id),
    async get() {
      await fresh();
      const docs = [...cache.keys()].filter((p) => parentOf(p) === c).sort().map((p) => snap(p, cache.get(p)));
      return { empty: !docs.length, size: docs.length, docs };
    },
  });
  const db = { doc, collection };
  // restore from a backup: upsert in batches small enough for one request each (photos can be a few hundred KB)
  window.P87_import = async (docs, progress) => {
    const owner = (await session()).user.id, now = new Date().toISOString();
    const rows = Object.entries(docs).map(([path, data]) => ({ owner, path, col: parentOf(path), data, updated_at: now }));
    let batch = [], size = 0, done = 0;
    const send = async () => {
      if (!batch.length) return;
      const { error } = await sb.from(TABLE).upsert(batch); if (error) fail(error);
      for (const r of batch) keep(r.path, r.data);
      done += batch.length; batch = []; size = 0; if (progress) progress(done);
    };
    for (const r of rows) { const n = JSON.stringify(r.data).length; if (batch.length && (size + n > 2e6 || batch.length >= 200)) await send(); batch.push(r); size += n; }
    await send(); cacheReady = true;
  };

  // ---------- sample: Claude through the edge function ----------
  async function shrink(file) { // phone photos can be 5+ MB; 1600 px JPEG is plenty for labels, meals and progress photos
    const url = URL.createObjectURL(file);
    try {
      const im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      const s = Math.min(1, 1600 / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement("canvas"); c.width = Math.round(im.naturalWidth * s); c.height = Math.round(im.naturalHeight * s);
      c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
      return { media_type: "image/jpeg", data: c.toDataURL("image/jpeg", 0.85).split(",")[1] };
    } finally { URL.revokeObjectURL(url); }
  }
  async function ask(kind, prompt, opts = {}) {
    const images = await Promise.all((opts.images || []).slice(0, 8).map(shrink));
    const { data, error } = await sb.functions.invoke(FN, { body: { kind, prompt, images, tier: opts.modelTier || "default" } });
    if (error) {
      let code = "error", detail = "";
      try { const b = await error.context.json(); code = b.code || code; detail = b.error || ""; } catch {}
      const e = new Error(detail || error.message); e.code = code; throw e;
    }
    return data.result;
  }
  const sample = {
    json: (prompt, opts) => ask("json", prompt, opts),
    text: (prompt, opts) => ask("text", prompt, opts),
    limits: async () => ({ images: { maxCount: 6 } }),
  };

  // ---------- start ----------
  (async () => {
    const [{ createClient }] = await Promise.all([import("./vendor/supabase-2.120.0.js"), loadCache()]);
    sb = createClient(CFG.url, CFG.anonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "bf-auth" } });
    window.P87_SB = sb;
    const go = () => { readyResolve(); pull().catch(() => {}); };
    let started = false;
    sb.auth.onAuthStateChange((ev, s) => { if (s && !started) { started = true; go(); } });
    const s = await session();
    if (s) { if (!started) { started = true; go(); } } else if (document.body) gate(); else addEventListener("DOMContentLoaded", gate);
  })();
  window.P87_signOut = async () => { await sb.auth.signOut({ scope: "local" }); await tx("readwrite", (s) => s.clear()).catch(() => {}); location.reload(); };

  // ---------- updates: a bar when a newer version is live ----------
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  async function checkUpdate() {
    try {
      const v = (await (await fetch("version.json?t=" + Date.now(), { cache: "no-store" })).json()).v;
      if (CFG.version && v && v !== CFG.version && !document.getElementById("bfUpd")) {
        const b = document.createElement("button"); b.id = "bfUpd"; b.textContent = "Updated · tap to reload";
        b.onclick = () => location.reload(); document.body.append(b);
      }
    } catch {}
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkUpdate(); });
  setTimeout(checkUpdate, 5000);
})();
