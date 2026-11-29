import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Eye, Loader2, Play, Save } from "lucide-react";

type RunResult = {
  at: string; applied: boolean; users: number;
  due: number; later: number; expired: number; noDate: number; errors: number;
  created: number; updated: number; deleted: number;
  aborted?: string;
  actions: { type: "create" | "update" | "delete"; username: string; reason: string }[];
};

type Settings = { enabled: boolean; serviceUrl: string; days: number; hour: number; template: string };
type Status = Settings & { running: boolean; lastResult: RunResult | null };

const KEY = ["/api/admin/expiry"];
const ACTIONS = { create: "Create", update: "Update", delete: "Delete" };

function errorText(err: unknown): string {
  const raw = (err as Error).message.replace(/^\d+:\s*/, "");
  try {
    return JSON.parse(raw).message ?? raw;
  } catch {
    return raw;
  }
}

function Result({ title, result }: { title: string; result: RunResult }) {
  return (
    <Card data-testid="expiry-result">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{new Date(result.at).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {result.aborted && <p className="text-destructive">{result.aborted}</p>}
        <p>
          {result.users} users checked: {result.due} expiring soon, {result.later} not due yet, {result.expired} expired,{" "}
          {result.noDate} without a date, {result.errors} service errors.
        </p>
        <p className="font-medium">
          {result.applied ? "Done" : "To do"}: {result.created} to create, {result.updated} to update, {result.deleted} to
          delete.
        </p>
        {result.actions.length > 0 && (
          <div className="max-h-80 overflow-auto rounded-md border">
            <table className="w-full">
              <tbody>
                {result.actions.map((a, i) => (
                  <tr key={i} className="border-b last:border-0">
                    <td className="px-3 py-1">{ACTIONS[a.type]}</td>
                    <td className="px-3 py-1 font-medium">{a.username}</td>
                    <td className="px-3 py-1 text-muted-foreground">{a.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function ExpiryPage() {
  const { toast } = useToast();
  const [form, setForm] = useState<Settings | null>(null);
  const [preview, setPreview] = useState<RunResult | null>(null);
  const { data, isLoading, isError } = useQuery<Status>({ queryKey: KEY, staleTime: 0 });

  useEffect(() => {
    if (data && !form) {
      const { enabled, serviceUrl, days, hour, template } = data;
      setForm({ enabled, serviceUrl, days, hour, template });
    }
  }, [data, form]);

  const fail = (err: unknown) => toast({ title: "Error", description: errorText(err), variant: "destructive" });

  const save = useMutation({
    mutationFn: async (settings: Settings) => (await apiRequest("PUT", "/api/admin/expiry", settings)).json(),
    onSuccess: (status: Status) => {
      queryClient.setQueryData(KEY, status);
      setPreview(null);
      toast({ title: "Settings saved" });
    },
    onError: fail,
  });

  const execute = useMutation({
    mutationFn: async (apply: boolean) =>
      (await (await apiRequest("POST", `/api/admin/expiry/${apply ? "run" : "preview"}`)).json()) as RunResult,
    onSuccess: (result, apply) => {
      setPreview(apply ? null : result);
      if (apply) queryClient.invalidateQueries({ queryKey: KEY });
    },
    onError: fail,
  });

  if (isLoading || (data && !form)) {
    return (
      <div className="p-6 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (isError || !data || !form) return <p className="p-6 text-destructive">Could not load the settings.</p>;

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setForm({ ...form, [key]: value });
  // Anteprima ed esecuzione usano le impostazioni salvate.
  const dirty = (Object.keys(form) as (keyof Settings)[]).some((k) => form[k] !== data[k]);

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Expiry reminders</h1>
        <p className="text-muted-foreground">
          Every day, reads each user's expiry date and creates, updates or removes the reminder messages.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Settings</CardTitle>
          <CardDescription>
            Users without a date are left alone. Expired users keep their messages. Messages that are not expiry reminders
            are never changed.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <Label htmlFor="expiry-enabled">Run automatically every day</Label>
            <Switch id="expiry-enabled" checked={form.enabled} onCheckedChange={(v) => set("enabled", v)} data-testid="switch-expiry-enabled" />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="expiry-days">Days of notice</Label>
              <Input id="expiry-days" type="number" min={1} max={365} value={form.days} onChange={(e) => set("days", Number(e.target.value))} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="expiry-hour">Hour of the daily run (Italian time, 0-23)</Label>
              <Input id="expiry-hour" type="number" min={0} max={23} value={form.hour} onChange={(e) => set("hour", Number(e.target.value))} />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="expiry-url">Date service address</Label>
            <Input
              id="expiry-url"
              value={form.serviceUrl}
              onChange={(e) => set("serviceUrl", e.target.value)}
              placeholder="https://example.com/expiry?username={username}"
              data-testid="input-expiry-url"
            />
            <p className="text-sm text-muted-foreground">
              It must answer with the date as YYYYMMDD, or with nothing when the date is unknown.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="expiry-text">Reminder text ({"{username}"} and {"{date}"} are replaced)</Label>
            <Textarea id="expiry-text" rows={4} value={form.template} onChange={(e) => set("template", e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => save.mutate(form)} disabled={!dirty || save.isPending} data-testid="button-expiry-save">
              <Save className="w-4 h-4 mr-2" />
              Save
            </Button>
            <Button variant="outline" onClick={() => execute.mutate(false)} disabled={dirty || !data.serviceUrl || execute.isPending} data-testid="button-expiry-preview">
              {execute.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Eye className="w-4 h-4 mr-2" />}
              Preview
            </Button>
            <Button
              variant="outline"
              disabled={dirty || !data.serviceUrl || execute.isPending}
              onClick={() => { if (window.confirm("Create, update and delete the reminder messages now?")) execute.mutate(true); }}
              data-testid="button-expiry-run"
            >
              <Play className="w-4 h-4 mr-2" />
              Run now
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">
            Preview changes nothing.{" "}
            {dirty ? "Save the settings first." : data.serviceUrl ? "It can take up to a minute." : "Enter the date service address first."}
          </p>
        </CardContent>
      </Card>

      {preview && <Result title="Preview" result={preview} />}
      {data.lastResult && <Result title="Last run" result={data.lastResult} />}
    </div>
  );
}
