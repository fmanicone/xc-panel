import type { Express } from "express";
import { z } from "zod";
import { mainDb } from "./sqlite";
import { storage } from "./storage";
import { replyMessageIds } from "./inbox";
import { parseExpiry, planUser, type Action, type PlanMessage } from "./expiry-plan";

// Job giornaliero: per ogni utente del pannello legge la scadenza dal servizio esterno e allinea gli avvisi.

const DEFAULT_TEMPLATE =
  'Il tuo account "{username}" scade il {date}. Dopo questa data la visione verrà sospesa. Procedi subito al rinnovo per non perdere il servizio.';
const TIMEZONE = "Europe/Rome";
const PARALLEL = 5;
const NO_ADDRESS = "Set the date service address first";

mainDb.exec(`
  CREATE TABLE IF NOT EXISTS expiry_job (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    service_url TEXT NOT NULL,
    days INTEGER NOT NULL DEFAULT 30,
    hour INTEGER NOT NULL DEFAULT 9,
    template TEXT NOT NULL,
    last_run_day TEXT,
    last_result TEXT
  );
`);
// L'indirizzo del servizio non ha un valore predefinito: si imposta dalla pagina "Expiry Reminders".
mainDb.prepare("INSERT OR IGNORE INTO expiry_job (id, service_url, template) VALUES (1, '', ?)").run(DEFAULT_TEMPLATE);

type Row = {
  enabled: number; service_url: string; days: number; hour: number; template: string;
  last_run_day: string | null; last_result: string | null;
};
const readRow = () => mainDb.prepare("SELECT * FROM expiry_job WHERE id = 1").get() as Row;

/** Data e ora attuali in Italia, indipendenti dal fuso del server. */
function now() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** Testo restituito dal servizio; null se non risponde correttamente. */
async function fetchExpiry(url: string, username: string): Promise<string | null> {
  try {
    const res = await fetch(url.replace("{username}", encodeURIComponent(username.trim())), {
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? (await res.text()).trim() : null;
  } catch {
    return null;
  }
}

export type RunResult = {
  at: string; applied: boolean; users: number;
  due: number; later: number; expired: number; noDate: number; errors: number;
  created: number; updated: number; deleted: number;
  aborted?: string;
  actions: { type: Action["type"]; username: string; reason: string }[];
};

let running = false;

export async function runExpiryJob(apply: boolean): Promise<RunResult> {
  if (running) throw new Error("A run is already in progress");
  running = true;
  try {
    const job = readRow();
    if (!job.service_url) throw new Error(NO_ADDRESS);
    const today = now().day;
    const hidden = replyMessageIds();
    // Le risposte alle conversazioni non si toccano.
    const readMessages = () => {
      const byUser = new Map<string, PlanMessage[]>();
      for (const m of storage.getMessages()) {
        if (!hidden.has(m.id)) byUser.set(m.username, [...(byUser.get(m.username) ?? []), m as PlanMessage]);
      }
      return byUser;
    };
    const usernames = Array.from(new Set([
      ...storage.getConnectedUsers().map((u: any) => u.username as string),
      ...Array.from(readMessages().keys()),
    ])).filter((u) => u && u.trim());

    const dates = new Map<string, string | null>();
    let next = 0;
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (next < usernames.length) {
        const username = usernames[next++];
        dates.set(username, await fetchExpiry(job.service_url, username));
      }
    }));

    const result: RunResult = {
      at: new Date().toISOString(), applied: false, users: usernames.length,
      due: 0, later: 0, expired: 0, noDate: 0, errors: 0, created: 0, updated: 0, deleted: 0, actions: [],
    };
    // Letti dopo le richieste, per lavorare sui messaggi di adesso.
    const messages = readMessages();
    const actions: Action[] = [];
    for (const username of usernames) {
      const raw = dates.get(username);
      if (raw === null || raw === undefined) { result.errors++; continue; }
      const expiry = parseExpiry(raw);
      // Senza data non si fa nulla.
      if (!expiry) { result.noDate++; continue; }
      const plan = planUser(username, expiry, messages.get(username) ?? [], {
        days: job.days, template: job.template, today,
      });
      result[plan.state]++;
      actions.push(...plan.actions);
    }
    for (const a of actions) {
      result[a.type === "create" ? "created" : a.type === "update" ? "updated" : "deleted"]++;
      result.actions.push({ type: a.type, username: a.username, reason: a.reason });
    }

    // Con un servizio in difficolta' non si modifica nulla.
    if (result.errors > 10 && result.errors > usernames.length * 0.2) {
      result.aborted = `The date service failed for ${result.errors} of ${usernames.length} users: nothing was changed`;
    } else if (apply) {
      for (const a of actions) {
        if (a.type === "create") storage.createMessage({ username: a.username, message: a.text, status: "ACTIVE" });
        else if (a.type === "update") storage.updateMessage(a.id, { message: a.text });
        else storage.deleteMessage(a.id);
      }
      result.applied = true;
    }
    if (apply) {
      mainDb.prepare("UPDATE expiry_job SET last_result = ? WHERE id = 1").run(JSON.stringify(result));
    }
    return result;
  } finally {
    running = false;
  }
}

/** Una volta al giorno, dall'ora scelta in poi; dopo un riavvio non si ripete nello stesso giorno. */
async function tick() {
  const job = readRow();
  const { day, hour } = now();
  if (!job.enabled || !job.service_url || hour < job.hour || job.last_run_day === day || running) return;
  try {
    const result = await runExpiryJob(true);
    console.log(`[Expiry] created ${result.created}, updated ${result.updated}, deleted ${result.deleted}` +
      (result.aborted ? ` - ${result.aborted}` : ""));
    // Se interrotto si riprova al giro successivo.
    if (!result.aborted) mainDb.prepare("UPDATE expiry_job SET last_run_day = ? WHERE id = 1").run(day);
  } catch (err) {
    console.error("[Expiry] run failed:", (err as Error).message);
  }
}

const urlSchema = z.string().trim().url("Invalid address")
  .refine((u) => /^https?:\/\//i.test(u), "The address must start with http:// or https://")
  .refine((u) => u.includes("{username}"), "The address must contain {username}");

const settingsSchema = z.object({
  enabled: z.boolean(),
  serviceUrl: z.union([z.literal(""), urlSchema]),
  days: z.number().int().min(1).max(365),
  hour: z.number().int().min(0).max(23),
  template: z.string().trim().min(10).max(1000)
    .refine((t) => t.includes("{date}"), "The text must contain {date}"),
}).refine((s) => !s.enabled || s.serviceUrl !== "", { message: NO_ADDRESS });

function status() {
  const job = readRow();
  return {
    enabled: job.enabled === 1, serviceUrl: job.service_url, days: job.days, hour: job.hour, template: job.template,
    running, lastResult: job.last_result ? (JSON.parse(job.last_result) as RunResult) : null,
  };
}

let started = false;

/** Le rotte /api/admin sono protette dal middleware di autenticazione registrato in routes.ts. */
export function registerExpiryRoutes(app: Express) {
  app.get("/api/admin/expiry", (_req, res) => res.json(status()));

  app.put("/api/admin/expiry", (req, res) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0].message });
    const s = parsed.data;
    mainDb.prepare("UPDATE expiry_job SET enabled = ?, service_url = ?, days = ?, hour = ?, template = ? WHERE id = 1")
      .run(s.enabled ? 1 : 0, s.serviceUrl, s.days, s.hour, s.template);
    res.json(status());
  });

  const run = (apply: boolean) => async (_req: unknown, res: any) => {
    if (running) return res.status(409).json({ message: "A run is already in progress" });
    if (!readRow().service_url) return res.status(400).json({ message: NO_ADDRESS });
    try {
      const result = await runExpiryJob(apply);
      // Dopo un'esecuzione manuale riuscita, per oggi il job automatico non serve piu'.
      if (apply && !result.aborted) mainDb.prepare("UPDATE expiry_job SET last_run_day = ? WHERE id = 1").run(now().day);
      res.json(result);
    } catch (err) {
      console.error("[Expiry] run failed:", (err as Error).message);
      res.status(500).json({ message: "The run failed" });
    }
  };
  app.post("/api/admin/expiry/preview", run(false));
  app.post("/api/admin/expiry/run", run(true));

  if (!started) {
    started = true;
    setInterval(() => void tick(), 5 * 60_000).unref();
    setTimeout(() => void tick(), 30_000).unref();
  }
}
