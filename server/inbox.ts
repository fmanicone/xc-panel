import type { Express, Request, Response } from "express";
import { z } from "zod";
import { messagesDb } from "./sqlite";
import { storage } from "./storage";
import { sendMessageToUser } from "./mqtt";
import { checkCredentials } from "./portal-auth";
import { isTelegramConfigured } from "./telegram";
import { publishToTelegram } from "./telegram-topics";
import { categoryLabel } from "./inbox-categories";

// Messaggi che gli utenti inviano dall'app all'amministratore ("Contattaci").

messagesDb.exec(`
  CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    category TEXT NOT NULL,
    details TEXT DEFAULT '',
    device_id TEXT DEFAULT '',
    device_model TEXT DEFAULT '',
    app_version TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    status TEXT DEFAULT 'new',
    reply TEXT,
    replied_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

// Storico delle risposte. inbox.reply / replied_at conservano solo l'ultima.
messagesDb.exec(`
  CREATE TABLE IF NOT EXISTS inbox_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inbox_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    source TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS inbox_replies_inbox ON inbox_replies (inbox_id);
  -- Risposte date prima dello storico: si riportano una volta, con provenienza sconosciuta.
  INSERT INTO inbox_replies (inbox_id, text, source, created_at)
    SELECT id, reply, NULL, replied_at FROM inbox
    WHERE reply IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inbox_replies r WHERE r.inbox_id = inbox.id);
`);

/** "user" = risposta dell'utente dall'app; le altre due sono dell'assistenza. */
// La risposta arriva all'app come messaggio utente. Quel messaggio fa parte della conversazione: ne esiste uno solo
// per utente e non compare nell'elenco "User Messages".
messagesDb.exec(`
  CREATE TABLE IF NOT EXISTS inbox_reply_messages (message_id INTEGER PRIMARY KEY, username TEXT NOT NULL);
  -- Quelli creati prima di questa tabella.
  INSERT OR IGNORE INTO inbox_reply_messages (message_id, username)
    SELECT m.id, m.username FROM messages m
    JOIN inbox i ON i.username = m.username
    JOIN inbox_replies r ON r.inbox_id = i.id AND r.text = m.message AND COALESCE(r.source, '') <> 'user';
`);

export function replyMessageIds(): Set<number> {
  const rows = messagesDb.prepare("SELECT message_id FROM inbox_reply_messages").all() as { message_id: number }[];
  return new Set(rows.map((r) => r.message_id));
}

/** Toglie i messaggi di risposta di un utente: tutti, oppure solo quelli con uno dei testi indicati. */
function removeReplyMessages(username: string, texts?: Set<string>) {
  const rows = messagesDb.prepare(`
    SELECT l.message_id id, m.message text FROM inbox_reply_messages l
    LEFT JOIN messages m ON m.id = l.message_id WHERE l.username = ?
  `).all(username) as { id: number; text: string | null }[];
  for (const row of rows) {
    if (texts && row.text !== null && !texts.has(row.text)) continue;
    storage.deleteMessage(row.id);
    messagesDb.prepare("DELETE FROM inbox_reply_messages WHERE message_id = ?").run(row.id);
  }
}

// Chi ha risposto da Telegram (con piu' persone che fanno assistenza).
const replyColumns = messagesDb.prepare("PRAGMA table_info(inbox_replies)").all() as { name: string }[];
if (!replyColumns.some((c) => c.name === "author")) messagesDb.exec("ALTER TABLE inbox_replies ADD COLUMN author TEXT");

export type ReplySource = "panel" | "telegram";
type MessageSource = ReplySource | "user";

/**
 * Risposta all'utente (dal pannello o da Telegram): diventa un nuovo messaggio utente (il piu' recente e' quello che
 * l'app mostra) ed e' spinta subito via MQTT. null se il messaggio ricevuto non esiste piu'.
 */
export function replyToInbox(
  id: number, text: string, source: ReplySource,
  /** Falso se il testo e' gia' stato scritto nella chat Telegram di quel cliente. */
  mirror = true,
  author: string | null = null,
): { username: string; category: string; delivered: boolean } | null {
  const row = messagesDb.prepare("SELECT username, category FROM inbox WHERE id = ?").get(id) as
    { username: string; category: string } | undefined;
  if (!row) return null;
  removeReplyMessages(row.username);
  const message = storage.createMessage({ username: row.username, message: text, status: "ACTIVE" });
  messagesDb.prepare("INSERT OR REPLACE INTO inbox_reply_messages (message_id, username) VALUES (?, ?)")
    .run(message.id, row.username);
  const delivered = sendMessageToUser(row.username, text);
  const replyId = messagesDb.transaction(() => {
    const inserted = messagesDb.prepare("INSERT INTO inbox_replies (inbox_id, text, source, author) VALUES (?, ?, ?, ?)")
      .run(id, text, source, author);
    messagesDb.prepare(
      "UPDATE inbox SET status = 'read', reply = ?, replied_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(text, id);
    return Number(inserted.lastInsertRowid);
  })();
  if (mirror) {
    publishToTelegram({ kind: "support", inboxId: id, replyId, username: row.username, category: row.category, text });
  }
  return { username: row.username, category: row.category, delivered };
}

// Toglie i caratteri di controllo e limita la lunghezza.
const clean = (max: number) =>
  z.string().max(2000).optional().default("")
    .transform((s) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max));

const NEEDS_DETAILS = ["channel", "crash", "contact"];

const contactSchema = z.object({
  username: z.string().trim().min(1).max(100).regex(/^[^\u0000-\u001f\u007f]+$/),
  category: z.enum(["renew", "channel", "crash", "contact", "friend"]),
  details: clean(500),
  friendContact: clean(100),
  deviceId: clean(64),
  model: clean(80),
  version: clean(40),
}).refine((m) => m.category !== "friend" || m.friendContact.length > 0, { message: "friendContact is required" })
  // Per le segnalazioni la descrizione del problema e' obbligatoria.
  .refine((m) => !NEEDS_DETAILS.includes(m.category) || m.details.length > 0, { message: "details is required" });

const replySchema = z.object({ message: z.string().trim().min(1).max(1000) });

const historySchema = z.object({
  username: z.string().trim().min(1).max(100),
  password: z.string().min(1).max(200),
});

const userReplySchema = historySchema.extend({
  id: z.number().int().positive(),
  message: clean(500),
}).refine((m) => m.message.length > 0, { message: "message is required" });

const HISTORY_ITEMS = 30;
// Le conversazioni con l'attivita' piu' recente (apertura o ultima risposta) vengono per prime.
const BY_ACTIVITY = `ORDER BY COALESCE(
  (SELECT MAX(r.created_at) FROM inbox_replies r WHERE r.inbox_id = inbox.id), inbox.created_at
) DESC, inbox.id DESC`;

// L'endpoint e' pubblico: limiti per utente, per IP e globale (in memoria, si azzerano al riavvio).
const hits = new Map<string, number[]>();
const MAX_UNREAD = 500;

function overLimit(limits: [key: string, max: number, windowMs: number][]): boolean {
  const now = Date.now();
  const recent = limits.map(([key, , windowMs]) => (hits.get(key) ?? []).filter((t) => now - t < windowMs));
  if (limits.some(([, max], i) => recent[i].length >= max)) return true;
  limits.forEach(([key], i) => hits.set(key, [...recent[i], now]));
  if (hits.size > 5000) hits.clear();
  return false;
}

/** Toglie l'ultimo conteggio: i limiti sulle password errate non devono pesare su chi accede correttamente. */
function refund(keys: string[]) {
  keys.forEach((key) => hits.get(key)?.pop());
}

/**
 * Verifica la password per le richieste dell'utente. Se non va bene risponde e restituisce false.
 * Due limiti: uno basso sui tentativi falliti (contro chi indovina), uno largo sull'uso normale.
 */
async function authorizeUser(req: Request, res: Response, username: string, password: string): Promise<boolean> {
  const ip = clientIp(req);
  const failures = [`fail-user:${username}`, `fail-ip:${ip}`];
  if (
    overLimit([[failures[0], 10, 10 * 60_000], [failures[1], 20, 10 * 60_000]]) ||
    overLimit([[`auth-user:${username}`, 120, 10 * 60_000], [`auth-ip:${ip}`, 200, 10 * 60_000]])
  ) {
    res.status(429).json({ status: "error", error: "rate_limited" });
    return false;
  }
  const check = await checkCredentials(username, password);
  if (check === "ok") {
    refund(failures);
    return true;
  }
  if (check === "unavailable") refund(failures);
  res.status(check === "denied" ? 401 : 502).json({ status: "error", error: check });
  return false;
}

// Dietro il proxy l'ultimo valore di X-Forwarded-For e' quello aggiunto dal proxy; i precedenti li sceglie il client.
function clientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"]?.toString().split(",").pop()?.trim();
  return forwarded || req.socket.remoteAddress || "";
}

// SQLite salva CURRENT_TIMESTAMP in UTC senza fuso.
const toIso = (s: string | null) => (s ? `${s.replace(" ", "T")}Z` : null);

type ReplyRow = {
  inbox_id: number; text: string; source: MessageSource | null; author?: string | null; created_at: string | null;
};

const toApi = (r: any, replies: ReplyRow[]) => ({
  id: r.id as number,
  username: r.username as string,
  category: r.category as string,
  categoryLabel: categoryLabel(r.category),
  details: r.details as string,
  deviceModel: r.device_model as string,
  appVersion: r.app_version as string,
  status: r.status as "new" | "read",
  replies: replies.map((x) => ({
    text: x.text, source: x.source, author: x.author ?? null, createdAt: toIso(x.created_at),
  })),
  createdAt: toIso(r.created_at),
});

/** Le rotte /api/admin sono protette dal middleware di autenticazione registrato in routes.ts. */
export function registerInboxRoutes(app: Express) {
  app.post("/api/contact", (req: Request, res: Response) => {
    const parsed = contactSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ status: "error", error: "invalid_request" });
    const m = parsed.data;
    // Il contatto dell'amico va in testa ai dettagli, cosi' compare nel pannello e nella notifica.
    const details = m.category === "friend"
      ? [`👥 ${m.friendContact}`, m.details].filter(Boolean).join("\n")
      : m.details;
    const ip = clientIp(req);

    const unread = (messagesDb.prepare("SELECT COUNT(*) c FROM inbox WHERE status = 'new'").get() as any).c;
    if (
      unread >= MAX_UNREAD ||
      overLimit([
        [`user:${m.username}`, 3, 10 * 60_000],
        [`ip:${ip}`, 6, 10 * 60_000],
        ["all", 60, 60 * 60_000],
      ])
    ) {
      return res.status(429).json({ status: "error", error: "rate_limited" });
    }

    let inboxId: number;
    try {
      const inserted = messagesDb.prepare(
        `INSERT INTO inbox (username, category, details, device_id, device_model, app_version, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(m.username, m.category, details, m.deviceId, m.model, m.version, ip);
      inboxId = Number(inserted.lastInsertRowid);
    } catch (err) {
      console.error("[Inbox] salvataggio fallito:", err);
      return res.status(500).json({ status: "error", error: "server_error" });
    }

    publishToTelegram({
      kind: "request", inboxId, username: m.username, category: m.category, text: details, model: m.model,
    });

    res.status(201).json({ status: "ok" });
  });

  // Conversazioni per l'utente: i suoi messaggi e le risposte, solo dopo aver verificato la password.
  // POST perche' le credenziali non devono comparire nell'indirizzo (e quindi nei log del proxy).
  app.post("/api/contact/history", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const parsed = historySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ status: "error", error: "invalid_request" });
    const { username, password } = parsed.data;

    try {
      if (!(await authorizeUser(req, res, username, password))) return;
      const rows = messagesDb.prepare(
        `SELECT * FROM inbox WHERE username = ? ${BY_ACTIVITY} LIMIT ?`,
      ).all(username, HISTORY_ITEMS) as any[];
      const replies = messagesDb.prepare("SELECT * FROM inbox_replies WHERE inbox_id = ? ORDER BY id");
      // Solo cio' che serve all'app: niente IP, dispositivo o provenienza (pannello o Telegram).
      const items = rows.map((r) => {
        const m = toApi(r, replies.all(r.id) as ReplyRow[]);
        return {
          id: m.id, category: m.category, categoryLabel: m.categoryLabel, details: m.details, createdAt: m.createdAt,
          replies: m.replies.map((x) => ({ text: x.text, createdAt: x.createdAt, fromUser: x.source === "user" })),
        };
      });
      res.json({ status: "ok", items });
    } catch (err) {
      console.error("[Inbox] storico non disponibile:", (err as Error).message);
      res.status(500).json({ status: "error", error: "server_error" });
    }
  });

  // L'utente risponde in una sua conversazione: torna "non letta" e arriva la notifica Telegram.
  app.post("/api/contact/reply", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const parsed = userReplySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ status: "error", error: "invalid_request" });
    const { username, password, id, message } = parsed.data;

    try {
      if (!(await authorizeUser(req, res, username, password))) return;
      // La conversazione deve essere di chi scrive.
      const row = messagesDb.prepare("SELECT category FROM inbox WHERE id = ? AND username = ?").get(id, username) as
        { category: string } | undefined;
      if (!row) return res.status(404).json({ status: "error", error: "not_found" });
      if (overLimit([[`user:${username}`, 10, 10 * 60_000], ["all", 120, 60 * 60_000]])) {
        return res.status(429).json({ status: "error", error: "rate_limited" });
      }
      const replyId = messagesDb.transaction(() => {
        const inserted = messagesDb.prepare("INSERT INTO inbox_replies (inbox_id, text, source) VALUES (?, ?, 'user')")
          .run(id, message);
        messagesDb.prepare("UPDATE inbox SET status = 'new' WHERE id = ?").run(id);
        return Number(inserted.lastInsertRowid);
      })();

      publishToTelegram({ kind: "user", inboxId: id, replyId, username, category: row.category, text: message });

      res.status(201).json({ status: "ok" });
    } catch (err) {
      console.error("[Inbox] risposta dell'utente non salvata:", (err as Error).message);
      res.status(500).json({ status: "error", error: "server_error" });
    }
  });

  app.get("/api/admin/inbox", (_req, res) => {
    const rows = messagesDb.prepare(`SELECT * FROM inbox ${BY_ACTIVITY} LIMIT 1000`).all();
    const unread = (messagesDb.prepare("SELECT COUNT(*) c FROM inbox WHERE status = 'new'").get() as any).c;
    const history = new Map<number, ReplyRow[]>();
    for (const reply of messagesDb.prepare("SELECT * FROM inbox_replies ORDER BY id").all() as ReplyRow[]) {
      history.set(reply.inbox_id, [...(history.get(reply.inbox_id) ?? []), reply]);
    }
    const items = rows.map((r: any) => toApi(r, history.get(r.id) ?? []));
    res.json({ items, unread, telegram: isTelegramConfigured() });
  });

  app.put("/api/admin/inbox/:id", (req, res) => {
    const status = req.body?.status;
    if (status !== "new" && status !== "read") return res.status(400).json({ message: "Invalid status" });
    const result = messagesDb.prepare("UPDATE inbox SET status = ? WHERE id = ?").run(status, Number(req.params.id));
    if (!result.changes) return res.status(404).json({ message: "Message not found" });
    res.json({ success: true });
  });

  app.delete("/api/admin/inbox/:id", (req, res) => {
    const id = Number(req.params.id);
    // Il messaggio di risposta e' nascosto dall'elenco: si elimina insieme alla conversazione.
    const row = messagesDb.prepare("SELECT username FROM inbox WHERE id = ?").get(id) as { username: string } | undefined;
    if (row) {
      const replies = messagesDb.prepare("SELECT text FROM inbox_replies WHERE inbox_id = ?").all(id) as { text: string }[];
      removeReplyMessages(row.username, new Set(replies.map((r) => r.text)));
    }
    messagesDb.prepare("DELETE FROM inbox_replies WHERE inbox_id = ?").run(Number(req.params.id));
    messagesDb.prepare("DELETE FROM inbox WHERE id = ?").run(Number(req.params.id));
    res.status(204).send();
  });

  app.post("/api/admin/inbox/:id/reply", (req, res) => {
    const parsed = replySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Message is required (max 1000 characters)" });
    try {
      const result = replyToInbox(Number(req.params.id), parsed.data.message, "panel");
      if (!result) return res.status(404).json({ message: "Message not found" });
      res.json({ success: true, delivered: result.delivered });
    } catch (err) {
      console.error("[Inbox] risposta fallita:", err);
      res.status(500).json({ message: "Internal server error" });
    }
  });
}
