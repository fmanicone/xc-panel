import { messagesDb } from "./sqlite";
import { categoryLabel } from "./inbox-categories";
import { botHasTopics, botIdOf, callTelegram, readConfig, sendTelegram, type SentMessage } from "./telegram";

// Con gli argomenti attivi nella chat privata del bot, ogni cliente ha la sua chat con tutta la conversazione.
// Altrimenti arrivano le notifiche semplici, alle quali si risponde con "Rispondi".

messagesDb.exec(`
  -- Notifiche collegate al messaggio ricevuto: rispondendo a una di queste si scrive all'utente.
  CREATE TABLE IF NOT EXISTS telegram_links (
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    inbox_id INTEGER NOT NULL,
    PRIMARY KEY (bot_id, chat_id, message_id)
  );
  CREATE TABLE IF NOT EXISTS telegram_topics (
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    username TEXT NOT NULL,
    thread_id INTEGER NOT NULL,
    PRIMARY KEY (bot_id, chat_id, username)
  );
`);

export function linkTelegramMessage(sent: SentMessage | null, inboxId: number) {
  if (!sent) return;
  messagesDb.prepare(
    "INSERT OR REPLACE INTO telegram_links (bot_id, chat_id, message_id, inbox_id) VALUES (?, ?, ?, ?)",
  ).run(sent.botId, sent.chatId, sent.messageId, inboxId);
}

export function findTelegramLink(botId: string, chatId: string, messageId: number): number | null {
  const row = messagesDb.prepare(
    "SELECT inbox_id FROM telegram_links WHERE bot_id = ? AND chat_id = ? AND message_id = ?",
  ).get(botId, chatId, messageId) as { inbox_id: number } | undefined;
  return row?.inbox_id ?? null;
}

export function topicUser(botId: string, chatId: string, threadId: number): string | null {
  const row = messagesDb.prepare(
    "SELECT username FROM telegram_topics WHERE bot_id = ? AND chat_id = ? AND thread_id = ?",
  ).get(botId, chatId, threadId) as { username: string } | undefined;
  return row?.username ?? null;
}

/** La richiesta in cui l'utente ha scritto per ultimo: li' va un messaggio scritto nella sua chat. */
export function latestRequestOf(username: string): number | null {
  const row = messagesDb.prepare(`
    SELECT id FROM inbox WHERE username = ?
    ORDER BY COALESCE(
      (SELECT MAX(r.created_at) FROM inbox_replies r WHERE r.inbox_id = inbox.id AND r.source = 'user'), inbox.created_at
    ) DESC, id DESC LIMIT 1
  `).get(username) as { id: number } | undefined;
  return row?.id ?? null;
}

export type ConversationEvent = {
  inboxId: number;
  username: string;
  category: string;
  text: string;
  /** request = nuova richiesta; user = risposta dell'utente; support = risposta dell'assistenza. */
  kind: "request" | "user" | "support";
  /** Riga di inbox_replies, per le risposte. */
  replyId?: number;
  model?: string;
};

const HISTORY_ENTRIES = 30;
const CHUNK = 3500;

const when = (utc: string) =>
  new Date(`${utc.replace(" ", "T")}Z`).toLocaleString("it-IT", {
    timeZone: "Europe/Rome", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });

/** Messaggi precedenti a quello in arrivo, in ordine di data, divisi in blocchi inviabili. */
function previousMessages(event: ConversationEvent): string[] {
  const requests = messagesDb.prepare(
    "SELECT id, category, details, created_at FROM inbox WHERE username = ?",
  ).all(event.username) as { id: number; category: string; details: string; created_at: string }[];
  const entries: { at: string; text: string }[] = [];
  for (const r of requests) {
    if (!(event.kind === "request" && r.id >= event.inboxId)) {
      entries.push({ at: r.created_at, text: `👤 ${categoryLabel(r.category)}\n${r.details}`.trim() });
    }
    const replies = messagesDb.prepare(
      "SELECT id, text, source, created_at FROM inbox_replies WHERE inbox_id = ? ORDER BY id",
    ).all(r.id) as { id: number; text: string; source: string | null; created_at: string }[];
    for (const x of replies) {
      if (event.replyId && x.id >= event.replyId) continue;
      const who = x.source === "user" ? "👤" : "🛠";
      entries.push({ at: x.created_at, text: `${who} ${categoryLabel(r.category)}\n${x.text}` });
    }
  }
  const lines = entries.sort((a, b) => a.at.localeCompare(b.at)).slice(-HISTORY_ENTRIES)
    .map((e) => `${when(e.at)}  ${e.text}`);
  const chunks: string[] = [];
  for (const line of lines) {
    const last = chunks[chunks.length - 1];
    if (last !== undefined && last.length + line.length + 2 <= CHUNK) chunks[chunks.length - 1] = `${last}\n\n${line}`;
    else chunks.push(chunks.length ? line.slice(0, CHUNK) : `📜 Messaggi precedenti\n\n${line}`.slice(0, CHUNK));
  }
  return chunks;
}

type Config = NonNullable<ReturnType<typeof readConfig>>;

async function createTopic(config: Config, event: ConversationEvent): Promise<number | null> {
  const created = await callTelegram<{ message_thread_id: number }>(config.token, "createForumTopic", {
    chat_id: config.chatId, name: event.username.slice(0, 128),
  });
  if (!created.ok) {
    console.log(`[Telegram] chat del cliente non creata: ${created.error}`);
    return null;
  }
  const threadId = created.result.message_thread_id;
  messagesDb.prepare(
    "INSERT OR REPLACE INTO telegram_topics (bot_id, chat_id, username, thread_id) VALUES (?, ?, ?, ?)",
  ).run(botIdOf(config.token), config.chatId, event.username, threadId);
  for (const chunk of previousMessages(event)) {
    const result = await sendTelegram(config, chunk, { threadId });
    if (!result.ok) console.log(`[Telegram] storico non inviato: ${result.error}`);
  }
  return threadId;
}

const topicText = (e: ConversationEvent) => {
  const title = categoryLabel(e.category);
  if (e.kind === "support") return `🛠 ${title}\n${e.text}`;
  const device = e.model ? `  (${e.model})` : "";
  return `👤 ${title}${device}\n${e.text}`.trim();
};

async function sendToTopic(config: Config, event: ConversationEvent): Promise<boolean> {
  const botId = botIdOf(config.token);
  const saved = messagesDb.prepare(
    "SELECT thread_id FROM telegram_topics WHERE bot_id = ? AND chat_id = ? AND username = ?",
  ).get(botId, config.chatId, event.username) as { thread_id: number } | undefined;
  let threadId = saved?.thread_id ?? (await createTopic(config, event));
  if (!threadId) return false;
  let result = await sendTelegram(config, topicText(event), { threadId });
  // Chat eliminata da Telegram: se ne crea una nuova, con lo storico.
  if (!result.ok && saved && /thread not found|topic.*(deleted|not found|invalid)/i.test(result.error)) {
    messagesDb.prepare("DELETE FROM telegram_topics WHERE bot_id = ? AND chat_id = ? AND thread_id = ?")
      .run(botId, config.chatId, threadId);
    threadId = await createTopic(config, event);
    if (!threadId) return false;
    result = await sendTelegram(config, topicText(event), { threadId });
  }
  if (!result.ok) {
    console.log(`[Telegram] invio nella chat del cliente fallito: ${result.error}`);
    return false;
  }
  linkTelegramMessage(result.sent, event.inboxId);
  return true;
}

async function deliver(event: ConversationEvent) {
  const config = readConfig();
  if (!config) return;
  // Gli argomenti si usano solo nella chat privata (ID positivo).
  if (/^\d+$/.test(config.chatId) && (await botHasTopics(config.token)) && (await sendToTopic(config, event))) return;
  // Senza chat separate si avvisa solo di cio' che scrive l'utente.
  if (event.kind === "support") return;
  const head = event.kind === "request"
    ? `📩 ${event.username}${event.model ? `  (${event.model})` : ""}`
    : `💬 ${event.username} ha risposto`;
  const result = await sendTelegram(config, [
    head,
    categoryLabel(event.category),
    event.text,
    "\n↩️ Usa «Rispondi» su questo messaggio per scrivere all'utente.",
  ].filter(Boolean).join("\n"));
  if (result.ok) linkTelegramMessage(result.sent, event.inboxId);
  else console.log(`[Telegram] invio fallito: ${result.error}`);
}

// Un invio alla volta: l'ordine resta quello degli eventi e non nascono due chat per lo stesso cliente.
let queue: Promise<unknown> = Promise.resolve();

export function publishToTelegram(event: ConversationEvent) {
  queue = queue
    .then(() => deliver(event))
    .catch((err) => console.error("[Telegram] messaggio non pubblicato:", (err as Error).message));
}
