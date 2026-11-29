import { messagesDb } from "./sqlite";
import { botIdOf, isPrivateChat, notifyTelegram, readConfig, sendTelegram } from "./telegram";
import { replyToInbox } from "./inbox";
import { categoryLabel } from "./inbox-categories";
import { findTelegramLink, latestRequestOf, linkTelegramMessage, topicUser } from "./telegram-topics";

// Risposte da Telegram: il pannello interroga il bot (long polling, non serve un indirizzo pubblico per un webhook).
// Si accettano solo messaggi dalla chat configurata: scritti nella chat di un cliente (argomento), oppure in risposta
// a una notifica inviata dal pannello.

const MAX_REPLY = 1000;
const POLL_SECONDS = 25;

messagesDb.exec(`
  CREATE TABLE IF NOT EXISTS telegram_offsets (bot_id TEXT PRIMARY KEY, next_update INTEGER NOT NULL);
`);

type Message = {
  message_id: number;
  text?: string;
  chat: { id: number; username?: string };
  from?: { is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
  /** Presente quando scrive un amministratore anonimo del gruppo. */
  sender_chat?: { id: number };
  message_thread_id?: number;
  reply_to_message?: { message_id: number; forum_topic_created?: unknown; from?: { is_bot?: boolean } };
  photo?: unknown; video?: unknown; voice?: unknown; audio?: unknown; document?: unknown; sticker?: unknown;
  animation?: unknown; video_note?: unknown; contact?: unknown; location?: unknown;
};
type Update = { update_id: number; message?: Message };

const readOffset = (botId: string) =>
  (messagesDb.prepare("SELECT next_update FROM telegram_offsets WHERE bot_id = ?").get(botId) as
    { next_update: number } | undefined)?.next_update ?? 0;

const saveOffset = (botId: string, next: number) =>
  messagesDb.prepare("INSERT OR REPLACE INTO telegram_offsets (bot_id, next_update) VALUES (?, ?)").run(botId, next);

/** Nome di chi scrive, mostrato nel pannello. */
function authorOf(message: Message): string {
  const { from, sender_chat } = message;
  if (sender_chat) return "Admin";
  return [from?.first_name, from?.last_name].filter(Boolean).join(" ") || from?.username || "Admin";
}

async function handle(token: string, configuredChat: string, message: Message) {
  const botId = botIdOf(token);
  const { chat, text } = message;
  // "/id" risponde in qualunque chat con il suo numero, da incollare nella pagina Telegram del pannello.
  if (text && /^\/id(@\w+)?$/i.test(text.trim())) {
    const result = await sendTelegram(
      { token, chatId: String(chat.id) }, `Chat ID: ${chat.id}`,
      { replyTo: message.message_id, threadId: message.message_thread_id },
    );
    if (!result.ok) console.log(`[Telegram] chat ID non inviato: ${result.error}`);
    return;
  }
  // Chiunque puo' scrivere a un bot: tutto cio' che non viene dalla chat configurata si ignora senza rispondere.
  const allowed = String(chat.id) === configuredChat ||
    (chat.username !== undefined && `@${chat.username}`.toLowerCase() === configuredChat.toLowerCase());
  // Gli amministratori anonimi risultano come bot, con il gruppo stesso come mittente.
  const anonymousAdmin = message.sender_chat?.id === chat.id;
  if (!allowed || (message.from?.is_bot && !anonymousAdmin)) return;
  const group = !isPrivateChat(String(chat.id));

  const threadId = message.message_thread_id;
  const answer = (reply: string) => notifyTelegram(reply, { replyTo: message.message_id, threadId });
  // I messaggi di servizio (chat creata, rinominata...) non hanno testo ne' allegati e non richiedono risposta.
  const attachment = [
    message.photo, message.video, message.voice, message.audio, message.document, message.sticker,
    message.animation, message.video_note, message.contact, message.location,
  ].some((x) => x !== undefined);
  // "//" all'inizio = nota interna tra chi fa assistenza: non arriva al cliente.
  if ((!text && !attachment) || text?.startsWith("/")) return;

  const customer = threadId ? topicUser(botId, configuredChat, threadId) : null;
  // Dentro un argomento Telegram puo' indicare come "risposta" il messaggio che lo ha creato: non e' una scelta.
  const target = message.reply_to_message;
  const chosen = target && !target.forum_topic_created && target.message_id !== threadId ? target.message_id : null;
  const linked = chosen ? findTelegramLink(botId, String(chat.id), chosen) : null;

  let inboxId: number | null;
  if (customer) {
    // Nella chat di un cliente il testo va sempre a lui; "Rispondi" sceglie solo quale richiesta.
    const sameCustomer = linked !== null && usernameOf(linked) === customer;
    inboxId = sameCustomer ? linked : latestRequestOf(customer);
    if (inboxId === null) {
      await answer("⚠️ Not sent: this customer's requests were deleted from the panel.");
      return;
    }
  } else {
    // In un gruppo ci si scrive anche tra colleghi: si interviene solo sulle risposte ai messaggi del bot.
    if (group && !(chosen && message.reply_to_message?.from?.is_bot)) return;
    if (!chosen) {
      await answer("To write to a user open their chat, or use \"Reply\" on their message.");
      return;
    }
    inboxId = linked;
    if (inboxId === null) {
      await answer("⚠️ I don't know which user this message refers to. Reply from the panel.");
      return;
    }
  }

  const reply = text?.trim();
  if (!reply) {
    await answer("⚠️ Not sent: only text messages can be sent.");
    return;
  }
  if (reply.length > MAX_REPLY) {
    await answer(`⚠️ Not sent: ${MAX_REPLY} characters maximum.`);
    return;
  }
  let result: ReturnType<typeof replyToInbox>;
  try {
    // Scritto fuori dalla chat del cliente: va riportato anche li'.
    result = replyToInbox(inboxId, reply, "telegram", !customer, authorOf(message));
  } catch (err) {
    console.error("[Telegram] risposta non salvata:", err);
    await answer("⚠️ Not sent: panel error. Try again.");
    return;
  }
  if (!result) {
    await answer("⚠️ Not sent: the message was deleted from the panel.");
    return;
  }
  const label = categoryLabel(result.category);
  const confirmation = await answer(
    customer
      ? `✅ ${result.delivered ? "Sent" : "Saved, delivered when the app is opened"} · ${label}`
      : result.delivered
        ? `✅ Reply sent to ${result.username}.`
        : `✅ Reply saved for ${result.username}: delivered when the app is opened.`,
  );
  // Anche rispondendo alla conferma si scrive sulla stessa richiesta.
  linkTelegramMessage(confirmation, inboxId);
}

const usernameOf = (inboxId: number) =>
  (messagesDb.prepare("SELECT username FROM inbox WHERE id = ?").get(inboxId) as { username: string } | undefined)
    ?.username;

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
          await handle(config.token, config.chatId, update.message);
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
