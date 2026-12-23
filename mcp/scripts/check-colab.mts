// Checks starting a Colab GPU (lib/colab.ts) against a fake Colab, kernel and worker: Google having none free, answers
// lost on the way, the outcome codes, keeping on trying, a runtime opened in Colab itself, training queued for the next
// GPU, and the price Colab charges being learned.   npx -y tsx scripts/check-colab.mts
import http from "node:http";
import { WebSocketServer } from "ws";

const mem = new Map<string, Buffer>();
const obj = (key: string) => { const v = mem.get(key)!; return { key, size: v.length, etag: "e", httpEtag: '"e"', uploaded: new Date(), httpMetadata: {}, body: new Response(new Uint8Array(v)).body }; };
(globalThis as Record<symbol, unknown>)[Symbol.for("__cloudflare-context__")] = { env: { BUCKET: {
  get: async (k: string) => (mem.has(k) ? obj(k) : null), head: async (k: string) => (mem.has(k) ? obj(k) : null),
  put: async (k: string, v: unknown) => { mem.set(k, Buffer.from(v as Uint8Array)); return { etag: "e", httpEtag: '"e"' }; },
  delete: async (k: string | string[]) => { for (const x of [k].flat()) mem.delete(x); },
  list: async ({ prefix = "" }: { prefix?: string }) => ({ objects: [...mem.keys()].filter((k) => k.startsWith(prefix)).map(obj), truncated: false, delimitedPrefixes: [] }),
} } };
Object.assign(process.env, { WORKER_SECRET: "x".repeat(32), COLAB_OAUTH_CLIENT_ID: "id", COLAB_OAUTH_CLIENT_SECRET: "s", APP_URL: "https://studio.test",
  R2_ACCOUNT_ID: "a", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s" });
const j = <T = Record<string, unknown>>(k: string) => (mem.has(k) ? JSON.parse(mem.get(k)!.toString()) as T : null);
const setj = (k: string, v: unknown) => mem.set(k, Buffer.from(JSON.stringify(v)));

// the runtime's kernel and, on the same port, the worker's gateway
const jobs: Record<string, unknown>[] = [];
let kernelDead = false;
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/api/kernels")) { if (kernelDead) res.statusCode = 500; return res.end(JSON.stringify({ id: "k1", execution_state: "idle" })); }
    if (req.url === "/jobs" && req.method === "POST") { const id = `c${String(jobs.length).padStart(11, "0")}`; jobs.push({ ...JSON.parse(body), id, status: "running", voice: JSON.parse(body).name }); return res.end(JSON.stringify({ id })); }
    if (req.url === "/jobs") return res.end(JSON.stringify({ jobs }));
    res.end("{}");
  });
});
new WebSocketServer({ server: srv }).on("connection", (ws) => ws.on("message", (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.header.msg_type === "kernel_info_request") ws.send(JSON.stringify({ header: { msg_type: "kernel_info_reply" } }));
  if (m.header.msg_type === "execute_request") ws.send(JSON.stringify({ header: { msg_type: "stream" }, parent_header: { msg_id: m.header.msg_id }, content: { text: "voicebox worker unpacked; starting\n" } }));
}));
await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
const box = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

// Colab itself: `next` is what each POST /assign answers, in turn (then "none free")
type Next = "give" | "none" | "lost" | "timeout" | { status: number; body: unknown };
let next: Next[] = [], live: { endpoint: string; accelerator: string; machineShape: number; nbh: string }[] = [], posts = 0, rate = 9.59, during: (() => Promise<void>) | null = null;
const proxy = { url: box, token: "t", tokenExpiresInSeconds: 3600 };
const real = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  const say = (v: unknown, status = 200) => new Response(`)]}'\n${JSON.stringify(v)}`, { status });
  if (u.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
  if (u.hostname === "openidconnect.googleapis.com") return Response.json({ email: "someone@example.com" });
  if (u.hostname !== "colab.research.google.com") return real(input as string, init);
  const p = u.pathname.replace("/tun/m", ""), post = init?.method === "POST";
  if (p === "/ccu-info") return say({ currentBalance: 474.05, consumptionRateHourly: live.length ? rate : 0, assignmentsCount: live.length });
  if (p === "/assignments") return say({ assignments: live.map((r) => ({ ...r, variant: 1, runtimeProxyInfo: proxy })) });
  if (p.startsWith("/unassign/")) { if (post) live = live.filter((r) => r.endpoint !== decodeURIComponent(p.slice(10))); return say({ token: "x" }); }
  if (p === "/assign") {
    const nbh = u.searchParams.get("nbh")!, gpu = u.searchParams.get("accelerator") ?? "NONE";
    if (!post) { const r = live.find((x) => x.nbh === nbh); return say(r ? { endpoint: r.endpoint, runtimeProxyInfo: proxy } : { token: "x", acc: gpu }); }
    posts++;
    const n = next.shift() ?? "none";
    if (during) { await during(); during = null; }
    const give = () => { live.push({ endpoint: `gpu-${gpu}-${posts}`, accelerator: gpu, machineShape: 0, nbh }); return live.at(-1)!; };
    if (n === "give") return say({ endpoint: give().endpoint, runtimeProxyInfo: proxy, accelerator: gpu });
    if (n === "lost") { give(); return new Response("<html><title>Error 502</title>", { status: 502 }); }
    if (n === "timeout") { give(); throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }
    if (n === "none") return new Response("", { status: 503 });
    return say(n.body, n.status);
  }
  return say({});
}) as typeof fetch;

const colab = await import("../lib/colab");
const { saveWorker } = await import("../lib/registry");
const { resumeTraining, trainOnNextGpu } = await import("../lib/datasets");
await colab.authUrl(); await colab.connect("code");
let fails = 0;
const ok = (c: boolean, what: string, got?: unknown) => { console.log(`${c ? "ok  " : "FAIL"} ${what}${c || got === undefined ? "" : `  got ${JSON.stringify(got)}`}`); if (!c) fails++; };
const O = "https://studio.test";
type E = Error & { busy?: boolean; outcome?: number };
const err = (p: Promise<unknown>) => p.then(() => null, (e: E) => e);
const wait = () => j<{ tries: number; last_try: number; until: number; gpu: string; ended?: { reason: string } }>("colab/wait.json");
const sess = () => j<{ endpoint: string; gpu: string; stopped?: number; waited?: boolean; adopted?: boolean; last_active: number }>("colab/session.json");
const later = () => setj("colab/wait.json", { ...wait(), last_try: Date.now() - 10 * 60_000 }); // ten minutes pass
const clear = () => { next = []; live = []; posts = 0; kernelDead = false; mem.delete("colab/session.json"); mem.delete("colab/wait.json"); };
setj("colab/config.json", { high_ram: false, heavy_gpu: "A100", rates: { A100: 6.73 } });

// 1. none free: says so, and nothing is left behind
let e = await err(colab.start(O, "A100"));
ok(!!e?.busy && /Colab 503: Colab says it has none of that GPU free/.test(e.message) && !live.length && !sess(), "503: Google has none free, said plainly", e?.message);
// 2. an answer lost on the way that did assign one: found, used, not left billing
for (const n of ["lost", "timeout"] as const) {
  clear(); next = [n];
  const r = await colab.start(O, "A100");
  ok("endpoint" in r && r.endpoint === live[0]?.endpoint && posts === 1 && live.length === 1, `a ${n === "lost" ? "502" : "timeout"} that still assigned an A100: that A100 is used`);
}
// 3. the outcome codes: never mistaken for "none free", inside a 503 or a 200
clear(); next = [{ status: 503, body: { endpoint: "", outcome: 5 } }];
e = await err(colab.start(O, "A100", { wait: true }));
ok(!e?.busy && e?.outcome === 5 && /blocked this account/.test(e.message) && !wait(), "blocked account (outcome 5): says so, and doesn't keep trying", e?.message);
next = [{ status: 200, body: { endpoint: "", outcome: 1 } }];
e = await err(colab.start(O, "H100", { wait: true }));
ok(!e?.busy && /plan or units/.test(e?.message ?? "") && !wait(), "a GPU the plan doesn't cover (outcome 1 in a 200): says so", e?.message);
// 4. keep trying: every 10 minutes, no faster; the first free one is started
clear();
let r = await colab.start(O, "A100", { purpose: "heavy", wait: true });
ok("waiting" in r && wait()?.tries === 1, "wait: Google has none, so it's remembered");
await colab.retryWaiting(O);
ok(posts === 1, "asked again at once: Colab isn't bothered");
later(); await colab.retryWaiting(O);
ok(posts === 2 && wait()?.tries === 2 && !wait()?.ended, "ten minutes later: asked again, still waiting");
setj("auto/control.json", { paused: true }); later(); await colab.retryWaiting(O);
ok(posts === 2 && !wait()?.ended, "automation paused: the wait holds");
mem.delete("auto/control.json");
next = ["give"]; await colab.retryWaiting(O);
ok(live.length === 1 && sess()?.gpu === "A100" && !!sess()?.waited && !!wait()?.ended, "an A100 is free: started, and the wait is over");
// 5. it came with nobody there: 25 idle minutes stop it, though the setting says 45
setj("colab/session.json", { ...sess(), last_active: Date.now() - 25 * 60_000 });
await colab.onHeartbeat({ started_at: Date.now() / 1000 });
ok(!live.length && !!sess()?.stopped, "a GPU that came by itself stops after 20 idle minutes");
// 6. Stop waiting pressed while Colab was answering: the GPU goes straight back
clear(); await colab.start(O, "A100", { wait: true }); later(); next = ["give"]; during = async () => { await colab.stopWaiting("stopped"); };
await colab.retryWaiting(O);
ok(!live.length, "stopped waiting mid-request: the A100 is given back");
// 7. a runtime is on: one at a time; after 12 h it gives up
clear(); await colab.start(O, "A100", { wait: true }); later(); live = [{ endpoint: "t4", accelerator: "T4", machineShape: 0, nbh: "" }];
await colab.retryWaiting(O);
ok(posts === 1 && !wait()?.ended, "another runtime is on: the wait holds");
live = []; setj("colab/wait.json", { ...wait(), until: Date.now() - 1 }); await colab.retryWaiting(O);
ok(posts === 1 && /12 h/.test(wait()?.ended?.reason ?? ""), "12 hours: it gives up and says so");
// 8. opened in Colab itself: refused by a plain start, used when asked, never stopped for a worker that didn't start
clear(); live = [{ endpoint: "mine", accelerator: "A100", machineShape: 0, nbh: "" }];
ok(/already running/.test((await err(colab.start(O, "A100")))?.message ?? ""), "a runtime opened in Colab: a plain start says one is running");
kernelDead = true; const dead = colab.start(O, undefined, { use_running: true }).then(() => null, (x: E) => x);
e = await dead;
ok(!!e && live.length === 1 && !!sess()?.stopped, "use_running and its kernel fails: the runtime is left alone", e?.message);
kernelDead = false; r = await colab.start(O, undefined, { use_running: true });
ok("endpoint" in r && r.endpoint === "mine" && !!sess()?.adopted && posts === 0, "use_running: the worker goes on that A100");
// 9. the price: what Colab charges now replaces what it charged before
const st = await colab.status();
ok(st.config.rates.A100 === 9.59, "an A100's rate is learned from Colab (6.73 -> 9.59)", st.config.rates);
// 10. training queued for the next GPU
clear(); setj("datasets/ann/p1.json", { job: "p1", name: "ann", clips: 60, minutes: 20, created: 1, sources: [] });
const online = () => saveWorker({ url: box, started_at: Date.now() / 1000, last_seen: Date.now() } as Parameters<typeof saveWorker>[0], "colab");
const boot = Math.round(Date.now() / 1000), pend = () => j<{ queued?: boolean; boot: number }>("resume/ann/qwen.pending.json");
ok(/T4/.test((await err(trainOnNextGpu(O, "ann", "qwen", "T4")))?.message ?? "") && !pend(), "Qwen on a T4: refused before anything starts");
const q = await trainOnNextGpu(O, "ann", "qwen", "A100");
ok("waiting" in q && !!pend()?.queued, "no A100: the training is queued and the wait begins");
await online(); await resumeTraining(boot, "Tesla T4");
ok(!jobs.length && !!pend()?.queued, "a T4 comes on: Qwen can't train there, it stays queued");
later(); next = ["give"]; await colab.retryWaiting(O); await resumeTraining(boot, "NVIDIA A100-SXM4-40GB");
ok(jobs.length === 1 && jobs[0].kind === "train" && jobs[0].engine === "qwen" && jobs[0].name === "ann" && !pend()?.queued, "the A100 comes: the training starts on it", jobs);
await resumeTraining(boot, "NVIDIA A100-SXM4-40GB"); await resumeTraining(boot, "NVIDIA A100-SXM4-40GB");
ok(jobs.length === 1, "the next heartbeats don't start it twice");
jobs.length = 0; clear(); await trainOnNextGpu(O, "ann", "qwen", "A100"); await colab.stopWaiting("stopped", true);
ok(!pend(), "stop waiting: the queued training is called off");
next = [{ status: 403, body: "no" }]; await err(trainOnNextGpu(O, "ann", "qwen", "A100"));
ok(!pend(), "Colab says no: no training is left queued");

// 11. an A100 opened in Colab itself: "Get a GPU and train" uses it, asks Colab for nothing, and queues once
clear(); jobs.length = 0; live = [{ endpoint: "mine", accelerator: "T4", machineShape: 0, nbh: "" }];
ok(/that's the GPU that's on/.test((await err(trainOnNextGpu(O, "ann", "qwen", "A100")))?.message ?? "") && !pend() && !sess(), "a T4 opened in Colab: Qwen is refused, the T4 left alone");
live[0].accelerator = "A100"; await saveWorker({ url: box, started_at: 1, last_seen: 0 } as Parameters<typeof saveWorker>[0], "colab");
const h = await trainOnNextGpu(O, "ann", "qwen");
ok("started" in h && h.started === "A100" && sess()?.endpoint === "mine" && posts === 0 && !!pend()?.queued, "an A100 opened in Colab: the worker goes on it, nothing else is asked for", h);
const at = sess()?.last_active; await trainOnNextGpu(O, "ann", "qwen");
ok(sess()?.last_active === at, "pressed again while it boots: no second worker");
await online(); await resumeTraining(boot, "NVIDIA A100-SXM4-40GB");
ok(jobs.length === 1 && jobs[0].engine === "qwen", "its worker comes online: the training starts");

// 12. an older version of a recording set aside: kept, but not counted and not trained on
const { datasetManifest, listDataset, setAside } = await import("../lib/datasets");
setj("datasets/bo/aaaaaaaaaaaa.json", { job: "aaaaaaaaaaaa", name: "bo", clips: 39, minutes: 6.4, created: 1, sources: [] });
setj("datasets/bo/bbbbbbbbbbbb.json", { job: "bbbbbbbbbbbb", name: "bo", clips: 68, minutes: 10.7, created: 2, sources: [] });
await setAside("bo", ["aaaaaaaaaaaa"], true);
let bo = await listDataset("bo"); const man = await datasetManifest("bo");
ok(bo.clips === 68 && bo.minutes === 10.7 && bo.parts.length === 2 && man.parts.length === 1 && man.parts[0].job === "bbbbbbbbbbbb", "a session set aside is kept, but not counted and not trained on", bo);
await setAside("bo", ["aaaaaaaaaaaa"], false); bo = await listDataset("bo");
ok(bo.clips === 107, "brought back: trained on again");
// 13. checkpoints: a finished run's go, one still running or waiting to restart stays
const { deadCheckpoints } = await import("../lib/janitor");
const T0 = Date.now(), ob = (key: string, ago: number) => ({ key, size: 1, modified: T0 - ago }) as Parameters<typeof deadCheckpoints>[0][number];
const gone = deadCheckpoints([ob("resume/a/qwen.zip", 9e6), ob("resume/a/qwen.pending.json", 9e6), ob("resume/a/qwen.state.json", 8e6), // finished
  ob("resume/a/orpheus.zip", 5e5), ob("resume/a/orpheus.pending.json", 9e5), ob("resume/a/orpheus.state.json", 9e6), // sent again after the last one ended
  ob("resume/b/orpheus.zip", 3e6), ob("resume/b/orpheus.pending.json", 4e6), // cut off, to be picked up
  ob("resume/c/orpheus.zip", 8 * 864e5), ob("resume/c/orpheus.scores.json", 8 * 864e5)], T0).map((o) => o.key);
ok(gone.length === 5 && gone.every((k) => k.startsWith("resume/a/qwen") || k.startsWith("resume/c/")), "only finished or week-old checkpoints are cleaned", gone);
// 14. a fine-tuned Qwen voice can be deleted, and only that
const { deleteQwenModel } = await import("../lib/qwenmodels");
for (const k of ["qmodels/live/bo.json", "qmodels/bo/j1/qmodel.zip", "qmodels/live/al.json", "qmodels/al/j2/qmodel.zip", "models/bo/j3/adapter.zip"]) setj(k, { name: "bo", job: "j1", created: 1 });
await deleteQwenModel("bo");
ok(!mem.has("qmodels/live/bo.json") && !mem.has("qmodels/bo/j1/qmodel.zip") && mem.has("qmodels/al/j2/qmodel.zip") && mem.has("models/bo/j3/adapter.zip"), "deleting ft_bo leaves the other voices and bo's Orpheus model");

console.log(fails ? `\n${fails} failed` : "\nall good");
process.exit(fails ? 1 : 0);
