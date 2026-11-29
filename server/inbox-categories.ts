/** Richieste che l'utente puo' scegliere in "Contattaci". */
export const CATEGORIES = {
  renew: "Voglio rinnovare",
  channel: "Un canale non funziona",
  crash: "L'app si blocca",
  contact: "Contattami",
  friend: "Presenta un amico",
} as const;

export const categoryLabel = (code: string) => CATEGORIES[code as keyof typeof CATEGORIES] ?? code;
