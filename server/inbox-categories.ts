/** Richieste che l'utente puo' scegliere in "Contattaci". Le app traducono dal codice. */
export const CATEGORIES = {
  renew: "I want to renew",
  channel: "A channel is not working",
  crash: "The app freezes",
  contact: "Please contact me",
  friend: "Refer a friend",
} as const;

export const categoryLabel = (code: string) => CATEGORIES[code as keyof typeof CATEGORIES] ?? code;
