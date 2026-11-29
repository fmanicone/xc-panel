import fs from "fs";
import path from "path";

// Notifiche al telefono dell'amministratore. Configurazione (una delle due):
//  - variabili d'ambiente TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID
//  - file data/telegram.json: { "botToken": "...", "chatId": "..." }
// Senza configurazione non viene inviato nulla.
const CONFIG_FILE = path.join(process.cwd(), "data", "telegram.json");

function readConfig(): { token: string; chatId: string } | null {
  let token = process.env.TELEGRAM_BOT_TOKEN;
  let chatId = process.env.TELEGRAM_CHAT_ID;
  if ((!token || !chatId) && fs.existsSync(CONFIG_FILE)) {
    try {
      const file = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
      token = token || file.botToken;
      chatId = chatId || String(file.chatId ?? "");
    } catch {
      console.log("[Telegram] data/telegram.json non leggibile");
    }
  }
  return token && chatId ? { token, chatId } : null;
}

export function isTelegramConfigured(): boolean {
  return readConfig() !== null;
}

/** Non lancia mai: un problema con Telegram non deve far fallire il messaggio dell'utente. */
export async function notifyTelegram(text: string): Promise<boolean> {
  const config = readConfig();
  if (!config) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${config.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Testo semplice (niente parse_mode): il contenuto arriva dagli utenti.
      body: JSON.stringify({ chat_id: config.chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.log(`[Telegram] invio rifiutato: HTTP ${res.status}`);
    return res.ok;
  } catch (err) {
    // Non si stampa l'errore completo: l'URL contiene il token.
    console.log(`[Telegram] invio fallito: ${(err as Error).name}`);
    return false;
  }
}
