import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { INBOX_KEY } from "@/pages/inbox";
import { Loader2, Save, Send, Trash2 } from "lucide-react";

type TelegramStatus = {
  configured: boolean;
  hasToken: boolean;
  tokenHint: string;
  chatId: string;
  fromEnvironment: { botToken: boolean; chatId: boolean };
};

const KEY = ["/api/admin/telegram"];

// apiRequest lancia "400: {"message":"..."}": si mostra solo il messaggio del server.
function errorText(err: unknown): string {
  const raw = (err as Error).message.replace(/^\d+:\s*/, "");
  try {
    return JSON.parse(raw).message ?? raw;
  } catch {
    return raw;
  }
}

export default function TelegramPage() {
  const { toast } = useToast();
  const [botToken, setBotToken] = useState("");
  const [chatId, setChatId] = useState("");

  const { data, isLoading, isError } = useQuery<TelegramStatus>({ queryKey: KEY, staleTime: 0 });

  useEffect(() => {
    if (data) setChatId(data.chatId);
  }, [data?.chatId]);

  const topics = useQuery<{ enabled: boolean | null; privateChat: boolean | null }>({
    queryKey: ["/api/admin/telegram/topics"],
    staleTime: 0,
    enabled: data?.configured === true,
  });

  const fail = (err: unknown) => toast({ title: "Errore", description: errorText(err), variant: "destructive" });

  const done = (status: TelegramStatus, title: string) => {
    queryClient.setQueryData(KEY, status);
    queryClient.invalidateQueries({ queryKey: INBOX_KEY });
    queryClient.invalidateQueries({ queryKey: ["/api/admin/telegram/topics"] });
    setBotToken("");
    setChatId(status.chatId);
    toast({ title });
  };

  const form = () => ({ botToken: botToken.trim(), chatId: chatId.trim() });

  const save = useMutation({
    mutationFn: async () => (await apiRequest("PUT", "/api/admin/telegram", form())).json(),
    onSuccess: (status: TelegramStatus) => done(status, "Impostazioni salvate"),
    onError: fail,
  });

  const test = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/telegram/test", form()),
    onSuccess: () => toast({ title: "Messaggio di prova inviato", description: "Controlla Telegram sul telefono." }),
    onError: fail,
  });

  const remove = useMutation({
    mutationFn: async () => (await apiRequest("DELETE", "/api/admin/telegram")).json(),
    onSuccess: (status: TelegramStatus) => done(status, "Configurazione rimossa"),
    onError: fail,
  });

  if (isLoading) {
    return (
      <div className="p-6 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (isError || !data) return <p className="p-6 text-destructive">Impossibile caricare la configurazione.</p>;

  const env = data.fromEnvironment;
  const complete = (botToken.trim() || data.hasToken) && chatId.trim();

  return (
    <div className="p-6 max-w-2xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Telegram</h1>
        <p className="text-muted-foreground">Ricevi sul telefono i messaggi che gli utenti inviano dall'app.</p>
        <p className="text-sm text-muted-foreground mt-1">
          Per rispondere usa "Rispondi" di Telegram sulla notifica: il testo arriva all'utente. In un gruppo può farlo
          qualsiasi membro.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-3">
            Configurazione
            <Badge variant={data.configured ? "default" : "outline"}>
              {data.configured ? "Configurato" : "Non configurato"}
            </Badge>
          </CardTitle>
          {(env.botToken || env.chatId) && (
            <CardDescription>
              Alcuni valori arrivano dalle variabili d'ambiente del server e hanno la precedenza su quelli salvati qui.
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="telegram-token">Token del bot</Label>
            <Input
              id="telegram-token"
              type="password"
              autoComplete="new-password"
              value={botToken}
              disabled={env.botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={data.hasToken ? `Salvato (${data.tokenHint}). Lascia vuoto per non cambiarlo` : "Incolla il token"}
              data-testid="input-telegram-token"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="telegram-chat">Chat ID</Label>
            <Input
              id="telegram-chat"
              value={chatId}
              disabled={env.chatId}
              onChange={(e) => setChatId(e.target.value)}
              placeholder="Esempio: 123456789"
              data-testid="input-telegram-chat"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => save.mutate()} disabled={!complete || save.isPending} data-testid="button-telegram-save">
              {save.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Save className="w-4 h-4 mr-2" />}
              Salva
            </Button>
            <Button variant="outline" onClick={() => test.mutate()} disabled={!complete || test.isPending} data-testid="button-telegram-test">
              {test.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Send className="w-4 h-4 mr-2" />}
              Invia prova
            </Button>
            {data.hasToken && !env.botToken && (
              <Button
                variant="ghost"
                disabled={remove.isPending}
                onClick={() => { if (window.confirm("Rimuovere la configurazione Telegram?")) remove.mutate(); }}
              >
                <Trash2 className="w-4 h-4 mr-2" />
                Rimuovi
              </Button>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            "Invia prova" usa i valori scritti qui anche se non li hai ancora salvati.
          </p>
        </CardContent>
      </Card>

      {data.configured && topics.data && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-3">
              Una chat per cliente
              <Badge variant={topics.data.enabled && topics.data.privateChat ? "default" : "outline"}>
                {topics.data.enabled === null ? "Non verificabile" : topics.data.enabled && topics.data.privateChat ? "Attiva" : "Non attiva"}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm space-y-2">
            {topics.data.privateChat === false ? (
              <p>Funziona solo con la chat ID della tua chat privata con il bot (un numero senza segno meno).</p>
            ) : topics.data.enabled ? (
              <p>Ogni cliente ha la sua chat con il bot: scrivi lì per rispondergli.</p>
            ) : (
              <p>
                In @BotFather apri le impostazioni del bot e attiva gli argomenti per le chat private ("Threaded Mode").
                Finché non è attiva arrivano le notifiche semplici, a cui rispondere con "Rispondi".
              </p>
            )}
            <Button variant="outline" size="sm" onClick={() => topics.refetch()} disabled={topics.isFetching}>
              Ricontrolla
            </Button>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Come ottenere i dati</CardTitle>
        </CardHeader>
        <CardContent>
          <ol className="list-decimal pl-5 space-y-2 text-sm">
            <li>Su Telegram apri @BotFather, invia /newbot e copia il token.</li>
            <li>Apri la chat del tuo bot, premi Avvia e scrivi un messaggio.</li>
            <li>
              Apri nel browser <code className="break-all">https://api.telegram.org/bot&lt;TOKEN&gt;/getUpdates</code> con il tuo
              token e copia il numero in "chat":&#123;"id": …&#125;.
            </li>
          </ol>
        </CardContent>
      </Card>
    </div>
  );
}
