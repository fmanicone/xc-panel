import type { Express } from "express";
import fs from "fs";
import path from "path";
import { z } from "zod";

// Notifiche al telefono dell'amministratore. Configurazione (le variabili d'ambiente hanno la precedenza):
//  - variabili d'ambiente TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID
//  - file data/telegram.json: { "botToken": "...", "chatId": "..." }, scritto dalla pagina "Telegram" del pannello
// Senza configurazione non viene inviato nulla.
const CONFIG_FILE = path.join(process.cwd(), "data", "telegram.json");

type Config = { token: string; chatId: string };
export type SendOptions = { replyTo?: number; threadId?: number };
/** Dove e' finito un messaggio inviato: serve a riconoscere le risposte. */
export type SentMessage = { botId: string; chatId: string; messageId: number };

function readFile(): Partial<Config> {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try {
    const file = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return { token: String(file.botToken ?? ""), chatId: String(file.chatId ?? "") };
  } catch {
    console.log("[Telegram] data/telegram.json non leggibile");
    return {};
  }
}

function readParts() {
  const file = readFile();
  return {
    token: process.env.TELEGRAM_BOT_TOKEN || file.token || "",
    chatId: process.env.TELEGRAM_CHAT_ID || file.chatId || "",
  };
}

export function readConfig(): Config | null {
  const { token, chatId } = readParts();
  return token && chatId ? { token, chatId } : null;
}

export function isTelegramConfigured(): boolean {
  return readConfig() !== null;
}

/** La parte del token prima dei due punti identifica il bot e non e' segreta. */
export const botIdOf = (token: string) => token.split(":")[0];

type CallResult<T> = { ok: true; result: T } | { ok: false; error: string };

/** Chiamata alla Bot API. Non lancia mai; il motivo di un errore non contiene il token. */
export async function callTelegram<T>(token: string, method: string, body: object = {}): Promise<CallResult<T>> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; description?: string; result?: T } | null;
    if (res.ok && json?.ok) return { ok: true, result: json.result as T };
    return { ok: false, error: json?.description ?? `HTTP ${res.status}` };
  } catch (err) {
    // Non si usa il messaggio dell'errore: puo' contenere l'URL, quindi il token.
    return { ok: false, error: `non raggiungibile (${(err as Error).name})` };
  }
}

export async function sendTelegram(
  config: Config, text: string, options: SendOptions = {},
): Promise<{ ok: true; sent: SentMessage | null } | { ok: false; error: string }> {
  const result = await callTelegram<{ message_id?: number; chat?: { id?: number } }>(config.token, "sendMessage", {
    chat_id: config.chatId,
    // Testo semplice (niente parse_mode): il contenuto arriva dagli utenti.
    text,
    disable_web_page_preview: true,
    ...(options.threadId ? { message_thread_id: options.threadId } : {}),
    ...(options.replyTo
      ? { reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true } }
      : {}),
  });
  if (!result.ok) return result;
  const messageId = result.result.message_id;
  const chatId = result.result.chat?.id;
  const sent = messageId && chatId ? { botId: botIdOf(config.token), chatId: String(chatId), messageId } : null;
  return { ok: true, sent };
}

/** Un problema con Telegram non deve far fallire il messaggio dell'utente. */
export async function notifyTelegram(text: string, options: SendOptions = {}): Promise<SentMessage | null> {
  const config = readConfig();
  if (!config) return null;
  const result = await sendTelegram(config, text, options);
  if (!result.ok) {
    console.log(`[Telegram] invio fallito: ${result.error}`);
    return null;
  }
  return result.sent;
}

/** Vero se in @BotFather sono attivi gli argomenti nella chat privata del bot. */
export async function botHasTopics(token: string): Promise<boolean | null> {
  const me = await callTelegram<{ has_topics_enabled?: boolean }>(token, "getMe");
  return me.ok ? me.result.has_topics_enabled === true : null;
}

const tokenSchema = z.string().trim().regex(/^\d+:[A-Za-z0-9_-]{20,}$/, "Token non valido: copialo per intero da @BotFather");
const chatIdSchema = z.string().trim().regex(/^(-?\d+|@[A-Za-z0-9_]{5,})$/, "Chat ID non valido: è un numero, ad esempio 123456789");

// Campo vuoto = si usa il valore gia' salvato (il token non viene mai rimandato al browser).
const formSchema = z.object({
  botToken: z.union([z.literal(""), tokenSchema]).optional().default(""),
  chatId: z.union([z.literal(""), chatIdSchema]).optional().default(""),
});

function status() {
  const { token, chatId } = readParts();
  return {
    configured: Boolean(token && chatId),
    hasToken: Boolean(token),
    // Solo le ultime 4 cifre, per riconoscere quale token e' salvato.
    tokenHint: token ? `…${token.slice(-4)}` : "",
    chatId,
    fromEnvironment: {
      botToken: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      chatId: Boolean(process.env.TELEGRAM_CHAT_ID),
    },
  };
}

/** Le rotte /api/admin sono protette dal middleware di autenticazione registrato in routes.ts. */
export function registerTelegramRoutes(app: Express) {
  app.get("/api/admin/telegram", (_req, res) => {
    res.json(status());
  });

  // Chat separate per cliente: possibili solo in chat privata con gli argomenti attivi.
  app.get("/api/admin/telegram/topics", async (_req, res) => {
    const config = readConfig();
    if (!config) return res.json({ enabled: null, privateChat: null });
    res.json({ enabled: await botHasTopics(config.token), privateChat: /^\d+$/.test(config.chatId) });
  });

  app.put("/api/admin/telegram", (req, res) => {
    const parsed = formSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0].message });
    const saved = readFile();
    const botToken = parsed.data.botToken || saved.token || "";
    const chatId = parsed.data.chatId || saved.chatId || "";
    if (!(botToken || process.env.TELEGRAM_BOT_TOKEN) || !(chatId || process.env.TELEGRAM_CHAT_ID)) {
      return res.status(400).json({ message: "Inserisci sia il token sia il chat ID" });
    }
    try {
      fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
      fs.writeFileSync(CONFIG_FILE, JSON.stringify({ botToken, chatId }, null, 2), { mode: 0o600 });
      // mode vale solo alla creazione: si impone anche su un file gia' esistente.
      fs.chmodSync(CONFIG_FILE, 0o600);
    } catch (err) {
      console.error("[Telegram] salvataggio fallito:", (err as Error).message);
      return res.status(500).json({ message: "Impossibile scrivere data/telegram.json" });
    }
    res.json(status());
  });

  app.delete("/api/admin/telegram", (_req, res) => {
    try {
      fs.rmSync(CONFIG_FILE, { force: true });
    } catch (err) {
      console.error("[Telegram] rimozione fallita:", (err as Error).message);
      return res.status(500).json({ message: "Impossibile rimuovere data/telegram.json" });
    }
    res.json(status());
  });

  // Prova con i valori scritti nel modulo (anche non ancora salvati), completati da quelli in uso.
  app.post("/api/admin/telegram/test", async (req, res) => {
    const parsed = formSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0].message });
    const current = readParts();
    const token = parsed.data.botToken || current.token;
    const chatId = parsed.data.chatId || current.chatId;
    if (!token || !chatId) return res.status(400).json({ message: "Inserisci sia il token sia il chat ID" });
    const result = await sendTelegram({ token, chatId }, "✅ Prova dal pannello XCIPTV: le notifiche funzionano.");
    if (!result.ok) return res.status(502).json({ message: `Telegram ha rifiutato l'invio: ${result.error}` });
    res.json({ success: true });
  });
}
