import React, { useMemo, useRef, useState } from "react";
import Papa from "papaparse";
import dayjs from "dayjs";
import duration from "dayjs/plugin/duration";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Download, Upload } from "lucide-react";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from "recharts";

(dayjs as any).extend(duration);

// ---------------- Types ----------------
interface EventRow {
  row: number;
  raw: any;
  eventName: string | null;
  eventTime: Date | null;
  installTime: Date | null;
  channel: string | null;
  amount: number | null;
  reasons: string[];
  source: "S2S" | "SDK" | "";
  delayLabel: string;
  delayMins: number;
  delayDays: number;
  eventValuesObj: any;
}

interface ColumnMap {
  installTimeIdx: number; // C (2)
  eventTimeIdx: number;   // D (3)
  eventNameIdx: number;   // E (4)
  eventValuesIdx: number; // F (5)
  eventSourceIdx: number; // M (12)
  channelIdx: number;     // P (15)
  appsflyerIdIdx: number; // AI (34)
}

interface Rules {
  targetEventName: string;               // e.g. af_ever_first_crypto_deposit
  minAmount: number | null;              // null = ignore
  requireAmount: boolean;                // amount must exist
  minMinutesAfterInstall: number | null; // null = ignore
  maxDaysAfterInstall: number | null;    // null = ignore
  expectedSource: "S2S" | "SDK" | "Any";
  removeDuplicates: boolean;
  sampleValidEvent: string;              // optional JSON sample
  enforceSampleKeys: boolean;            // enforce same top-level keys as sample
}

const defaultColumns: ColumnMap = {
  installTimeIdx: 2,
  eventTimeIdx: 3,
  eventNameIdx: 4,
  eventValuesIdx: 5,
  eventSourceIdx: 12,
  channelIdx: 15,
  appsflyerIdIdx: 34,
};

const defaultRules: Rules = {
  targetEventName: "af_ever_first_crypto_deposit",
  minAmount: null,
  requireAmount: true,
  minMinutesAfterInstall: null,
  maxDaysAfterInstall: null,
  expectedSource: "Any",
  removeDuplicates: true,
  sampleValidEvent: "",
  enforceSampleKeys: true,
};

// ---------------- Helpers ----------------
function parseAmountFromEventValues(evValues: string | null | undefined): number | null {
  if (!evValues) return null;
  // Try strict JSON
  try {
    const obj = JSON.parse(evValues as any);
    const n = Number((obj as any).amount);
    return Number.isFinite(n) ? n : null;
  } catch (e) {
    // Fallback regex
    const m = String(evValues).match(/\"amount\"\s*:\s*([-+]?[0-9]*\.?[0-9]+)/);
    if (m) {
      const n = Number(m[1]);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }
}

function parseDateSafe(v: any): Date | null {
  const d = dayjs(v);
  return d.isValid() ? d.toDate() : null;
}

function formatDelay(installTime: Date | null, eventTime: Date | null) {
  if (!installTime || !eventTime) return { mins: NaN, days: NaN, label: "" };
  const diffMins = Math.round((eventTime.getTime() - installTime.getTime()) / 60000);
  const absMins = Math.max(diffMins, 0);
  const d = Math.floor(absMins / (60 * 24));
  const h = Math.floor((absMins % (60 * 24)) / 60);
  const m = absMins % 60;
  return { mins: diffMins, days: absMins / (60 * 24), label: (d + "d " + h + "h " + m + "m") };
}

function csvToRows(file: File): Promise<any[]> {
  return new Promise((resolve, reject) => {
    Papa.parse(file, {
      header: false,
      skipEmptyLines: true,
      complete: (res) => resolve(res.data as any[]),
      error: reject,
    });
  });
}

function downloadCSV(filename: string, rows: any[]) {
  const csv = Papa.unparse(rows);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function classify(row: any, rules: Rules) {
  const reasons: string[] = [];
  if (!row.eventName || row.eventName !== rules.targetEventName) reasons.push("Not target event");
  if (rules.requireAmount && row.amount == null) reasons.push("Missing amount");
  if (row.amount != null && rules.minAmount != null && row.amount < rules.minAmount) reasons.push("Amount < " + String(rules.minAmount));
  if (row.installTime && row.eventTime) {
    const mins = (row.eventTime.getTime() - row.installTime.getTime()) / 60000;
    const days = mins / (60 * 24);
    if (rules.minMinutesAfterInstall != null && mins < rules.minMinutesAfterInstall) reasons.push("Event too soon after install (<" + String(rules.minMinutesAfterInstall) + "m)");
    if (rules.maxDaysAfterInstall != null && days > rules.maxDaysAfterInstall) reasons.push("Event too late after install (>" + String(rules.maxDaysAfterInstall) + "d)");
    if (mins < 0) reasons.push("Event before install");
  } else if ((rules.minMinutesAfterInstall ?? 0) > 0) {
    reasons.push("Missing install or event time");
  }
  const valid = reasons.length === 0;
  return { valid, reasons };
}

export default function AppsflyerEventValidator() {
  const [files, setFiles] = useState<File[]>([]);
  const [columns, setColumns] = useState<ColumnMap>({ ...defaultColumns });
  const [rules, setRules] = useState<Rules>({ ...defaultRules });
  const [rows, setRows] = useState<EventRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<string>("columns");

  const inputRef = useRef<HTMLInputElement | null>(null);
  const handlePick = () => inputRef.current?.click();

  const handleFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const arr = Array.from(list);
    setFiles(arr);
    setLoading(true);
    try {
      const allParsed: any[] = [];
      for (const f of arr) {
        const d = await csvToRows(f);
        allParsed.push(...d);
      }

      // Optional de-dup by AppsFlyer ID (AI)
      let deduped = allParsed;
      if (rules.removeDuplicates) {
        const seen = new Set<string>();
        deduped = allParsed.filter((r) => {
          const id = String(r[columns.appsflyerIdIdx] ?? "");
          if (!id) return true;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
      }

      const mapped: EventRow[] = deduped.map((r, idx) => {
        const eventName = r[columns.eventNameIdx] ?? null;
        const eventTime = parseDateSafe(r[columns.eventTimeIdx]);
        const installTime = parseDateSafe(r[columns.installTimeIdx]);
        const channelRaw = r[columns.channelIdx];
        const channel = (channelRaw == null || channelRaw === "") ? null : String(channelRaw).replace(/\.0$/, "");
        const amount = parseAmountFromEventValues(r[columns.eventValuesIdx]);
        const srcVal = String(r[columns.eventSourceIdx] ?? "").trim().toUpperCase();
        const source = srcVal === "S2S" ? "S2S" : (srcVal === "SDK" ? "SDK" : "");
        const d = formatDelay(installTime, eventTime);
        let eventValuesObj: any = null;
        try { eventValuesObj = r[columns.eventValuesIdx] ? JSON.parse(r[columns.eventValuesIdx]) : null; } catch { eventValuesObj = null; }
        return { row: idx + 1, raw: r, eventName, eventTime, installTime, channel, amount, reasons: [], source, delayLabel: d.label, delayMins: d.mins, delayDays: d.days, eventValuesObj };
      });

      setRows(mapped);
      setActiveTab("results");
    } finally {
      setLoading(false);
    }
  };

  // Step 1: keep only target event
  const filtered = useMemo(() => rows.filter(r => r.eventName === rules.targetEventName), [rows, rules.targetEventName]);

  // Step 2: delay window filters (UI uses rules' min/max)
  const delayFiltered = useMemo(() => filtered.filter(r => {
    const minsOk = rules.minMinutesAfterInstall == null ? true : (!isNaN(r.delayMins) && r.delayMins >= rules.minMinutesAfterInstall);
    const daysOk = rules.maxDaysAfterInstall == null ? true : (!isNaN(r.delayDays) && r.delayDays <= rules.maxDaysAfterInstall);
    return minsOk && daysOk;
  }), [filtered, rules.minMinutesAfterInstall, rules.maxDaysAfterInstall]);

  // Step 3: expected source → mismatch forces invalid
  const sourceChecked = useMemo(() => delayFiltered.map(r => {
    const expected = rules.expectedSource;
    if (expected !== "Any") {
      if (!r.source) {
        (r.reasons ||= []).push("Missing event source");
        (r as any).__forceInvalid = true;
      } else if (r.source !== expected) {
        (r.reasons ||= []).push("Source mismatch (expected " + expected + ", got " + r.source + ")");
        (r as any).__forceInvalid = true;
      }
    }
    return r;
  }), [delayFiltered, rules.expectedSource]);

  // Step 4: classify by amount + timing
  const classified = useMemo(() => sourceChecked.map(r => {
    const res = classify(r, rules);
    const forcedInvalid = (r as any).__forceInvalid === true;
    const isValid = res.valid && !forcedInvalid;
    return { ...r, reasons: res.reasons, __valid: isValid } as any;
  }), [sourceChecked, rules]);

  // Optional: sample-based structural validation on Event Values JSON
  const sampleObj = useMemo(() => {
    try { return rules.sampleValidEvent ? JSON.parse(rules.sampleValidEvent) : null; } catch { return null; }
  }, [rules.sampleValidEvent]);
  const sampleKeys = useMemo(() => sampleObj ? Object.keys(sampleObj) : [], [sampleObj]);

  const structurallyChecked = useMemo(() => classified.map((r: any) => {
    if (!sampleObj) return r;
    const ev = r.eventValuesObj;
    if (!ev) { r.reasons.push("Event values not JSON"); r.__valid = false; return r; }

    if (rules.enforceSampleKeys) {
      for (const k of sampleKeys) {
        if (!(k in ev)) { r.reasons.push("Missing key: " + k); r.__valid = false; }
      }
    }
    if ((sampleObj as any).eventName && ev.eventName && ev.eventName !== (sampleObj as any).eventName) {
      r.reasons.push("eventName mismatch (" + ev.eventName + ")"); r.__valid = false;
    }
    return r;
  }), [classified, sampleObj, sampleKeys, rules.enforceSampleKeys]);

  // Aggregation by channel
  const byChannel = useMemo(() => {
    const map: Record<string, { channel: string; total: number; valid: number; suspicious: number }> = {};
    for (const r of structurallyChecked) {
      const key = r.channel ?? "(unknown)";
      if (!map[key]) map[key] = { channel: key, total: 0, valid: 0, suspicious: 0 };
      map[key].total += 1;
      if ((r as any).__valid) map[key].valid += 1; else map[key].suspicious += 1;
    }
    return Object.values(map).sort((a, b) => b.total - a.total);
  }, [structurallyChecked]);

  const suspiciousRows = useMemo(() => (structurallyChecked as any[]).filter(r => !r.__valid), [structurallyChecked]);

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <Card className="shadow-lg">
        <CardHeader>
          <CardTitle className="text-2xl">Appsflyer Event Validator</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Upload */}
          <div className="grid md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>Upload AppsFlyer Raw CSVs (Android & iOS)</Label>
              <div className="flex items-center gap-3">
                <Input ref={inputRef} type="file" accept=".csv" multiple onChange={(e)=>handleFiles(e.target.files)} className="hidden"/>
                <Button onClick={handlePick} variant="default"><Upload className="w-4 h-4 mr-2"/>Select CSV Files</Button>
                <span className="text-sm text-muted-foreground">{files.length ? (String(files.length) + " file(s) selected") : "No files"}</span>
                {loading && <span className="text-xs text-muted-foreground"> • parsing…</span>}
              </div>
            </div>
            <div className="space-y-2">
              <Label>Quick Preset</Label>
              <div className="flex gap-2">
                <Button variant="secondary" onClick={()=>setColumns({ ...defaultColumns })}>AppsFlyer defaults (C/D/E/F/M/P/AI)</Button>
              </div>
            </div>
          </div>

          <Tabs value={activeTab} onValueChange={setActiveTab} className="mt-4">
            <TabsList>
              <TabsTrigger value="columns">Column Mapping</TabsTrigger>
              <TabsTrigger value="rules">Validation Rules</TabsTrigger>
              <TabsTrigger value="results">Results</TabsTrigger>
            </TabsList>

            {/* Column mapping */}
            <TabsContent value="columns" className="pt-4">
              <p className="text-sm text-muted-foreground">
                <strong>Date parsing & filters:</strong> C = Install Time, D = Event Time. Delay appears as Day/Hour/Minute.
                Defaults: C(2), D(3), E(4), F(5), M(12), P(15), AI(34).
              </p>
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-4">
                <div><Label>Install Time (C=2)</Label>
                  <Input type="number" value={columns.installTimeIdx} onChange={e=>setColumns({ ...columns, installTimeIdx: Number(e.target.value) })}/>
                </div>
                <div><Label>Event Time (D=3)</Label>
                  <Input type="number" value={columns.eventTimeIdx} onChange={e=>setColumns({ ...columns, eventTimeIdx: Number(e.target.value) })}/>
                </div>
                <div><Label>Event Name (E=4)</Label>
                  <Input type="number" value={columns.eventNameIdx} onChange={e=>setColumns({ ...columns, eventNameIdx: Number(e.target.value) })}/>
                </div>
                <div><Label>Event Values (F=5)</Label>
                  <Input type="number" value={columns.eventValuesIdx} onChange={e=>setColumns({ ...columns, eventValuesIdx: Number(e.target.value) })}/>
                </div>
                <div><Label>Event Source (M=12)</Label>
                  <Input type="number" value={columns.eventSourceIdx} onChange={e=>setColumns({ ...columns, eventSourceIdx: Number(e.target.value) })}/>
                </div>
                <div><Label>Channel (P=15)</Label>
                  <Input type="number" value={columns.channelIdx} onChange={e=>setColumns({ ...columns, channelIdx: Number(e.target.value) })}/>
                </div>
                <div><Label>AppsFlyer ID (AI=34)</Label>
                  <Input type="number" value={columns.appsflyerIdIdx} onChange={e=>setColumns({ ...columns, appsflyerIdIdx: Number(e.target.value) })}/>
                </div>
              </div>
            </TabsContent>

            {/* Rules */}
            <TabsContent value="rules" className="pt-4 space-y-4">
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <div>
                  <Label>Target Event Name</Label>
                  <Input value={rules.targetEventName} onChange={e=>setRules({ ...rules, targetEventName: (e.target as any).value })}/>
                </div>
                <div>
                  <Label>Expected Event Source (Column M)</Label>
                  <select className="w-full border rounded-md p-2" value={rules.expectedSource} onChange={e=>setRules({ ...rules, expectedSource: (e.target as any).value as any })}>
                    <option value="Any">Any</option>
                    <option value="S2S">S2S</option>
                    <option value="SDK">SDK</option>
                  </select>
                </div>
                <div>
                  <Label>Remove duplicates by AppsFlyer ID (AI)</Label>
                  <select className="w-full border rounded-md p-2" value={String(rules.removeDuplicates)} onChange={e=>setRules({ ...rules, removeDuplicates: (e.target as any).value === "true" })}>
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                </div>
                <div>
                  <Label>Require Amount</Label>
                  <select className="w-full border rounded-md p-2" value={String(rules.requireAmount)} onChange={e=>setRules({ ...rules, requireAmount: (e.target as any).value === "true" })}>
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                </div>
                <div>
                  <Label>Min Amount</Label>
                  <Input type="number" placeholder="(blank = ignore)" value={rules.minAmount ?? ""} onChange={e=>{
                    const v = (e.target as any).value === "" ? null : Number((e.target as any).value);
                    setRules({ ...rules, minAmount: v });
                  }}/>
                </div>
                <div>
                  <Label>Min minutes after install</Label>
                  <Input type="number" placeholder="(blank = ignore)" value={rules.minMinutesAfterInstall ?? ""} onChange={e=>{
                    const v = (e.target as any).value === "" ? null : Number((e.target as any).value);
                    setRules({ ...rules, minMinutesAfterInstall: v });
                  }}/>
                </div>
                <div>
                  <Label>Max days after install</Label>
                  <Input type="number" placeholder="(blank = ignore)" value={rules.maxDaysAfterInstall ?? ""} onChange={e=>{
                    const v = (e.target as any).value === "" ? null : Number((e.target as any).value);
                    setRules({ ...rules, maxDaysAfterInstall: v });
                  }}/>
                </div>
              </div>

              <Card className="mt-2">
                <CardHeader><CardTitle>Sample Valid Event (optional)</CardTitle></CardHeader>
                <CardContent className="space-y-2">
                  <Label className="text-sm">Paste a previously approved event JSON (from Column F). We’ll enforce its top-level keys across rows.</Label>
                  <textarea className="w-full h-40 border rounded-md p-2 font-mono text-xs"
                    value={rules.sampleValidEvent}
                    onChange={e=>setRules({ ...rules, sampleValidEvent: (e.target as any).value })}
                    placeholder='{"depositUid":"…","memberUid":"…","accountUid":"…","amount":2500.00,"completedAt":"2025-11-12T07:43:31Z","currency":{"name":"Turkish Lira","code":"TRY"},"firstDeposit":true,"firstEverDeposit":true,"hasCompletedFirstTrade":false,"eventName":"af_ever_first_crypto_deposit"}'
                  />
                  <label className="text-sm flex items-center gap-2">
                    <input type="checkbox" checked={rules.enforceSampleKeys} onChange={e=>setRules({ ...rules, enforceSampleKeys: (e.target as any).checked })}/>
                    Enforce same top-level keys as sample
                  </label>
                </CardContent>
              </Card>
            </TabsContent>

            {/* Results */}
            <TabsContent value="results" className="pt-4 space-y-6">
              <div className="grid md:grid-cols-3 gap-4">
                <Card>
                  <CardHeader><CardTitle>Totals</CardTitle></CardHeader>
                  <CardContent>
                    <div className="text-sm">Target events (after filters): <strong>{(structurallyChecked as any[]).length}</strong></div>
                    <div className="text-sm">Valid: <strong>{(structurallyChecked as any[]).filter(r=>r.__valid).length}</strong></div>
                    <div className="text-sm">Suspicious: <strong>{(structurallyChecked as any[]).filter(r=>!r.__valid).length}</strong></div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader><CardTitle>Actions</CardTitle></CardHeader>
                  <CardContent className="flex gap-2 flex-wrap">
                    <Button variant="secondary" onClick={()=>{
                      const out = (structurallyChecked as any[]).filter(r=>!r.__valid).map(r => ({
                        row: r.row,
                        eventName: r.eventName,
                        eventTime: r.eventTime ? dayjs(r.eventTime).format("YYYY-MM-DD HH:mm") : "",
                        installTime: r.installTime ? dayjs(r.installTime).format("YYYY-MM-DD HH:mm") : "",
                        delay: r.delayLabel,
                        channel: r.channel ?? "",
                        source: r.source ?? "",
                        amount: r.amount ?? "",
                        reasons: r.reasons.join("; ")
                      }));
                      downloadCSV("suspicious_events.csv", out);
                    }}><Download className="w-4 h-4 mr-2"/>Export Suspicious CSV</Button>

                    <Button variant="outline" onClick={()=>{
                      const map: Record<string, { channel: string; total: number; valid: number; suspicious: number }> = {};
                      for (const r of structurallyChecked as any[]) {
                        const key = r.channel ?? "(unknown)";
                        if (!map[key]) map[key] = { channel: key, total: 0, valid: 0, suspicious: 0 };
                        map[key].total += 1;
                        if (r.__valid) map[key].valid += 1; else map[key].suspicious += 1;
                      }
                      downloadCSV("channel_summary.csv", Object.values(map));
                    }}><Download className="w-4 h-4 mr-2"/>Export Channel Summary</Button>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader><CardTitle>Filters Recap</CardTitle></CardHeader>
                  <CardContent>
                    <div className="text-xs space-y-1">
                      <div>Expected Source: <strong>{rules.expectedSource}</strong></div>
                      <div>Delay window: <strong>{rules.minMinutesAfterInstall ?? "-"} min</strong> to <strong>{rules.maxDaysAfterInstall ?? "-"} days</strong></div>
                      <div>De-dup by AppsFlyer ID: <strong>{rules.removeDuplicates ? "On" : "Off"}</strong></div>
                    </div>
                  </CardContent>
                </Card>
              </div>

              <Card>
                <CardHeader><CardTitle>By Channel</CardTitle></CardHeader>
                <CardContent>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left border-b">
                          <th className="py-2">Channel</th>
                          <th className="py-2">Total</th>
                          <th className="py-2">Valid</th>
                          <th className="py-2">Suspicious</th>
                        </tr>
                      </thead>
                      <tbody>
                        {byChannel.map((c)=> (
                          <tr key={c.channel} className="border-b">
                            <td className="py-2 font-medium">{c.channel}</td>
                            <td className="py-2">{c.total}</td>
                            <td className="py-2 text-green-700">{c.valid}</td>
                            <td className="py-2 text-red-700">{c.suspicious}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle>Valid vs Suspicious by Channel</CardTitle></CardHeader>
                <CardContent className="h-96">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={byChannel} margin={{ top: 10, right: 20, bottom: 20, left: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="channel" angle={-30} textAnchor="end" interval={0} height={70} />
                      <YAxis />
                      <Tooltip />
                      <Legend />
                      <Bar dataKey="valid" name="Valid" />
                      <Bar dataKey="suspicious" name="Suspicious" />
                    </BarChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle>Suspicious Events (first 200)</CardTitle></CardHeader>
                <CardContent>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left border-b">
                          <th className="py-2">#</th>
                          <th className="py-2">Channel</th>
                          <th className="py-2">Source</th>
                          <th className="py-2">Delay</th>
                          <th className="py-2">Event Time</th>
                          <th className="py-2">Install Time</th>
                          <th className="py-2">Amount</th>
                          <th className="py-2">Reasons</th>
                        </tr>
                      </thead>
                      <tbody>
                        {suspiciousRows.slice(0,200).map((r:any,i:number)=> (
                          <tr key={String(r.row) + "-" + String(i)} className="border-b">
                            <td className="py-2">{r.row}</td>
                            <td className="py-2">{r.channel ?? "(unknown)"}</td>
                            <td className="py-2">{r.source || ""}</td>
                            <td className="py-2">{r.delayLabel}</td>
                            <td className="py-2">{r.eventTime ? dayjs(r.eventTime).format("YYYY-MM-DD HH:mm") : ""}</td>
                            <td className="py-2">{r.installTime ? dayjs(r.installTime).format("YYYY-MM-DD HH:mm") : ""}</td>
                            <td className="py-2">{r.amount ?? ""}</td>
                            <td className="py-2">{r.reasons.join(", ")}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>

          {loading && <div className="text-sm text-muted-foreground">Parsing files…</div>}
        </CardContent>
      </Card>
    </div>
  );
}
