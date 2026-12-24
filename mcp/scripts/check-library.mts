// Checks that a finished voiceover is saved to Files even when Backblaze refuses it (lib/library.ts pushFromWorker,
// lib/store.ts presign), against a fake worker and an in-memory R2.   npx -y tsx scripts/check-library.mts
import http from "node:http";

const mem = new Map<string, Buffer>();
const obj = (key: string) => { const v = mem.get(key)!; return { key, size: v.length, etag: "e", httpEtag: '"e"', uploaded: new Date(), httpMetadata: {}, body: new Response(new Uint8Array(v)).body }; };
(globalThis as Record<symbol, unknown>)[Symbol.for("__cloudflare-context__")] = { env: { BUCKET: {
  get: async (k: string) => (mem.has(k) ? obj(k) : null), head: async (k: string) => (mem.has(k) ? obj(k) : null),
  put: async (k: string, v: unknown) => { mem.set(k, Buffer.from(v as Uint8Array)); return { etag: "e", httpEtag: '"e"' }; },
  delete: async (k: string | string[]) => { for (const x of [k].flat()) mem.delete(x); },
  list: async ({ prefix = "" }: { prefix?: string }) => ({ objects: [...mem.keys()].filter((k) => k.startsWith(prefix)).map(obj), truncated: false, delimitedPrefixes: [] }),
} } };
Object.assign(process.env, { WORKER_SECRET: "x".repeat(32), R2_ACCOUNT_ID: "acc", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s",
  B2_KEY_ID: "k", B2_APP_KEY: "s", B2_BUCKET: "files", B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com", B2_FILES: "on" });
const isB2 = (u: string) => new URL(u).host.includes("backblazeb2");

const real = globalThis.fetch; // nothing here talks to the real Backblaze
globalThis.fetch = (async (u: RequestInfo | URL, i?: RequestInit) => (isB2(u instanceof Request ? u.url : String(u)) ? new Response("<Code>NoSuchKey</Code>", { status: 404 }) : real(u, i))) as typeof fetch;

let mode: "full" | "drops" | "fine" | "busy" = "full";
const pushes: { b2: string[]; r2: string[] }[] = [];
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", () => {
    res.setHeader("content-type", "application/json");
    if (!req.url?.endsWith("/push")) return res.end("{}");
    const { targets } = JSON.parse(body) as { targets: Record<string, string> };
    const log = { b2: [] as string[], r2: [] as string[] }, failed: Record<string, string> = {}, pushed: string[] = [];
    for (const [n, u] of Object.entries(targets)) {
      if (isB2(u)) {
        log.b2.push(n);
        if (mode === "full") { failed[n] = "HTTPError: HTTP Error 403: Forbidden"; continue; }
        if (mode === "drops") { failed[n] = "URLError: <urlopen error [Errno 32] Broken pipe>"; continue; }
        if (mode === "busy") { failed[n] = "in progress"; continue; }
      } else { log.r2.push(n); mem.set(decodeURIComponent(new URL(u).pathname).replace(/^\/[^/]+\//, ""), Buffer.from("RIFF")); }
      pushed.push(n);
    }
    pushes.push(log);
    res.end(JSON.stringify({ pushed, failed }));
  });
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const reg = await import("../lib/registry");
await reg.saveWorker({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, started_at: Date.now() / 1000 - 600, last_seen: Date.now() }, "colab");
const lib = await import("../lib/library");
const store = await import("../lib/store");
let fails = 0;
const ok = (c: boolean, what: string, x?: unknown) => { console.log(`${c ? "ok  " : "FAIL"} ${what}`); if (!c) { fails++; if (x !== undefined) console.log("     ", JSON.stringify(x)); } };
const job = (id: string) => ({ id, status: "done", kind: "tts" as const, engine: "myvoice", voice: "ann", created: Date.now() / 1000,
  results: [{ id: "01", text: "Hello.", duration: 1, url: `/files/${id}/01.wav?exp=1&sig=x`, srt_url: "/a", vtt_url: "/b", json_url: "/c" }] }) as unknown as Parameters<typeof lib.archiveWorkerJob>[0];

for (const [m, id, what] of [["full", "aaaaaaaaaaa1", "Backblaze full (403)"], ["drops", "aaaaaaaaaaa2", "Backblaze drops the connection"]] as const) {
  mode = m; pushes.length = 0;
  const l = await lib.archiveWorkerJob(job(id)).catch((e) => e as Error);
  ok(!(l instanceof Error) && !!l && mem.has(`library/${id}/01.wav`) && mem.has(`library/${id}/job.json`), `${what}: the voiceover is saved, on R2`, String(l));
  ok(!isB2(await store.presign(`library/${id}/01.wav`)), `${what}: its link opens the R2 copy`);
  ok(!!(await store.getObj(`library/${id}/job.json`)), `${what}: it's listed`);
}
mode = "fine"; pushes.length = 0;
await lib.archiveWorkerJob(job("aaaaaaaaaaa3"));
ok(pushes.length === 1 && pushes[0].b2.includes("01.wav") && !mem.has("library/aaaaaaaaaaa3/01.wav"), "Backblaze fine: the audio goes there, once, as before", pushes);
ok(isB2(await store.presign("library/aaaaaaaaaaa3/01.wav")), "and its link opens Backblaze");
ok(isB2(await store.presign("library/aaaaaaaaaaa3/01.wav", "PUT")) && isB2(await store.presign("workspace/media/x/y.mp4")), "uploads and other files: unchanged");
mode = "busy"; pushes.length = 0;
ok((await lib.pushFromWorker("aaaaaaaaaaa4", "aaaaaaaaaaa4", ["01.wav"])) === false && pushes.length === 1, "still uploading from an earlier poll: not sent a second time");

console.log(fails ? `\n${fails} failed` : "\nall good");
process.exit(fails ? 1 : 0);
