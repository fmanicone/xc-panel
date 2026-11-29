// Decide quali avvisi di scadenza creare, aggiornare o cancellare. Funzione pura: non legge e non scrive nulla.

export type PlanMessage = { id: number; username: string; message: string; status: string | null };

export type Action =
  | { type: "create"; username: string; text: string; reason: string }
  | { type: "update"; id: number; username: string; text: string; reason: string }
  | { type: "delete"; id: number; username: string; reason: string };

export type PlanOptions = {
  /** Giorni di anticipo con cui avvisare. */
  days: number;
  /** Testo dell'avviso con {username} e {date}. */
  template: string;
  /** Oggi come "AAAA-MM-GG". */
  today: string;
};

const DATE = "\\d{2}/\\d{2}/\\d{4}";
// Avvisi creati in precedenza, a mano o con altri testi.
const KNOWN = [
  new RegExp(`^\\s*Il tuo account "[^"]*" (scade|è scaduto) il ${DATE}`, "i"),
  new RegExp(`^\\s*IL TUO ACCOUNT (SCADE|È SCADUTO) IL ${DATE}`, "i"),
];
// Avviso unito alla comunicazione sulla nuova app: se si rinnova, la comunicazione resta.
const APP_NOTICE = "È DISPONIBILE LA NUOVA APP";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function templatePattern(template: string): RegExp {
  const body = escape(template.trim()).replace(/\\\{username\\\}/g, ".*?").replace(/\\\{date\\\}/g, DATE);
  return new RegExp(`^\\s*${body}\\s*$`);
}

export function isExpiryReminder(text: string, template: string): boolean {
  return KNOWN.some((r) => r.test(text)) || templatePattern(template).test(text);
}

export const renderReminder = (template: string, username: string, date: string) =>
  template.replace(/\{username\}/g, username.trim()).replace(/\{date\}/g, date);

/** "AAAAMMGG" del servizio -> data, solo se esiste davvero nel calendario. */
export function parseExpiry(raw: string): { iso: string; display: string } | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const [, y, mo, d] = m;
  const date = new Date(Date.UTC(+y, +mo - 1, +d));
  if (date.getUTCFullYear() !== +y || date.getUTCMonth() !== +mo - 1 || date.getUTCDate() !== +d) return null;
  return { iso: `${y}-${mo}-${d}`, display: `${d}/${mo}/${y}` };
}

export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export type UserState = "due" | "later" | "expired";

export function planUser(
  username: string, expiry: { iso: string; display: string }, messages: PlanMessage[], options: PlanOptions,
): { state: UserState; actions: Action[] } {
  const left = daysBetween(options.today, expiry.iso);
  // Scaduto e non rinnovato: gli avvisi restano come sono.
  if (left < 0) return { state: "expired", actions: [] };

  const reminders = messages.filter((m) => isExpiryReminder(m.message, options.template));
  const withApp = (m: PlanMessage) => m.message.includes(APP_NOTICE);
  const appPart = (m: PlanMessage) => m.message.slice(m.message.indexOf(APP_NOTICE));
  const actions: Action[] = [];

  if (left > options.days) {
    for (const m of reminders) {
      actions.push(withApp(m)
        ? { type: "update", id: m.id, username, text: appPart(m), reason: `renewed until ${expiry.display}` }
        : { type: "delete", id: m.id, username, reason: `renewed until ${expiry.display}` });
    }
    return { state: "later", actions };
  }

  // Un avviso attivo con la data giusta basta; gli altri sono superati.
  const current = reminders.find(
    (m) => m.status === "ACTIVE" && m.message.includes(expiry.display) && !/scaduto/i.test(m.message),
  );
  for (const m of reminders) {
    if (m === current) continue;
    actions.push({ type: "delete", id: m.id, username, reason: "outdated reminder" });
  }
  if (!current) {
    const combined = reminders.find(withApp);
    const text = combined
      ? `IL TUO ACCOUNT SCADE IL ${expiry.display}\nContattami per rinnovare.\n\n${appPart(combined)}`
      : renderReminder(options.template, username, expiry.display);
    actions.push({ type: "create", username, text, reason: `expires ${expiry.display}` });
  }
  return { state: "due", actions };
}
