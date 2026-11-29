import { storage } from "./storage";

// Verifica di username e password sui server IPTV configurati nel pannello. L'indirizzo non si accetta mai dal client:
// un server scelto da chi chiede potrebbe confermare qualsiasi password. Le credenziali non si salvano e non si loggano.

export type PortalCheck = "ok" | "denied" | "unavailable";

function portalUrls(): string[] {
  const settings: any = storage.getSettings();
  const urls = [1, 2, 3, 4, 5]
    .map((i) => String(settings?.[`portal${i}Url`] ?? "").trim())
    .filter((u) => u && u !== "0" && u.toLowerCase() !== "no")
    .map((u) => (/^https?:\/\//i.test(u) ? u : `http://${u}`))
    .map((u) => u.replace(/\/(player_api\.php.*)?$/i, ""));
  return Array.from(new Set(urls));
}

async function checkOn(base: string, username: string, password: string): Promise<PortalCheck> {
  try {
    const query = new URLSearchParams({ username, password });
    const res = await fetch(`${base}/player_api.php?${query}`, {
      headers: { "User-Agent": "XCIPTV" },
      signal: AbortSignal.timeout(8_000),
    });
    // Alcuni server rispondono 401/403 alle credenziali errate.
    if (res.status === 401 || res.status === 403) return "denied";
    if (!res.ok) return "unavailable";
    const body = (await res.json()) as { user_info?: { auth?: unknown } };
    // auth = 1 anche con abbonamento scaduto: lo storico resta leggibile.
    return String(body?.user_info?.auth) === "1" ? "ok" : "denied";
  } catch {
    return "unavailable";
  }
}

export async function checkCredentials(username: string, password: string): Promise<PortalCheck> {
  const results = await Promise.all(portalUrls().map((url) => checkOn(url, username, password)));
  if (results.includes("ok")) return "ok";
  return results.includes("denied") ? "denied" : "unavailable";
}
