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

  const topics = useQuery<{ enabled: boolean | null; privateChat: boolean | null; problem?: "topics-off" | "not-admin" }>({
    queryKey: ["/api/admin/telegram/topics"],
    staleTime: 0,
    enabled: data?.configured === true,
  });

  const fail = (err: unknown) => toast({ title: "Error", description: errorText(err), variant: "destructive" });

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
    onSuccess: (status: TelegramStatus) => done(status, "Settings saved"),
    onError: fail,
  });

  const test = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/telegram/test", form()),
    onSuccess: () => toast({ title: "Test message sent", description: "Check Telegram on your phone." }),
    onError: fail,
  });

  const remove = useMutation({
    mutationFn: async () => (await apiRequest("DELETE", "/api/admin/telegram")).json(),
    onSuccess: (status: TelegramStatus) => done(status, "Configuration removed"),
    onError: fail,
  });

  if (isLoading) {
    return (
      <div className="p-6 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (isError || !data) return <p className="p-6 text-destructive">Could not load the configuration.</p>;

  const env = data.fromEnvironment;
  const complete = (botToken.trim() || data.hasToken) && chatId.trim();

  return (
    <div className="p-6 max-w-2xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Telegram</h1>
        <p className="text-muted-foreground">Get the messages users send from the app on your phone.</p>
        <p className="text-sm text-muted-foreground mt-1">
          To answer, write in the customer's chat or use Telegram's "Reply" on a notification: the text is delivered to the
          user. In a group, every member can read and answer; start a message with // to keep it internal.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-3">
            Configuration
            <Badge variant={data.configured ? "default" : "outline"}>
              {data.configured ? "Configured" : "Not configured"}
            </Badge>
          </CardTitle>
          {(env.botToken || env.chatId) && (
            <CardDescription>
              Some values come from server environment variables and override the ones saved here.
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="telegram-token">Bot token</Label>
            <Input
              id="telegram-token"
              type="password"
              autoComplete="new-password"
              value={botToken}
              disabled={env.botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={data.hasToken ? `Saved (${data.tokenHint}). Leave empty to keep it` : "Paste the token"}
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
              placeholder="Example: 123456789"
              data-testid="input-telegram-chat"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => save.mutate()} disabled={!complete || save.isPending} data-testid="button-telegram-save">
              {save.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Save className="w-4 h-4 mr-2" />}
              Save
            </Button>
            <Button variant="outline" onClick={() => test.mutate()} disabled={!complete || test.isPending} data-testid="button-telegram-test">
              {test.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Send className="w-4 h-4 mr-2" />}
              Send test
            </Button>
            {data.hasToken && !env.botToken && (
              <Button
                variant="ghost"
                disabled={remove.isPending}
                onClick={() => { if (window.confirm("Remove the Telegram configuration?")) remove.mutate(); }}
              >
                <Trash2 className="w-4 h-4 mr-2" />
                Remove
              </Button>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            "Send test" uses the values typed here, even before saving them.
          </p>
        </CardContent>
      </Card>

      {data.configured && topics.data && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-3">
              One chat per customer
              <Badge variant={topics.data.enabled ? "default" : "outline"}>
                {topics.data.enabled === null ? "Unknown" : topics.data.enabled ? "Enabled" : "Disabled"}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm space-y-2">
            {topics.data.enabled ? (
              <p>Each customer has a separate chat: write there to answer.</p>
            ) : topics.data.enabled === null ? (
              <p>Telegram could not be checked. Make sure the bot is a member of the chat and the chat ID is right.</p>
            ) : topics.data.problem === "not-admin" ? (
              <p>Make the bot an administrator of the group, with permission to manage topics.</p>
            ) : topics.data.privateChat ? (
              <p>
                In @BotFather open the bot settings and enable topics in private chats ("Threaded Mode"). Until then you
                get simple notifications, which you answer with "Reply".
              </p>
            ) : (
              <p>Enable "Topics" in the group settings, then paste the new chat ID here (send /id in the group).</p>
            )}
            <Button variant="outline" size="sm" onClick={() => topics.refetch()} disabled={topics.isFetching}>
              Check again
            </Button>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>How to get these values</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm font-medium mb-2">For a support team (group)</p>
          <ol className="list-decimal pl-5 space-y-2 text-sm mb-4">
            <li>Create a private Telegram group, add your colleagues and enable "Topics" in the group settings.</li>
            <li>Add your bot to the group as administrator, with permission to manage topics.</li>
            <li>Send /id in the group, paste the number above, press "Send test" and then "Save".</li>
          </ol>
          <p className="text-sm font-medium mb-2">Only for yourself (private chat)</p>
          <ol className="list-decimal pl-5 space-y-2 text-sm">
            <li>In Telegram open @BotFather, send /newbot and copy the token.</li>
            <li>Open the chat with your bot, press Start and send a message.</li>
            <li>
              Open <code className="break-all">https://api.telegram.org/bot&lt;TOKEN&gt;/getUpdates</code> in the browser with your
              token and copy the number in "chat":&#123;"id": …&#125;.
            </li>
          </ol>
        </CardContent>
      </Card>
    </div>
  );
}
