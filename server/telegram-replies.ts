import { messagesDb } from "./sqlite";
import { botIdOf, notifyTelegram, readConfig } from "./telegram";
import { findTelegramLink, linkTelegramMessage, replyToInbox } from "./inbox";

// Risposte da Telegram: il pannello interroga il bot (long polling, non serve un indirizzo pubblico per un webhook).
// Si accettano solo messaggi dalla chat configurata, in risposta a una notifica inviata dal pannello.

const MAX_REPLY = 1000;
const POLL_SECONDS = 25;

messagesDb.exec(`
  CREATE TABLE IF NOT EXISTS telegram_offsets (bot_id TEXT PRIMARY KEY, next_update INTEGER NOT NULL);
`);

type Message = {
  message_id: number;
  text?: string;
  chat: { id: number; username?: string };
  from?: { is_bot?: boolean };
  reply_to_message?: { message_id: number };
};
type Update = { update_id: number; message?: Message };

const readOffset = (botId: string) =>
  (messagesDb.prepare("SELECT next_update FROM telegram_offsets WHERE bot_id = ?").get(botId) as
    { next_update: number } | undefined)?.next_update ?? 0;

const saveOffset = (botId: string, next: number) =>
  messagesDb.prepare("INSERT OR REPLACE INTO telegram_offsets (bot_id, next_update) VALUES (?, ?)").run(botId, next);

async function handle(botId: string, configuredChat: string, message: Message) {
  const { chat, text } = message;
  // Chiunque puo' scrivere a un bot: tutto cio' che non viene dalla chat configurata si ignora senza rispondere.
  const allowed = String(chat.id) === configuredChat ||
    (chat.username !== undefined && `@${chat.username}`.toLowerCase() === configuredChat.toLowerCase());
  if (!allowed || message.from?.is_bot) return;

  const answer = (reply: string) => notifyTelegram(reply, message.message_id);
  if (!message.reply_to_message) {
    // I comandi (/start) non richiedono risposta.
    if (text && !text.startsWith("/")) await answer("Per scrivere a un utente usa «Rispondi» sul suo messaggio.");
    return;
  }
  const inboxId = findTelegramLink(botId, String(chat.id), message.reply_to_message.message_id);
  if (inboxId === null) {
    await answer("⚠️ Non so a quale utente si riferisce questo messaggio. Rispondi dal pannello.");
    return;
  }
  const reply = text?.trim();
  if (!reply) {
    await answer("⚠️ Non inviato: si possono mandare solo messaggi di testo.");
    return;
  }
  if (reply.length > MAX_REPLY) {
    await answer(`⚠️ Non inviato: massimo ${MAX_REPLY} caratteri.`);
    return;
  }
  let result: ReturnType<typeof replyToInbox>;
  try {
    result = replyToInbox(inboxId, reply, "telegram");
  } catch (err) {
    console.error("[Telegram] risposta non salvata:", err);
    await answer("⚠️ Non inviato: errore del pannello. Riprova.");
    return;
  }
  if (!result) {
    await answer("⚠️ Non inviato: il messaggio è stato eliminato dal pannello.");
    return;
  }
  const confirmation = await answer(
    result.delivered
      ? `✅ Risposta inviata a ${result.username}.`
      : `✅ Risposta salvata per ${result.username}: la vedrà appena apre l'app.`,
  );
  // Anche rispondendo alla conferma si scrive allo stesso utente.
  linkTelegramMessage(confirmation, inboxId);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function poll() {
  let lastProblem = "";
  // Ogni errore si scrive nel log una volta sola, finche' non cambia.
  const report = (problem: string) => {
    if (problem && problem !== lastProblem) console.log(`[Telegram] ricezione risposte: ${problem}`);
    lastProblem = problem;
  };
  for (;;) {
    // Riletta a ogni giro: le modifiche dalla pagina "Telegram" valgono senza riavviare.
    const config = readConfig();
    if (!config) {
      await sleep(10_000);
      continue;
    }
    const botId = botIdOf(config.token);
    try {
      const query = new URLSearchParams({
        offset: String(readOffset(botId)),
        timeout: String(POLL_SECONDS),
        allowed_updates: JSON.stringify(["message"]),
      });
      const res = await fetch(`https://api.telegram.org/bot${config.token}/getUpdates?${query}`, {
        signal: AbortSignal.timeout((POLL_SECONDS + 10) * 1000),
      });
      const body = (await res.json()) as { ok: boolean; description?: string; result?: Update[] };
      if (!res.ok || !body.ok) {
        // 409: un webhook o un altro programma sta gia' leggendo lo stesso bot.
        report(body.description ?? `HTTP ${res.status}`);
        await sleep(30_000);
        continue;
      }
      report("");
      for (const update of body.result ?? []) {
        // Segnato prima di elaborarlo: dopo un riavvio la stessa risposta non parte due volte.
        saveOffset(botId, update.update_id + 1);
        if (!update.message) continue;
        try {
          await handle(botId, config.chatId, update.message);
        } catch (err) {
          console.error("[Telegram] messaggio non elaborato:", err);
        }
      }
    } catch (err) {
      // Solo il nome dell'errore: il messaggio puo' contenere l'URL, quindi il token.
      report(`non raggiungibile (${(err as Error).name})`);
      await sleep(10_000);
    }
  }
}

let started = false;

export function startTelegramReplies() {
  if (started) return;
  started = true;
  void poll();
}
