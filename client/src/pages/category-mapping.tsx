import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { ArrowDown, ArrowUp, ChevronsUp, Download, Save } from "lucide-react";

type Kind = "vod" | "series";
type Action = "merge" | "keep" | "hide";
type Cat = { id: string; name: string };
type Fetched = { items: Cat[]; error?: string };
type Entry = { kind: Kind; customId: string; customName: string; action: Action; targetId: string | null; targetName: string | null };
type Rule = { action: Action; targetId: string };
type Data = Record<Kind, { main: Fetched; custom: Fetched }>;

type OrderItem = { id: string; name: string };
const norm = (s: string) => s.trim().toLowerCase();
const LABEL: Record<Kind, string> = { vod: "Movies", series: "Series" };

/**
 * Category mapping for the CUSTOM VOD / SERIES PORTAL: for every category of the custom portal, merge it into a
 * category of the main server (Portal 1), keep it separate or hide it. The apps receive it in the licence response
 * ("catmap" block) and apply it when they add the custom portal's movies and series to the catalogue.
 */
export default function CategoryMappingPage() {
  const { toast } = useToast();
  const [testUser, setTestUser] = useState("");
  const [testPass, setTestPass] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const [unmapped, setUnmapped] = useState<"name" | "keep">("name");
  const [saved, setSaved] = useState<Entry[]>([]);
  const [data, setData] = useState<Data | null>(null);
  const [rules, setRules] = useState<Record<Kind, Record<string, Rule>>>({ vod: {}, series: {} });
  const [busy, setBusy] = useState(false);
  // Order chosen so far (ids as the apps use them: Portal 1 ids as they are, custom portal ones as "x_<id>").
  const [orderIds, setOrderIds] = useState<Record<Kind, string[]>>({ vod: [], series: [] });

  useEffect(() => { load(); }, []);

  async function load() {
    try {
      const d = await (await apiRequest("GET", "/api/admin/category-map")).json();
      setTestUser(d.config.testUser);
      setHasPassword(d.config.hasPassword);
      setUnmapped(d.config.unmapped);
      setSaved(d.entries);
    } catch {
      toast({ title: "Error", description: "Could not load the category mapping", variant: "destructive" });
    }
  }

  async function saveConfig() {
    setBusy(true);
    try {
      const d = await (await apiRequest("PUT", "/api/admin/category-map/config", { testUser, testPass, unmapped })).json();
      setHasPassword(d.config.hasPassword);
      setTestPass("");
      toast({ title: "Saved", description: "Test user and default behaviour saved" });
    } catch (e: any) {
      toast({ title: "Error", description: String(e?.message ?? e), variant: "destructive" });
    } finally { setBusy(false); }
  }

  /** Rules shown for a kind: saved ones first, then "merge" when the main server has a category with the same name. */
  function initialRules(kind: Kind, d: Data, entries: Entry[]): Record<string, Rule> {
    const out: Record<string, Rule> = {};
    const byName = new Map(d[kind].main.items.map((c) => [norm(c.name), c.id]));
    for (const c of d[kind].custom.items) {
      const s = entries.find((e) => e.kind === kind && e.customId === c.id);
      if (s) { out[c.id] = { action: s.action, targetId: s.targetId ?? "" }; continue; }
      const same = byName.get(norm(c.name));
      out[c.id] = same ? { action: "merge", targetId: same } : { action: "keep", targetId: "" };
    }
    return out;
  }

  async function fetchCategories() {
    setBusy(true);
    try {
      // The server uses the saved credentials: save them first if they were just typed.
      await apiRequest("PUT", "/api/admin/category-map/config", { testUser, testPass, unmapped });
      setHasPassword(true);
      setTestPass("");
      const d = await (await apiRequest("POST", "/api/admin/category-map/fetch")).json();
      setSaved(d.entries);
      setData(d);
      setOrderIds({ vod: (d.order?.vod ?? []).map((o: OrderItem) => o.id), series: (d.order?.series ?? []).map((o: OrderItem) => o.id) });
      setRules({ vod: initialRules("vod", d, d.entries), series: initialRules("series", d, d.entries) });
    } catch (e: any) {
      toast({ title: "Error", description: String(e?.message ?? e), variant: "destructive" });
    } finally { setBusy(false); }
  }

  function setRule(kind: Kind, id: string, patch: Partial<Rule>) {
    setRules((r) => ({ ...r, [kind]: { ...r[kind], [id]: { ...r[kind][id], ...patch } } }));
  }

  /** Categories the apps will show for a kind: all of Portal 1 plus the custom ones kept separate (merged/hidden ones are not listed). */
  function displayedOrder(kind: Kind): OrderItem[] {
    if (!data) return [];
    const avail: OrderItem[] = data[kind].main.items.map((c) => ({ id: c.id, name: c.name }));
    for (const c of data[kind].custom.items) if (rules[kind][c.id]?.action === "keep") avail.push({ id: `x_${c.id}`, name: c.name.trim() });
    const byId = new Map(avail.map((a) => [a.id, a]));
    const out: OrderItem[] = [];
    for (const id of orderIds[kind]) { const a = byId.get(id); if (a) { out.push(a); byId.delete(id); } }
    for (const a of avail) if (byId.has(a.id)) out.push(a);
    return out;
  }

  function moveItem(kind: Kind, index: number, to: number) {
    const list = displayedOrder(kind);
    if (to < 0 || to >= list.length || to === index) return;
    const [it] = list.splice(index, 1);
    list.splice(to, 0, it);
    setOrderIds((o) => ({ ...o, [kind]: list.map((x) => x.id) }));
  }

  async function saveOrder(kind: Kind, reset = false) {
    const items = reset ? [] : displayedOrder(kind);
    setBusy(true);
    try {
      await apiRequest("PUT", "/api/admin/category-order", { kind, items });
      if (reset) setOrderIds((o) => ({ ...o, [kind]: [] }));
      toast({ title: "Saved", description: reset ? "Order reset to the server's order" : "Apps receive the new order the next time they read the configuration" });
    } catch (e: any) {
      toast({ title: "Error", description: String(e?.message ?? e), variant: "destructive" });
    } finally { setBusy(false); }
  }

  const missingTarget = useMemo(() => {
    if (!data) return 0;
    let n = 0;
    (["vod", "series"] as Kind[]).forEach((k) => data[k].custom.items.forEach((c) => {
      const r = rules[k][c.id];
      if (r?.action === "merge" && !r.targetId) n++;
    }));
    return n;
  }, [data, rules]);

  async function saveMapping() {
    if (!data) return;
    const entries: Entry[] = [];
    (["vod", "series"] as Kind[]).forEach((k) => {
      if (data[k].custom.error) return; // nothing was loaded for this kind: leave its saved rules as they are
      const mainName = new Map(data[k].main.items.map((c) => [c.id, c.name]));
      data[k].custom.items.forEach((c) => {
        const r = rules[k][c.id];
        if (!r) return;
        entries.push({ kind: k, customId: c.id, customName: c.name, action: r.action, targetId: r.action === "merge" ? r.targetId : null, targetName: r.action === "merge" ? mainName.get(r.targetId) ?? "" : null });
      });
    });
    setBusy(true);
    try {
      const d = await (await apiRequest("PUT", "/api/admin/category-map", { entries })).json();
      setSaved(d.entries);
      toast({ title: "Saved", description: "Apps receive the mapping the next time they read the configuration" });
    } catch (e: any) {
      toast({ title: "Error", description: String(e?.message ?? e), variant: "destructive" });
    } finally { setBusy(false); }
  }

  const renderKind = (kind: Kind) => {
    if (!data) return null;
    const { main, custom } = data[kind];
    return (
      <div className="space-y-3">
        {main.error && <p className="text-sm text-destructive">Main server (Portal 1): {main.error}</p>}
        {custom.error && <p className="text-sm text-destructive">Custom portal: {custom.error}</p>}
        {!custom.error && custom.items.length === 0 && <p className="text-sm text-muted-foreground">The custom portal has no categories.</p>}
        {custom.items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Custom portal category</TableHead>
                <TableHead className="w-48">Action</TableHead>
                <TableHead>Merge into (Portal 1)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {custom.items.map((c) => {
                const r = rules[kind][c.id] ?? { action: "keep" as Action, targetId: "" };
                const same = main.items.some((m) => norm(m.name) === norm(c.name));
                return (
                  <TableRow key={c.id}>
                    <TableCell>
                      <span className="font-medium">{c.name}</span>{" "}
                      {same && <Badge variant="secondary">same name</Badge>}
                    </TableCell>
                    <TableCell>
                      <Select value={r.action} onValueChange={(v) => setRule(kind, c.id, { action: v as Action })}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="merge">Merge into…</SelectItem>
                          <SelectItem value="keep">Keep separate</SelectItem>
                          <SelectItem value="hide">Hide</SelectItem>
                        </SelectContent>
                      </Select>
                    </TableCell>
                    <TableCell>
                      {r.action === "merge" ? (
                        <Select value={r.targetId || undefined} onValueChange={(v) => setRule(kind, c.id, { targetId: v })}>
                          <SelectTrigger><SelectValue placeholder="Choose a category" /></SelectTrigger>
                          <SelectContent>
                            {main.items.map((m) => <SelectItem key={m.id} value={m.id}>{m.name}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      ) : <span className="text-muted-foreground">—</span>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        {(main.items.length > 0 || custom.items.length > 0) && (
          <div className="space-y-2 pt-4">
            <h3 className="text-sm font-medium">Order of the categories in the apps</h3>
            <p className="text-sm text-muted-foreground">
              Portal 1 categories and the custom ones kept separate, in the order the apps show them. Categories you add later go to the end.
              Merging or hiding a category above changes this list (save the mapping first).
            </p>
            <div className="max-h-[480px] overflow-y-auto rounded-md border">
              {displayedOrder(kind).map((it, i, all) => (
                <div key={it.id} className="flex items-center gap-2 border-b px-3 py-1.5 last:border-b-0">
                  <span className="w-8 text-right text-xs text-muted-foreground">{i + 1}</span>
                  <span className="flex-1 truncate text-sm">{it.name}</span>
                  {it.id.startsWith("x_") && <Badge variant="secondary">custom</Badge>}
                  <Button size="icon" variant="ghost" className="h-7 w-7" disabled={i === 0} onClick={() => moveItem(kind, i, 0)} title="Move to top"><ChevronsUp className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" className="h-7 w-7" disabled={i === 0} onClick={() => moveItem(kind, i, i - 1)} title="Move up"><ArrowUp className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" className="h-7 w-7" disabled={i === all.length - 1} onClick={() => moveItem(kind, i, i + 1)} title="Move down"><ArrowDown className="h-4 w-4" /></Button>
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <Button onClick={() => saveOrder(kind)} disabled={busy}><Save className="mr-2 h-4 w-4" />Save order</Button>
              <Button variant="outline" onClick={() => saveOrder(kind, true)} disabled={busy}>Reset to server order</Button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Category mapping</CardTitle>
          <CardDescription>
            When a CUSTOM VOD PORTAL or CUSTOM SERIES PORTAL is set in General Settings, the apps add its movies and series to
            the main catalogue. Here you decide, for each of its categories, whether to merge it into a category of the main server
            (Portal 1), keep it separate or hide it. Use a test user that is active on both servers.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 md:grid-cols-3">
            <div className="space-y-2">
              <Label>Test username</Label>
              <Input value={testUser} onChange={(e) => setTestUser(e.target.value)} autoComplete="off" />
            </div>
            <div className="space-y-2">
              <Label>Test password</Label>
              <Input type="password" value={testPass} onChange={(e) => setTestPass(e.target.value)} autoComplete="new-password"
                placeholder={hasPassword ? "Saved (leave empty to keep)" : ""} />
            </div>
            <div className="space-y-2">
              <Label>Categories not in the table</Label>
              <Select value={unmapped} onValueChange={(v) => setUnmapped(v as "name" | "keep")}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="name">Merge when the name matches (default)</SelectItem>
                  <SelectItem value="keep">Keep separate</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={saveConfig} disabled={busy}><Save className="mr-2 h-4 w-4" />Save settings</Button>
            <Button onClick={fetchCategories} disabled={busy || !testUser || (!testPass && !hasPassword)}>
              <Download className="mr-2 h-4 w-4" />Load categories
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">
            {saved.length ? `${saved.length} mapping rules saved.` : "No mapping saved yet."}
          </p>
        </CardContent>
      </Card>

      {data && (
        <Card>
          <CardHeader>
            <CardTitle>Categories</CardTitle>
            <CardDescription>Rules apply to the categories shown. Categories with the same name are suggested as merged.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Tabs defaultValue="vod">
              <TabsList>
                <TabsTrigger value="vod">{LABEL.vod}</TabsTrigger>
                <TabsTrigger value="series">{LABEL.series}</TabsTrigger>
              </TabsList>
              <TabsContent value="vod">{renderKind("vod")}</TabsContent>
              <TabsContent value="series">{renderKind("series")}</TabsContent>
            </Tabs>
            <div className="flex items-center gap-3">
              <Button onClick={saveMapping} disabled={busy || missingTarget > 0}><Save className="mr-2 h-4 w-4" />Save mapping</Button>
              {missingTarget > 0 && <span className="text-sm text-destructive">{missingTarget} "Merge into…" rule(s) without a target category</span>}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
