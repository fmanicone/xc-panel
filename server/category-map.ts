import type { Express, RequestHandler } from "express";
import { mainDb } from "./sqlite";
import { storage } from "./storage";

/**
 * Mappatura delle categorie del "CUSTOM VOD PORTAL" / "CUSTOM SERIES PORTAL" sulle categorie del server principale
 * (Portal 1). Le app scaricano film e serie anche dal portale personalizzato e, per ogni sua categoria, applicano
 * quello che qui e' deciso: unirla a una categoria del principale, tenerla separata o nasconderla.
 * Le app la ricevono nella risposta di licenza (blocco cifrato "catmap", vedi catmapPayload).
 */

export type Kind = "vod" | "series";
export type Action = "merge" | "keep" | "hide";

mainDb.exec(`
  CREATE TABLE IF NOT EXISTS category_map (
    kind TEXT NOT NULL,
    custom_id TEXT NOT NULL,
    custom_name TEXT,
    action TEXT NOT NULL,
    target_id TEXT,
    target_name TEXT,
    PRIMARY KEY (kind, custom_id)
  );
  CREATE TABLE IF NOT EXISTS category_order (
    kind TEXT NOT NULL,
    position INTEGER NOT NULL,
    cat_id TEXT NOT NULL,
    cat_name TEXT,
    PRIMARY KEY (kind, position)
  );
  CREATE TABLE IF NOT EXISTS category_map_config (
    k TEXT PRIMARY KEY,
    v TEXT
  );
`);

const getCfg = (k: string): string => ((mainDb.prepare("SELECT v FROM category_map_config WHERE k = ?").get(k) as any)?.v ?? "");
const setCfg = (k: string, v: string) => { mainDb.prepare("INSERT OR REPLACE INTO category_map_config (k, v) VALUES (?, ?)").run(k, v); };

/** "name" = categorie non mappate con lo stesso nome del principale si uniscono da sole (predefinito); "keep" = restano separate. */
type Unmapped = "name" | "keep";
const getUnmapped = (): Unmapped => (getCfg("unmapped") === "keep" ? "keep" : "name");

type Row = { kind: Kind; customId: string; customName: string; action: Action; targetId: string | null; targetName: string | null };

function allRows(): Row[] {
  return (mainDb.prepare("SELECT kind, custom_id, custom_name, action, target_id, target_name FROM category_map ORDER BY kind, custom_name").all() as any[]).map((r) => ({
    kind: r.kind, customId: r.custom_id, customName: r.custom_name ?? "", action: r.action,
    targetId: r.target_id ?? null, targetName: r.target_name ?? null,
  }));
}

type OrderItem = { id: string; name: string };

/** Ordine delle categorie scelto nel pannello, per tipo. Id come nelle app: del principale cosi' come sono, del portale personalizzato "x_<id>". */
function allOrder(): Record<Kind, OrderItem[]> {
  const out: Record<Kind, OrderItem[]> = { vod: [], series: [] };
  const rows = mainDb.prepare("SELECT kind, cat_id, cat_name FROM category_order ORDER BY kind, position").all() as any[];
  for (const r of rows) if (r.kind === "vod" || r.kind === "series") out[r.kind as Kind].push({ id: r.cat_id, name: r.cat_name ?? "" });
  return out;
}

/**
 * Blocco "catmap" per le app: { unmapped, vod: { "<id categoria portale>": "<id categoria principale>" | "keep" | "hide" }, series: {...} }.
 * Se non c'e' nessuna regola e il comportamento e' quello predefinito, il blocco si omette (null).
 */
export function catmapPayload(): object | null {
  const rows = allRows();
  const unmapped = getUnmapped();
  const ord = allOrder();
  const hasOrder = ord.vod.length > 0 || ord.series.length > 0;
  if (!rows.length && unmapped === "name" && !hasOrder) return null;
  const out: any = { unmapped, vod: {}, series: {} };
  for (const r of rows) out[r.kind][r.customId] = r.action === "merge" ? r.targetId : r.action;
  // Ordine delle categorie: solo se scelto (le app mettono in coda quelle che non vi compaiono).
  if (hasOrder) out.order = { vod: ord.vod.map((o) => o.id), series: ord.series.map((o) => o.id) };
  return out;
}

/** Portale valido: i pannelli salvano "no" o "0" quando e' spento. */
function validBase(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s || s.toLowerCase() === "no" || s === "0") return null;
  return s.replace(/\/+$/, "");
}

type Cat = { id: string; name: string };
type Fetched = { items: Cat[]; error?: string };

async function fetchCategories(base: string | null, kind: Kind, user: string, pass: string): Promise<Fetched> {
  if (!base) return { items: [], error: "Not configured in General Settings" };
  const action = kind === "vod" ? "get_vod_categories" : "get_series_categories";
  const url = `${base}/player_api.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}&action=${action}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { "User-Agent": "okhttp/4.12.0" } });
    if (!res.ok) return { items: [], error: `HTTP ${res.status}` };
    const j: any = JSON.parse(await res.text());
    if (!Array.isArray(j)) {
      // I server rispondono con il blocco di login (e non con l'elenco) quando l'utente non puo' usare l'API.
      const u = j?.user_info;
      if (u) return { items: [], error: `The server did not return the list: user status "${u.status ?? "?"}"${u.auth === 0 ? " (login refused)" : ""}` };
      return { items: [], error: "The server did not return a category list" };
    }
    return { items: j.map((c: any) => ({ id: String(c.category_id), name: String(c.category_name ?? "") })) };
  } catch (e: any) {
    return { items: [], error: e?.name === "TimeoutError" ? "Timeout (20 s)" : String(e?.message ?? e) };
  }
}

export function registerCategoryMapRoutes(app: Express, requireAuth: RequestHandler) {
  app.get("/api/admin/category-map", requireAuth, (_req, res) => {
    res.json({
      config: { testUser: getCfg("test_user"), hasPassword: !!getCfg("test_pass"), unmapped: getUnmapped() },
      entries: allRows(),
      order: allOrder(),
    });
  });

  app.put("/api/admin/category-map/config", requireAuth, (req, res) => {
    const user = String(req.body?.testUser ?? "").trim();
    const pass = req.body?.testPass;
    const unmapped = req.body?.unmapped === "keep" ? "keep" : "name";
    setCfg("test_user", user);
    if (typeof pass === "string" && pass.length > 0) setCfg("test_pass", pass); // vuota = non cambiare
    setCfg("unmapped", unmapped);
    res.json({ config: { testUser: user, hasPassword: !!getCfg("test_pass"), unmapped } });
  });

  /** Scarica le categorie di film e serie dal principale (Portal 1) e dai portali personalizzati con l'utente di prova. */
  app.post("/api/admin/category-map/fetch", requireAuth, async (_req, res) => {
    const user = getCfg("test_user");
    const pass = getCfg("test_pass");
    if (!user || !pass) return res.status(400).json({ message: "Set the test user and password first" });
    const st: any = storage.getSettings();
    const main = validBase(st?.portal1Url);
    const custom: Record<Kind, string | null> = { vod: validBase(st?.portalVod), series: validBase(st?.portalSeries) };
    const [mv, ms, cv, cs] = await Promise.all([
      fetchCategories(main, "vod", user, pass),
      fetchCategories(main, "series", user, pass),
      fetchCategories(custom.vod, "vod", user, pass),
      fetchCategories(custom.series, "series", user, pass),
    ]);
    res.json({
      vod: { main: mv, custom: cv },
      series: { main: ms, custom: cs },
      entries: allRows(),
      order: allOrder(),
      unmapped: getUnmapped(),
    });
  });

  /** Salva la mappatura delle categorie mostrate (sostituisce le regole dei tipi inviati). */
  app.put("/api/admin/category-map", requireAuth, (req, res) => {
    const entries: any[] = Array.isArray(req.body?.entries) ? req.body.entries : [];
    const kinds = new Set<Kind>();
    for (const e of entries) {
      if (e?.kind !== "vod" && e?.kind !== "series") return res.status(400).json({ message: "Invalid kind" });
      if (!["merge", "keep", "hide"].includes(e?.action)) return res.status(400).json({ message: "Invalid action" });
      if (!String(e?.customId ?? "").trim()) return res.status(400).json({ message: "Missing category id" });
      if (e.action === "merge" && !String(e?.targetId ?? "").trim()) return res.status(400).json({ message: `Choose the target category for "${e.customName ?? e.customId}"` });
      kinds.add(e.kind);
    }
    const del = mainDb.prepare("DELETE FROM category_map WHERE kind = ?");
    const ins = mainDb.prepare("INSERT OR REPLACE INTO category_map (kind, custom_id, custom_name, action, target_id, target_name) VALUES (?, ?, ?, ?, ?, ?)");
    mainDb.transaction(() => {
      for (const k of Array.from(kinds)) del.run(k);
      for (const e of entries) {
        ins.run(e.kind, String(e.customId), String(e.customName ?? ""), e.action, e.action === "merge" ? String(e.targetId) : null, e.action === "merge" ? String(e.targetName ?? "") : null);
      }
    })();
    res.json({ entries: allRows() });
  });

  /** Salva l'ordine delle categorie di un tipo (elenco completo nell'ordine voluto; vuoto = ordine del server). */
  app.put("/api/admin/category-order", requireAuth, (req, res) => {
    const kind = req.body?.kind;
    if (kind !== "vod" && kind !== "series") return res.status(400).json({ message: "Invalid kind" });
    const items: any[] = Array.isArray(req.body?.items) ? req.body.items : [];
    const seen = new Set<string>();
    const clean: OrderItem[] = [];
    for (const it of items) {
      const id = String(it?.id ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      clean.push({ id, name: String(it?.name ?? "") });
    }
    const ins = mainDb.prepare("INSERT INTO category_order (kind, position, cat_id, cat_name) VALUES (?, ?, ?, ?)");
    mainDb.transaction(() => {
      mainDb.prepare("DELETE FROM category_order WHERE kind = ?").run(kind);
      clean.forEach((it, i) => ins.run(kind, i, it.id, it.name));
    })();
    res.json({ order: allOrder() });
  });
}
