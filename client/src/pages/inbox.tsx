import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Link } from "wouter";
import { Check, Loader2, Reply, Search, Trash2, User } from "lucide-react";

export type InboxItem = {
  id: number;
  username: string;
  category: string;
  categoryLabel: string;
  details: string;
  deviceModel: string;
  appVersion: string;
  status: "new" | "read";
  replies: { text: string; source: "panel" | "telegram" | "user" | null; createdAt: string | null }[];
  createdAt: string | null;
};

export type InboxData = { items: InboxItem[]; unread: number; telegram: boolean };

export const INBOX_KEY = ["/api/admin/inbox"];

const SOURCES = { panel: "Assistenza (da pannello)", telegram: "Assistenza (da Telegram)" };

const formatDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" }) : "";

export default function InboxPage() {
  const { toast } = useToast();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [replyTo, setReplyTo] = useState<InboxItem | null>(null);
  const [replyText, setReplyText] = useState("");

  const { data, isLoading, isError } = useQuery<InboxData>({
    queryKey: INBOX_KEY,
    refetchInterval: 30_000,
    staleTime: 0,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: INBOX_KEY });
  const fail = (description: string) => () => toast({ title: "Errore", description, variant: "destructive" });

  const setStatus = useMutation({
    mutationFn: (v: { id: number; status: "new" | "read" }) =>
      apiRequest("PUT", `/api/admin/inbox/${v.id}`, { status: v.status }),
    onSuccess: refresh,
    onError: fail("Aggiornamento non riuscito"),
  });

  const remove = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/admin/inbox/${id}`),
    onSuccess: refresh,
    onError: fail("Eliminazione non riuscita"),
  });

  const reply = useMutation({
    mutationFn: async (v: { id: number; message: string }) => {
      const res = await apiRequest("POST", `/api/admin/inbox/${v.id}/reply`, { message: v.message });
      return (await res.json()) as { delivered: boolean };
    },
    onSuccess: ({ delivered }) => {
      toast({
        title: "Risposta salvata",
        description: delivered ? "Inviata subito al dispositivo" : "L'utente la vedrà appena apre l'app",
      });
      setReplyTo(null);
      setReplyText("");
      refresh();
    },
    onError: fail("Invio della risposta non riuscito"),
  });

  if (isLoading) {
    return (
      <div className="p-6 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const items = (data?.items ?? []).filter(
    (m) =>
      m.username.toLowerCase().includes(search.toLowerCase()) && (filter === "all" || m.status === filter),
  );

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Messaggi ricevuti</h1>
        <p className="text-muted-foreground">
          Messaggi inviati dagli utenti dall'app. Lo username è quello dichiarato dall'app e non è verificato.
        </p>
        {data && !data.telegram && (
          <p className="text-sm text-muted-foreground mt-1">
            Notifiche Telegram non configurate.{" "}
            <Link href="/telegram" className="underline">Configurale qui</Link>.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            className="pl-9"
            placeholder="Cerca username..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            data-testid="input-inbox-search"
          />
        </div>
        <Select value={filter} onValueChange={setFilter}>
          <SelectTrigger className="w-[160px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Tutti</SelectItem>
            <SelectItem value="new">Non letti</SelectItem>
            <SelectItem value="read">Letti</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {isError && <p className="text-destructive">Impossibile caricare i messaggi.</p>}
      {!isError && items.length === 0 && <p className="text-muted-foreground">Nessun messaggio.</p>}

      <div className="space-y-3">
        {items.map((m) => (
          <Card key={m.id} className={m.status === "new" ? "border-primary" : undefined}>
            <CardContent className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <User className="w-4 h-4 text-primary" />
                  <span className="font-medium">{m.username}</span>
                  {m.status === "new" && <Badge>Nuovo</Badge>}
                </div>
                <span className="text-xs text-muted-foreground">
                  {[formatDate(m.createdAt), m.deviceModel, m.appVersion].filter(Boolean).join(" · ")}
                </span>
              </div>
              <div className="text-sm">
                <p className="font-medium">{m.categoryLabel}</p>
                {m.details && <p className="whitespace-pre-wrap break-words">{m.details}</p>}
              </div>
              {m.replies.length > 0 && (
                <div className="border-l-2 pl-3 space-y-2" data-testid="inbox-replies">
                  {m.replies.map((r, index) => (
                    <div key={index} className={r.source === "user" ? "text-sm rounded-md bg-muted p-2" : "text-sm"}>
                      <p className="text-xs text-muted-foreground">
                        {[
                          formatDate(r.createdAt),
                          r.source === "user" ? m.username : r.source ? SOURCES[r.source] : "Assistenza",
                        ].filter(Boolean).join(" · ")}
                      </p>
                      <p className="whitespace-pre-wrap break-words">{r.text}</p>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => { setReplyTo(m); setReplyText(""); }}>
                  <Reply className="w-4 h-4 mr-2" />
                  Rispondi
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setStatus.mutate({ id: m.id, status: m.status === "new" ? "read" : "new" })}
                >
                  <Check className="w-4 h-4 mr-2" />
                  {m.status === "new" ? "Segna come letto" : "Segna come non letto"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => { if (window.confirm(`Eliminare il messaggio di ${m.username}?`)) remove.mutate(m.id); }}
                >
                  <Trash2 className="w-4 h-4 mr-2" />
                  Elimina
                </Button>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Dialog open={replyTo !== null} onOpenChange={(open) => !open && setReplyTo(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rispondi a {replyTo?.username}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-4">
            <p className="text-sm text-muted-foreground">
              La risposta diventa il messaggio mostrato all'utente, al posto di quello che vede ora.
            </p>
            <Textarea
              rows={4}
              maxLength={1000}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder="Scrivi la risposta..."
              data-testid="input-inbox-reply"
            />
            <Button
              className="w-full"
              disabled={!replyText.trim() || reply.isPending}
              onClick={() => replyTo && reply.mutate({ id: replyTo.id, message: replyText.trim() })}
            >
              {reply.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              Invia risposta
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
