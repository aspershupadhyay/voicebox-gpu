// JSON API behind the dashboard (cookie session or Bearer MCP_TOKEN).
import { after } from "next/server";
import { currentUser, isAuthed, sessionInfo } from "@/lib/session";
import { call, WorkerOffline } from "@/lib/worker";
import { loadWorker, STALE_MS } from "@/lib/registry";
import { archiveWorkerJob, deleteLibJob, FILE_RE, getLibJob, listLibrary, presignPath, presignPuts, putFile, putLibJob, signer, withUrls, type LibJob } from "@/lib/library";
import { getSettings, settingsFor, updateSettings, withDefaults } from "@/lib/settings";
import { describeProfile, profileFor, withProfile } from "@/lib/profiles";
import { archiveDataset, autoTrain, datasetManifest, deleteDatasetPart, listDataset, listDatasets, trainJobBody } from "@/lib/datasets";
import { archiveModel, currentModel, listModelsWithSamples } from "@/lib/voicemodel";
import { archiveKVoice, listKVoices } from "@/lib/kvoices";
import { dropTargets, getSpaces, setGoals, setTargets } from "@/lib/spacestore";
import { deleteMyVoice, getMyVoice, getSamples, isCustomVoice, listMyVoices, putMyVoice, recordSample, refSync, samplePutUrl, VOICE_RE, voicePutUrl } from "@/lib/voices";

type RefJob = { id: string; kind: string; status: string; voice: string; label?: string; version?: string; warnings?: string[];
  results: { id: string; text: string; duration: number; level_db?: number; enhanced?: boolean }[] };

/** A finished voice recording job: copy the cleaned reference into R2 (voices/<name>/) and save its metadata. Idempotent. */
async function archiveReference(job: RefJob) {
  const have = await getMyVoice(job.voice);
  if (have && have.version === job.version) return have;
  const r = job.results[0];
  const res = await call<{ failed: Record<string, string> }>(`/jobs/${job.id}/push`, { body: { targets: { "reference.wav": await voicePutUrl(job.voice) }, headers: {} }, timeoutMs: 55_000 });
  if (Object.keys(res.failed).length) throw new Error(`could not store the recording: ${Object.values(res.failed)[0]}`);
  const v = { name: job.voice, label: job.label || job.voice, transcript: r.text, duration: r.duration, version: job.version || String(Date.now()),
    created: have?.created ?? Date.now(), warnings: job.warnings ?? [], level_db: r.level_db, enhanced: !!r.enhanced };
  await putMyVoice(v);
  return v;
}

export const dynamic = "force-dynamic";
export const maxDuration = 300; // starting a Colab GPU waits on the VM to boot (lib/colab.ts)

type Ctx = { params: Promise<{ path: string[] }> };
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const err = (e: unknown, status = 502) =>
  Response.json({ error: (e as Error).message, offline: e instanceof WorkerOffline }, { status: e instanceof WorkerOffline ? 503 : status });

async function guard(req: Request, ctx: Ctx) {
  if (!(await isAuthed(req))) return { deny: Response.json({ error: "unauthorized" }, { status: 401 }) };
  return { path: (await ctx.params).path };
}

export async function GET(req: Request, ctx: Ctx) {
  const g = await guard(req, ctx);
  if (g.deny) return g.deny;
  const [a, b, c] = g.path;
  try {
    if (a === "publish") return await (await import("@/lib/publish/api")).publishGet(g.path.slice(1), new URL(req.url).searchParams);
    if (a === "pipeline" && b && ID.test(b)) return Response.json(await (await import("@/lib/pipeline")).advance(b)); // the post pipeline, moved along as it's looked at
    if (a === "pack" && b && ID.test(b)) return Response.json({ pack: await (await import("@/lib/postpack")).getPack(b) }); // the post package (lib/postpack.ts)
    if (a === "downloads" && !b) {
      // Create → Download: the list, brought up to date as it's looked at (lib/downloads.ts)
      const dl = await import("@/lib/downloads");
      const actor = { name: (await currentUser())?.name ?? "someone" };
      const rec = await loadWorker();
      const [list, cookies] = await Promise.all([dl.refresh((f) => after(f), actor), dl.cookieState()]);
      return Response.json({ list, cookies, worker: !!rec && Date.now() - rec.last_seen < STALE_MS, sources: dl.SOURCES });
    }
    if (a === "analytics" && b === "post" && (c === "youtube" || c === "instagram") && g.path[3] && ID.test(g.path[3])) {
      // one post in depth: analytics/post/<youtube|instagram>/<platform id>
      const { getPostDetail } = await import("@/lib/analytics");
      return Response.json(await getPostDetail(c, g.path[3], new URL(req.url).searchParams.get("fresh") === "1"));
    }
    if (a === "facebook" && !b) return Response.json(await (await import("@/lib/publish/facebook")).status());
    if (a === "ig-rival" && b && /^@?[A-Za-z0-9._]{1,30}$/.test(b)) {
      // Grow → Competitors → an Instagram rival: profile, posts and what works for them (lib/rivals-ig.ts, kept 3 hours)
      const { igRival } = await import("@/lib/rivals-ig");
      return Response.json(await igRival(b, new URL(req.url).searchParams.get("fresh") === "1"));
    }
    if (a === "analytics" && !b) {
      // the Analytics page: ?range=7|28|90, &acc=<brand id> one brand (left out: every account), &fresh=1 asks YouTube
      // and Instagram again instead of the 30-minute copy. An older copy is answered at once (stale: true), and the page
      // then asks again with &wait=1, which rebuilds it inside that request. Not after the response: Workers cancel
      // waitUntil work about 30 s in, and a build of every account takes longer, so the page sat on "Updating…".
      const q = new URL(req.url).searchParams;
      const { getAnalytics, RANGES } = await import("@/lib/analytics");
      const range = (RANGES as readonly number[]).includes(Number(q.get("range"))) ? (Number(q.get("range")) as (typeof RANGES)[number]) : 28;
      const acc = (q.get("acc") ?? "").slice(0, 64) || null;
      return Response.json(await getAnalytics(range, q.get("fresh") === "1", q.get("wait") === "1" ? undefined : null, acc));
    }
    if (a === "upload-keys" && !b) return Response.json({ keys: await (await import("@/lib/inbox")).listKeys() });
    if (a === "automation" && b === "keys") return Response.json({ keys: await (await import("@/lib/auto/keys")).listModelKeys() });
    if (a === "automation" && !b) {
      // Settings → Automation: the switches, today's units, the approvals inbox and the call log (lib/auto/control.ts)
      const ac = await import("@/lib/auto/control");
      const q = new URL(req.url).searchParams;
      // everything at once: one read of the week's log serves both the log and the scorecards, and Colab's balance
      // (Google's API, seconds when it's slow) gets two seconds before the page goes without it
      const model = q.get("model") || undefined;
      const [control, units, approvals, week, keys, platform, flows, lessons, key_usage, projects] = await Promise.all([
        ac.getControl(),
        Promise.race([ac.unitsToday(), new Promise<null>((r) => setTimeout(() => r(null), 2000))]).catch(() => null),
        ac.listApprovals(),
        ac.readLog({ limit: 1000, since: Date.now() - 7 * 86_400_000, days: 8 }),
        import("@/lib/auto/secrets").then((s) => s.secretsStatus()),
        import("@/lib/auto/repo").then((r) => r.PLATFORM),
        import("@/lib/auto/flows").then(async (f) => { const [list, runs] = await Promise.all([f.listFlows(), f.listRuns()]); return { list, runs: runs.slice(0, 15) }; }),
        import("@/lib/auto/memory").then(async (m) => (await m.lessons()).slice(0, 60)),
        ac.keyUsage().catch(() => ({})),
        import("@/lib/auto/projects").then(async (p) => (await p.listProjects().catch(() => [])).slice(0, 30).map(p.summary)),
      ]);
      const since = Date.now() - 2 * 86_400_000;
      const log = week.filter((e) => e.t >= since && (!model || e.model === model)).slice(0, 150);
      return Response.json({ control, units: units ?? { spent: null, balance: null, day: new Date().toISOString().slice(0, 10) }, approvals: approvals.slice(0, 60), log,
        ask_first: ac.ASK_FIRST, keys, platform, flows, lessons, cards: (await import("@/lib/auto/agents")).scorecards(week).slice(0, 12), key_usage, projects });
    }
    if (a === "live" && b === "pins") {
      // Grow's sidebar: the rivals you pinned, with the name and picture YouTube gave
      const { loadLive, loadRivals, rivalSlug } = await import("@/lib/live");
      const [s, rivals] = await Promise.all([loadLive(), loadRivals()]);
      return Response.json({ pins: rivals.filter((r) => r.pinned).map((r) => {
        const c = Object.values(s.chans).find((x) => x.id === s.found[`${r.net}:${r.handle.toLowerCase()}`]?.id);
        return { key: `${r.net}:${r.handle}`, net: r.net, name: c?.name ?? r.handle.replace(/^@/, ""), avatar: c?.avatar ?? null, href: `/analytics/competitors/${rivalSlug(r)}` };
      }) });
    }
    if (a === "live" && !b) {
      // Grow's minute-by-minute state. The page only asks while it's visible and in use, and each ask marks someone as
      // watching, which is what lets the minute timer read the platforms. If the timer hasn't run for 90 s (down, or
      // the first visit after a quiet spell), the check runs right after this response instead
      const { liveView, loadLive, loadRivals, markSeen, tick } = await import("@/lib/live");
      const [s, rivals] = await Promise.all([loadLive(), loadRivals()]);
      after(() => markSeen().catch(() => {}));
      if (Date.now() - s.at > 90_000) after(() => tick(40_000).then(() => {}, () => {}));
      return Response.json(liveView(s, rivals));
    }
    if (a === "status") {
      // the GPU that would take the next job: Colab or Modal (lib/gpus.ts). A sleeping Modal counts as online (a job
      // wakes it) but is never asked for /health here: every open tab polls this
      const g = await import("@/lib/gpus");
      const s = await g.gpuState();
      const gpus = g.describe(s);
      const up = g.order(s).find((b) => (g.isCloud(b) ? s[b].awake : b === "kaggle" ? s.kaggle.online : s.colab.online))
        ?? g.order(s).find((b) => (g.isCloud(b) && s[b].available) || (b === "kaggle" && s.kaggle.configured && !s.kaggle.over));
      const rec = up === "kaggle" && s.kaggle.online ? s.kaggle.rec : s.colab.rec;
      if (up === "kaggle" && !s.kaggle.online) return Response.json({ online: true, backend: up, asleep: true, starting: !!s.kaggle.starting_since, engines: {}, queue: 0, gpus });
      if (!up) return Response.json({ online: false, reason: !rec ? "never registered" : "heartbeat stale", last_seen: rec?.last_seen, gpus });
      if (g.isCloud(up) && !s[up].awake) return Response.json({ online: true, backend: up, asleep: true, engines: {}, queue: 0, gpus });
      if (g.isCloud(up)) {
        // an awake cloud GPU is answered from its heartbeat (a minute old at most): asking it would restart its sleep
        // timer on every tab's poll, and it would never fall asleep
        const r = s[up].rec!;
        return Response.json({ online: true, backend: up, last_seen: r.last_seen, version: r.version, gpu: r.gpu, engines: r.engines ?? {}, loaded: r.loaded ?? [],
          queue: r.queue ?? 0, running: [], uptime_s: r.started_at ? Math.max(0, Math.round(Date.now() / 1000 - r.started_at)) : undefined, from_heartbeat: true, gpus });
      }
      try {
        const h = await call<object>("/health", { timeoutMs: 8000 });
        return Response.json({ online: true, backend: up, last_seen: rec?.last_seen, ...h, gpus });
      } catch (e) {
        return Response.json({ online: false, reason: (e as Error).message, last_seen: rec?.last_seen, gpus });
      }
    }
    if (a === "voices") return Response.json(await call("/voices"));
    if (a === "samples") return Response.json(await getSamples());
    if (a === "myvoices") return Response.json({ voices: await listMyVoices() });
    if (a === "settings") return Response.json(settingsFor(await getSettings(), (await currentUser())?.id));
    if (a === "gpus" && b === "deploys") {
      // Settings → GPU & engines → Deploy: which clouds have their tokens saved (never the tokens) and the recent deploys
      const cd = await import("@/lib/clouddeploy");
      return Response.json({ tokens: await cd.tokensStatus(), deploys: await cd.listDeploys() });
    }
    if (a === "gpus" && !b) { const g = await import("@/lib/gpus"); const s = await g.gpuState(); return Response.json({ ...g.describe(s), modal_url: s.prefs.modal_url, cerebrium_url: s.prefs.cerebrium_url }); }
    if (a === "ratings" && b && c) {
      const job = new URL(req.url).searchParams.get("job") ?? undefined;
      const { ratingsOf } = await import("@/lib/ratings");
      return Response.json(await ratingsOf(b, c, job && ID.test(job) ? job : undefined));
    }
    if (a === "profile" && b && c) {
      const style = new URL(req.url).searchParams.get("style") ?? "tech";
      return Response.json(await describeProfile(b, c, style) ?? { engine: b, voice: c, style, jobs: 0 });
    }
    if (a === "colab" && !b) return Response.json(await (await import("@/lib/colab")).status());
    if (a === "security" && !b) {
      // who can get in and from where, this browser's session, and the last sign-ins
      const acc = await import("@/lib/access");
      const s = await getSettings();
      const env = (process.env.WORKSPACE_EMAILS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
      const [members, nopass] = await Promise.all([import("@/lib/data").then((m) => m.listMembers()).catch(() => []),
        import("@/lib/users").then((u) => u.withoutPassword()).catch(() => [] as string[])]);
      const emails = [...new Set([...env, ...s.workspace_emails, ...members.map((m) => m.email.toLowerCase())])];
      const people = emails.map((email) => ({ email, name: members.find((m) => m.email.toLowerCase() === email)?.name ?? null,
        on_vercel: env.includes(email), invited: s.workspace_emails.includes(email), member: members.some((m) => m.email.toLowerCase() === email), no_password: nopass.includes(email) }));
      const { allowedLogins } = await import("@/lib/github");
      return Response.json({ session: await sessionInfo(), me: (await currentUser())?.email ?? null, people, github: await allowedLogins(),
        log: await acc.signInLog(), session_days: (await import("@/lib/session")).SESSION_DAYS });
    }
    if (a === "health" && !b) {
      // the Health page: what's working, what isn't (job notes in R2) + the worker's own state and self-check
      const { healthSummary } = await import("@/lib/telemetry");
      const { WORKER_VERSION } = await import("@/lib/bundle");
      const [worker, metrics] = await Promise.all([call<Record<string, unknown>>("/health", { timeoutMs: 8000 }).catch((e: Error) => ({ offline: e.message })),
        call<Record<string, unknown>>("/metrics", { timeoutMs: 8000 }).catch(() => null)]); // older workers have no /metrics
      return Response.json({ ...(await healthSummary()), worker, metrics, latest_version: WORKER_VERSION });
    }
    if (a === "coach" && b && VOICE_RE.test(b)) return Response.json(await (await import("@/lib/coach")).report(b));
    if (a === "datasets" && !b) return Response.json({ datasets: await listDatasets() });
    if (a === "datasets" && b && VOICE_RE.test(b)) return Response.json(c === "manifest" ? await datasetManifest(b) : await listDataset(b));
    if (a === "model" && !b) return Response.json({ model: await currentModel(new URL(req.url).searchParams.get("name") ?? undefined) });
    if (a === "models" && !b) return Response.json({ models: await listModelsWithSamples() });
    if (a === "qmodels" && !b) return Response.json({ models: await (await import("@/lib/qwenmodels")).listQwenModelsWithSamples() });
    if (a === "kvoices" && !b) return Response.json({ voices: await listKVoices() });
    if (a === "spaces" && !b) return Response.json(await getSpaces());
    if (a === "radar") {
      // Grow → Radar (lib/radar-data.ts): the sweep, watchlist and track record; radar/kw?q= one keyword; radar/compare?q=a|b
      const rd = await import("@/lib/radar-data");
      const q = new URL(req.url).searchParams;
      const fmt = (["yt_video", "yt_short", "ig_reel", "ig_post"] as const).find((f) => f === q.get("fmt")) ?? null;
      if (!b) { after(() => rd.refreshWatch().catch(() => null)); return Response.json(await rd.overview(q.get("fresh") === "1", (p) => after(p))); }
      if (b === "kw") return Response.json(await rd.keyword(q.get("q") ?? "", { geo: q.get("geo") ?? undefined, fmt, deep: q.get("deep") === "1", fresh: q.get("fresh") === "1" }));
      if (b === "compare") return Response.json({ results: await rd.compare((q.get("q") ?? "").split("|").filter(Boolean), { geo: q.get("geo") ?? undefined, fmt }) });
    }
    if (a === "writing" && !b) {
      // the Writing room: your posts and scores, rivals' uploads, what lengths and tags work, captions per target
      const { writingData } = await import("@/lib/writing-data");
      return Response.json(await writingData((p) => after(p)));
    }
    if (a === "files") {
      // the Files page: the folder tree (with video posters), the generated items as files, the sidebar's favourites
      const fm = await import("@/lib/filemanager");
      if (!b) {
        const t = await fm.treeForBrowser();
        const { expired, emptyFolders, tidyFolders } = await import("@/lib/files");
        // tidying empty folders into the trash is switched off until 2026-11-10's loss of 179 files is understood:
        // nothing may put things in the trash by itself until then (docs/FEEDBACK.md)
        void emptyFolders; void tidyFolders;
        if (expired(t).length) after(() => fm.purgeTrash().catch(() => null));
        return Response.json(t);
      }
      if (b === "items") {
        const { listSummaries } = await import("@/lib/library");
        const [sums, sign] = await Promise.all([listSummaries(), signer()]);
        return Response.json({ jobs: await Promise.all(sums.map(async (j) => ({
          ...j,
          cover: j.image ? await sign(j.id, j.image.thumb) : j.video?.poster ? await sign(j.id, "poster.jpg") : null,
          audio: (!j.kind || j.kind === "tts") && j.first ? await sign(j.id, `${j.first}.wav`) : null,
        }))) });
      }
      if (b === "favourites") return Response.json({ items: await fm.favourites() });
      if (b === "insight") {
        const ins = await import("@/lib/insight");
        if (c === "emb") return Response.json(await ins.getEmbeddings());
        return Response.json(await ins.insightForBrowser());
      }
      if (b === "shares") {
        const q = new URL(req.url).searchParams;
        return Response.json({ shares: await (await import("@/lib/shares")).listShares({ kind: q.get("kind") ?? undefined, ref: q.get("ref") ?? undefined }) });
      }
      if (b === "carousels") {
        // a post's photos and clips as one stack: every carousel, one post's (?post=<id>) or one (/carousels/<id>)
        const id = g.path[2];
        try {
          if (id && g.path[3] === "checks") return Response.json(await fm.carouselChecks(decodeURIComponent(id)));
          if (id && g.path[3] === "stats") return Response.json(await fm.carouselStats(decodeURIComponent(id)));
          if (id) return Response.json(await fm.carouselDetail(decodeURIComponent(id)));
          return Response.json({ carousels: await fm.carouselList({ post_id: new URL(req.url).searchParams.get("post") ?? undefined }) });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: (e as { status?: number }).status ?? 502 });
        }
      }
    }
    if (a === "logs" && b) return Response.json(await call(`/logs/${b}?n=200`));
    if (a === "jobs" && !b) return Response.json(await call("/jobs"));
    if (a === "jobs" && b) {
      const job = await call<Parameters<typeof archiveWorkerJob>[0]>(`/jobs/${b}`);
      if (new URL(req.url).searchParams.has("raw")) return Response.json(job); // status only, no archiving (sample script)
      await (await import("@/lib/telemetry")).noteJob(job as unknown as Parameters<typeof import("@/lib/telemetry").noteJob>[0]).catch(() => null); // Health page
      if (job.kind === ("dataset" as string)) {
        const dj = job as unknown as Parameters<typeof archiveDataset>[0];
        const stored = job.status === "done" ? await archiveDataset(dj) : null;
        const part = stored ? await autoTrain(dj, stored) : null;
        return Response.json({ ...job, part });
      }
      if (job.kind === ("voicewalk" as string)) {
        const kvoice = job.status === "done" ? await archiveKVoice(job as unknown as Parameters<typeof archiveKVoice>[0]) : null;
        return Response.json({ ...job, kvoice_saved: kvoice });
      }
      if (job.kind === ("train" as string)) {
        const qwen = (job as unknown as { train_engine?: string }).train_engine === "qwen";
        const model = job.status !== "done" ? null : qwen
          ? await (await import("@/lib/qwenmodels")).archiveQwenModel(job as unknown as Parameters<typeof import("@/lib/qwenmodels").archiveQwenModel>[0])
          : await archiveModel(job as unknown as Parameters<typeof archiveModel>[0]);
        const log = job.status === "error" ? await call<{ text: string }>("/logs/train?n=60").then((r) => r.text.slice(-6000)).catch(() => null) : null;
        return Response.json({ ...job, model, log });
      }
      if (job.kind === ("reference" as string)) {
        const myvoice = job.status === "done" ? await archiveReference(job as unknown as RefJob) : null;
        return Response.json({ ...job, myvoice });
      }
      if (job.kind === ("eagle" as string)) return Response.json(job); // a draft model, not audio: nothing for the Library
      const lib = job.status === "done" ? await archiveWorkerJob(job) : null;
      return Response.json({ ...job, library: lib });
    }
    if (a === "library" && !b) {
      const [jobs, sign] = await Promise.all([listLibrary(), signer()]);
      return Response.json({ jobs: await Promise.all(jobs.map((j) => withUrls(j, sign))) });
    }
    if (a === "library" && b) {
      const j = await getLibJob(b);
      return j ? Response.json(await withUrls(j, await signer())) : Response.json({ error: "not found" }, { status: 404 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  } catch (e) {
    return err(e);
  }
}

export async function POST(req: Request, ctx: Ctx) {
  const g = await guard(req, ctx);
  if (g.deny) return g.deny;
  const [a, b, c] = g.path;
  try {
    let body = await req.json().catch(() => ({}));
    if (a === "publish") return await (await import("@/lib/publish/api")).publishPost(g.path.slice(1), body);
    if (a === "gpus" && (b === "kaggle-start" || b === "kaggle-stop")) {
      // Settings → GPU & engines → Kaggle: start the notebook now, or stop it (it ends itself at its next heartbeat)
      const gp = await import("@/lib/gpus");
      if (b === "kaggle-stop") {
        await gp.setPrefs({ kaggle_stop: true });
        const { loadWorker, saveWorker } = await import("@/lib/registry");
        const rec = await loadWorker("kaggle").catch(() => null);
        if (rec) await saveWorker({ ...rec, last_seen: 0 }, "kaggle");
        return Response.json({ ok: true });
      }
      const by = (await currentUser())?.name ?? "dashboard";
      const origin = (await import("@/lib/colab")).appOrigin(new URL(req.url).origin) || new URL(req.url).origin;
      return Response.json(await (await import("@/lib/kaggle")).startKaggle(origin, by, body?.force === true));
    }
    const cl = a === "gpus" ? b?.match(/^(modal|cerebrium)-(stop|test|setup|tokens|deploy)$/) : null;
    if (cl) {
      const cloud = cl[1] as "modal" | "cerebrium";
      const gp = await import("@/lib/gpus");
      if (cl[2] === "tokens" || cl[2] === "deploy") {
        // deploy from the website (lib/clouddeploy.ts): the cloud's tokens are saved and deploys started by a signed-in
        // person in the browser only, never a model or a token caller
        if (req.headers.get("authorization") || !(await currentUser()) && !(await sessionInfo())) return Response.json({ error: "do this from the dashboard" }, { status: 403 });
        const cd = await import("@/lib/clouddeploy");
        const by = (await currentUser())?.name ?? "dashboard";
        if (cl[2] === "tokens") return Response.json({ tokens: await cd.setTokens(cloud, body ?? {}, by) });
        const d = await cd.startDeploy(cloud, by);
        return Response.json({ deploy: { id: d.id, cloud: d.cloud, at: d.at, status: d.status } });
      }
      if (cl[2] === "stop") { await gp.stopCloud(cloud); return Response.json({ ok: true }); } // shuts down within a minute
      if (cl[2] === "test") return Response.json(await (await import("@/lib/worker")).testModal(undefined, cloud)); // wake it: proof it works
      // Set up: the commands to paste, with the cloud key in them (Modal and Cerebrium share it, so it's made once and
      // reused; new_key: true replaces it, and every cloud GPU then needs its setup run again). A signed-in person in
      // the browser only: never handed to a model or a token caller
      if (req.headers.get("authorization")) return Response.json({ error: "set it up from the dashboard" }, { status: 403 });
      const by = (await currentUser())?.name ?? "dashboard";
      const key = (body?.new_key !== true && (await gp.modalKey())) || (await gp.newModalKey(by));
      const origin = (await import("@/lib/colab")).appOrigin(new URL(req.url).origin) || new URL(req.url).origin;
      return Response.json({ commands: gp.setupCommands(key, origin, cloud) }, { headers: { "Cache-Control": "no-store" } });
    }
    if (a === "gpus" && !b) {
      // Settings → GPU & engines: which GPU goes first, falling back to the other, Modal's address and monthly cap
      const gp = await import("@/lib/gpus");
      await gp.setPrefs(body);
      const s = await gp.gpuState();
      return Response.json({ ...gp.describe(s), modal_url: s.prefs.modal_url, cerebrium_url: s.prefs.cerebrium_url });
    }
    if (a === "facebook" && b === "disconnect") {
      // Grow → Competitors → Disconnect Facebook: forgets the Page tokens (Instagram rivals stop updating)
      const fb = await import("@/lib/publish/facebook");
      await fb.disconnect();
      return Response.json(await fb.status());
    }
    if (a === "analytics" && b === "brands") {
      // Grow → Audience → Accounts → Group accounts: put an account in a brand by hand ({ account, brand }; an empty
      // brand goes back to matching by name). The brands are worked out again on the next report, no platform calls
      const br = await import("@/lib/brands");
      return Response.json({ groups: await br.setGroup(String(body.account ?? ""), typeof body.brand === "string" ? body.brand : null) });
    }
    if (a === "radar") {
      // Grow → Radar: watch / unwatch a keyword, the lane (seeds and countries), a title's SEO score
      const rd = await import("@/lib/radar-data");
      const by = (await currentUser())?.name ?? "Dashboard";
      const fmt = (["yt_video", "yt_short", "ig_reel", "ig_post"] as const).find((f) => f === body.fmt) ?? null;
      if (b === "watch") return Response.json(await rd.watch(String(body.q ?? ""), by, fmt));
      if (b === "unwatch") return Response.json({ watch: await rd.unwatch(String(body.q ?? "")) });
      if (b === "config") return Response.json(await rd.setConfig({ seeds: Array.isArray(body.seeds) ? body.seeds.map(String) : undefined, geos: Array.isArray(body.geos) ? body.geos.map(String) : undefined }));
    }
    if (a === "pack" && b && ID.test(b)) {
      // the post package: { keyword?, credit?, overwrite?, preview? } researched and put on the post, its captions and plans
      const pp = await import("@/lib/postpack");
      const actor = { name: (await currentUser())?.name ?? "someone" };
      const o = { keyword: typeof body.keyword === "string" ? body.keyword.slice(0, 80) : null, credit: typeof body.credit === "string" ? body.credit.slice(0, 200) : null };
      if (body.preview === true) return Response.json({ pack: await pp.buildPack(b, { ...o, by: actor.name }), changed: [] });
      return Response.json(await pp.packPost(b, actor, { ...o, overwrite: body.overwrite === true }));
    }
    if (a === "downloads") {
      // { urls: [...], folder?, name?, post? } starts downloads; /<id>/retry; /cookies { text } sets the sign-ins
      const dl = await import("@/lib/downloads");
      const actor = { name: (await currentUser())?.name ?? "someone" };
      try {
        if (b === "cookies") return Response.json(await dl.setCookies(typeof body.text === "string" ? body.text : null, typeof body.site === "string" ? body.site.slice(0, 100) : null));
        if (b && ID.test(b) && c === "retry") return Response.json({ download: await dl.retryDownload(b, actor, (f) => after(f)) });
        if (!b) {
          const urls = (Array.isArray(body.urls) ? body.urls : [body.url]).map(String).flatMap((u: string) => u.split(/\s+/)).filter((u: string) => /^https?:\/\//i.test(u));
          return Response.json({ list: await dl.startDownloads(urls, { folder: body.folder ? String(body.folder) : null, name: body.name ? String(body.name) : null, post: body.post && ID.test(String(body.post)) ? String(body.post) : null, again: body.again === true }, actor, (f) => after(f)) });
        }
      } catch (e) {
        if (e instanceof dl.DlError) return Response.json({ error: e.message }, { status: e.status });
        throw e;
      }
    }
    if (a === "autopost" && !b) {
      // the one click (Files): { files: ["m:<id>"…], go: "arm" | "now" | "draft", spaces?, keyword?, credit? }
      const pp = await import("@/lib/postpack");
      const spaces = Array.isArray(body.spaces) ? body.spaces.map(String).filter((x: string) => ["yt_video", "yt_short", "ig_reel", "ig_post"].includes(x)) : undefined;
      const go = (["draft", "arm", "now"] as const).find((x) => x === body.go) ?? "arm";
      return Response.json(await pp.autoPost(Array.isArray(body.files) ? body.files.map(String) : [], { name: (await currentUser())?.name ?? "someone" },
        { go, spaces, keyword: typeof body.keyword === "string" ? body.keyword.slice(0, 80) : null, credit: typeof body.credit === "string" ? body.credit.slice(0, 200) : null }));
    }
    if (a === "pipeline" && b && ID.test(b)) {
      // the post pipeline: { step: "all" | "voice" | "subtitles" | "thumbnail" | "schedule", force? }, or /<post>/stop
      const pl = await import("@/lib/pipeline");
      if (c === "stop") return Response.json(await pl.stopPipeline(b));
      const step = String(body.step ?? "all");
      if (step !== "all" && !(pl.STEPS as readonly string[]).includes(step)) return Response.json({ error: "bad step" }, { status: 400 });
      return Response.json(await pl.runPipeline(b, step as never, (await currentUser())?.name ?? "someone", { force: body.force === true }));
    }
    if (a === "settings") {
      const who = (await currentUser())?.id;
      return Response.json(settingsFor(await updateSettings(body, who), who));
    }
    if (a === "automation") {
      // only a person signed in on this site decides: never a bearer token (that's what models hold)
      const ac = await import("@/lib/auto/control");
      const person = req.headers.get("authorization") ? null : await sessionInfo();
      if (!person) return Response.json({ error: "only a person signed in to the dashboard can do this" }, { status: 403 });
      const by = (await currentUser())?.name ?? person.who;
      if ((b === "approve" || b === "deny") && typeof body.id === "string")
        return Response.json(await ac.decideApproval(body.id, b === "approve", by, typeof body.note === "string" ? body.note : undefined));
      if (b === "settings") return Response.json(await ac.setControl({ cap_units: body.cap_units, ask_first: body.ask_first, repos: body.repos, key_cap: body.key_cap }, by));
      if (b === "stop") return Response.json(await ac.stopAll(by, "stopped from the dashboard"));
      if (b === "resume") return Response.json(await ac.setControl({ paused: false }, by));
      if (b === "secret") {
        // a key a tool uses (GitHub, search), saved encrypted and never sent back (lib/auto/secrets.ts)
        const sc = await import("@/lib/auto/secrets");
        const name = String(body.name ?? "");
        if (!(name in sc.SECRETS)) return Response.json({ error: "no such key" }, { status: 400 });
        try { return Response.json(await sc.setSecret(name as never, typeof body.value === "string" ? body.value : null, by)); }
        catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }); }
      }
      if (b === "keys") {
        // a model key (lib/auto/keys.ts): made here, shown once; revoked here
        const mk = await import("@/lib/auto/keys");
        if (typeof body.revoke === "string") { await mk.revokeModelKey(body.revoke); return Response.json({ ok: true }); }
        try { return Response.json(await mk.createModelKey(String(body.name ?? ""), typeof body.role === "string" ? body.role : undefined, by)); }
        catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }); }
      }
      if (b === "lesson" && typeof body.id === "string") {
        // the owner's call on a lesson: approve (every model gets it through playbook), reject, or promote into
        // docs/FEEDBACK.md by a PR (lib/auto/memory.ts)
        const mem = await import("@/lib/auto/memory");
        if (body.decision === "promote") return Response.json(await mem.promote(body.id, by));
        if (body.decision === "approve" || body.decision === "reject")
          return Response.json(await mem.decideLesson(body.id, body.decision === "approve" ? "approved" : "rejected", by, { text: typeof body.text === "string" ? body.text : undefined }));
      }
      if (b === "project" && typeof body.id === "string" && body.stop === true) {
        // the owner's Stop on a model's project: no more calls under it, its jobs cancelled (lib/auto/projects.ts)
        const pr = await import("@/lib/auto/projects");
        return Response.json(pr.summary(await pr.stopProject(body.id, by)));
      }
      if (b === "flow" && typeof body.id === "string") {
        // a workflow switched on or off, run now, deleted, or a run stopped (lib/auto/flows.ts)
        const fl = await import("@/lib/auto/flows");
        if (typeof body.enabled === "boolean") { await fl.setEnabled(body.id, body.enabled); return Response.json({ ok: true }); }
        if (body.delete === true) { await fl.deleteFlow(body.id); return Response.json({ ok: true }); }
        if (body.stop === true) return Response.json(await fl.stopRun(body.id, by));
        if (body.run === true) {
          const f = await fl.getFlow(body.id);
          if (!f) return Response.json({ error: "no such workflow" }, { status: 404 });
          const r = await fl.startRun(f, { trigger: "by hand", by });
          after(() => fl.advance(r, Date.now() + 240_000).then(() => {}, () => {}));
          return Response.json({ run: r.id });
        }
      }
    }
    if (a === "upload-keys") {
      const inbox = await import("@/lib/inbox");
      if (b === "revoke") { await inbox.revokeKey(String(body.id ?? "")); return Response.json({ ok: true }); }
      const who = await currentUser();
      return Response.json(await inbox.createKey(String(body.name ?? ""), who?.name ?? "Access token"));
    }
    if (a === "live" && b === "rivals") {
      // { add: { handle, net } } | { remove: "youtube:@handle" } | { pin: { handle: "youtube:@handle", on } }
      const { editRivals } = await import("@/lib/live");
      const net = body.add?.net === "instagram" ? "instagram" : "youtube";
      return Response.json({ rivals: await editRivals({
        add: body.add?.handle ? { handle: String(body.add.handle).slice(0, 200), net } : undefined,
        remove: body.remove ? String(body.remove).slice(0, 200) : undefined,
        pin: body.pin?.handle ? { handle: String(body.pin.handle).slice(0, 200), on: !!body.pin.on } : undefined,
      }) });
    }
    if (a === "speakable") return Response.json(await call("/speakable", { body }));
    if (a === "coach") {
      // the voice coach: rate a line, get the next recording script, or act on a model comparison
      const coach = await import("@/lib/coach");
      if (b === "rate") {
        // every voice's ratings are kept (lib/ratings.ts); a trained voice's also go to its coach
        const input = { engine: String(body.engine ?? ""), voice: String(body.voice ?? ""), job: String(body.job ?? ""), line: String(body.line ?? ""),
          rating: Number(body.rating) || 0, text: body.text ? String(body.text) : undefined, duration: Number(body.duration) || 0 };
        if (!ID.test(input.job)) return Response.json({ error: "bad job" }, { status: 400 });
        const { rateLine } = await import("@/lib/ratings");
        const saved = await rateLine({ ...input, match: body.match, sim: body.sim });
        if (await coach.personOf(input.engine, input.voice)) await coach.rate(input).catch(() => null);
        return Response.json(saved);
      }
      if (b && VOICE_RE.test(b) && c === "script") return Response.json(await coach.nextScript(b, Number(body.minutes) || 8));
      if (b && VOICE_RE.test(b) && (c === "polish" || c === "practice")) {
        // RLHF: polish the model in use on preference pairs, or voice practice takes to collect more pairs
        const pairs = await import("@/lib/pairs");
        const job = await call("/jobs", { body: c === "polish" ? await pairs.dpoJobBody(b) : await withProfile(await pairs.practiceJobBody(b, Number(body.count) || 40)) });
        return Response.json(job, { status: 202 });
      }
      if (b && VOICE_RE.test(b) && c === "gate" && (body.action === "use" || body.action === "compare") && ID.test(String(body.job ?? "")))
        return Response.json(await coach.gateAction(b, body.action, String(body.job)));
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (a === "files") return await filesAction(b, c, body, g.path[3], new URL(req.url).origin);
    if (a === "spaces" && b === "goals") return Response.json({ goals: await setGoals(body.goals) });
    if (a === "captions" && b && ID.test(b)) {
      // a post's captions fitted per target (Writing room → Captions); "" for a space goes back to the post's caption
      const { setCaptions } = await import("@/lib/captions");
      return Response.json({ captions: await setCaptions(b, body.captions) });
    }
    if (a === "spaces" && b && ID.test(b)) {
      // a post's targets (where it goes, cross-posting); the post's platforms / stage / publish time follow
      const who = await currentUser();
      return Response.json({ targets: await setTargets(b, body.targets, who ? { id: who.id, name: who.name } : { name: "someone" }) });
    }
    if (a === "jobs" && !b) {
      if (!body.kind || ["story", "revoice", "clean"].includes(body.kind)) body = await withProfile(withDefaults(body, settingsFor(await getSettings(), (await currentUser())?.id)));
      if (body.kind === "story" || body.kind === "clean") {
        // uploads: scene images (scenes[i].image_key), the music bed (music_key), the recording to clean (source_key)
        const up = async (k: unknown) => {
          if (!/^uploads\/[A-Za-z0-9._-]+$/.test(String(k))) throw new Error("bad upload key");
          return presignPath(String(k), 3600);
        };
        if (Array.isArray(body.scenes)) body.scenes = await Promise.all(body.scenes.map(async (s: Record<string, unknown>) =>
          s.image_key ? { ...s, image_url: await up(s.image_key), image_key: undefined } : s));
        if (body.music_key) body.music_url = await up(body.music_key);
        if (body.source_key) body.url = await up(body.source_key);
        delete body.music_key; delete body.source_key;
      }
      if (body.kind === "transcribe") {
        // uploads live in the private bucket: hand the worker short-lived presigned links
        body.sources = await Promise.all(
          (body.sources ?? []).map(async (s: { blob?: string; url?: string }) =>
            s.blob ? { ...s, url: await presignPath(s.blob), blob: undefined } : s),
        );
        if (body.library) {
          // transcribe files already in the library (e.g. subtitles for an older voice job)
          const lib = await getLibJob(String(body.library));
          if (!lib) throw new Error("library job not found");
          const sign = await signer();
          body.sources = await Promise.all(lib.results.map(async (r) => ({ id: r.id, name: `${r.id}.wav`, text: r.text, start: r.start, url: await sign(lib.id, `${r.id}.wav`) })));
          body.label = body.label || `Subtitles · ${lib.label || lib.id}`;
          body.attach_to = lib.id;
        }
      }
      if (body.kind === "video") {
        // the start frame: an upload (uploads/...) or a library video's poster/source frame
        if (body.image_key) {
          if (!/^uploads\/[A-Za-z0-9._-]+$/.test(String(body.image_key))) throw new Error("bad image_key");
          body.image_url = await presignPath(String(body.image_key), 3600);
        } else if (body.image_from) {
          const lib = await getLibJob(String(body.image_from));
          if (lib?.kind === "image" && lib.images?.length) body.image_url = await presignPath(`library/${lib.id}/${lib.images[Math.max(0, Math.min(lib.images.length - 1, Number(body.image_index) || 0))].file}`, 3600);
          else if (!lib?.video?.poster) throw new Error("that library item has no frame to start from");
          else body.image_url = await presignPath(`library/${lib.id}/${body.image_frame === "source" && lib.gen?.source ? "source.jpg" : "poster.jpg"}`, 3600);
        }
        delete body.image_key; delete body.image_from; delete body.image_index;
      }
      if (body.kind === "image" || body.kind === "animate") {
        // uploads (uploads/...) or library items -> short-lived presigned links the worker can fetch
        const upload = async (k: unknown) => {
          if (!/^uploads\/[A-Za-z0-9._-]+$/.test(String(k))) throw new Error("bad upload key");
          return presignPath(String(k), 3600);
        };
        const fromLib = async (id: unknown) => {
          const [lid, n] = String(id).split(":"); // "<library id>:<image index>" picks one image of a set
          const lib = await getLibJob(lid);
          if (!lib) throw new Error("library item not found");
          if (lib.kind === "image" && lib.images?.length) return presignPath(`library/${lib.id}/${lib.images[Math.max(0, Math.min(lib.images.length - 1, Number(n) || 0))].file}`, 3600);
          if (lib.video?.poster) return presignPath(`library/${lib.id}/poster.jpg`, 3600);
          throw new Error("that library item has no image");
        };
        if (body.kind === "image") {
          const keys: unknown[] = Array.isArray(body.image_keys) ? body.image_keys.slice(0, 10) : [];
          const libs: unknown[] = Array.isArray(body.image_from) ? body.image_from.slice(0, 10) : [];
          body.image_urls = [...await Promise.all(keys.map(upload)), ...await Promise.all(libs.map(fromLib))].slice(0, 10);
          delete body.image_keys; delete body.image_from;
        } else {
          if (body.image_key) body.image_url = await upload(body.image_key);
          else if (body.image_from) body.image_url = await fromLib(body.image_from);
          if (body.video_key) body.video_url = await upload(body.video_key);
          else if (body.video_from) {
            const lib = await getLibJob(String(body.video_from));
            if (!lib || lib.kind !== "video") throw new Error("pick a video from the library");
            body.video_url = await presignPath(`library/${lib.id}/video.mp4`, 3600);
          }
          delete body.image_key; delete body.image_from; delete body.video_key; delete body.video_from;
        }
      }
      if (body.kind === "revoice") {
        // the performance: an upload (uploads/...) or a library video's soundtrack
        if (body.source_key) {
          if (!/^uploads\/[A-Za-z0-9._-]+$/.test(String(body.source_key))) throw new Error("bad source_key");
          body.url = await presignPath(String(body.source_key), 3600);
        } else if (body.source_from) {
          const lib = await getLibJob(String(body.source_from));
          if (!lib || lib.kind !== "video") throw new Error("pick a video from the library");
          body.url = await presignPath(`library/${lib.id}/video.mp4`, 3600);
        }
        delete body.source_key; delete body.source_from;
      }
      if (body.kind === "dataset") {
        // recordings for your own voice model: uploads -> short-lived links
        const name = String(body.name ?? "");
        if (!VOICE_RE.test(name)) throw new Error("name: lowercase letters, digits, - or _");
        body.sources = await Promise.all((body.sources ?? []).slice(0, 20).map(async (s: { key?: string; name?: string }) => {
          if (!/^uploads\/[A-Za-z0-9._-]+$/.test(String(s.key))) throw new Error("bad upload key");
          return { name: s.name, url: await presignPath(String(s.key), 6 * 3600) };
        }));
      }
      if (body.kind === "train") {
        // train your own voice on the worker: every collected session travels as a signed link
        const name = String(body.name ?? "");
        if (!VOICE_RE.test(name)) throw new Error("name: lowercase letters, digits, - or _");
        body = { ...body, ...(await trainJobBody(name, body.label, body.engine === "qwen" ? "qwen" : "orpheus")) };
      }
      if (body.kind === "voicewalk") {
        // find your voice in Kokoro: the recording to match travels as a signed link
        const name = String(body.name ?? "");
        if (!VOICE_RE.test(name)) throw new Error("name: lowercase letters, digits, - or _");
        const ref = isCustomVoice(String(body.voice ?? "")) ? await refSync(String(body.voice)) : null;
        if (!ref) throw new Error("voice: record your voice on the Voices page first, then pick it here");
        body.ref = ref;
        body.label = body.label ?? `Your voice in Kokoro · ${name}`;
      }
      if (body.kind === "benchmark") {
        // every recorded voice in the line-up (and the target you're measured against) travels as a signed link
        const names = new Set<string>([...(body.candidates ?? []).map((c: { voice?: string }) => String(c.voice ?? "")), String(body.target_voice ?? "")].filter((v) => isCustomVoice(v)));
        body.refs = Object.fromEntries((await Promise.all([...names].map(async (v) => [v, await refSync(v)] as const))).filter(([, r]) => r));
        if (body.target_voice && body.refs[body.target_voice]) body.target_ref = body.refs[body.target_voice];
        // each candidate at its own learned settings: a fair fight
        body.candidates = await Promise.all((body.candidates ?? []).map(async (cand: { engine?: string; voice?: string; params?: Record<string, number> }) => {
          const prof = await profileFor(cand.engine, cand.voice, body.style ?? "tech").catch(() => null);
          return { ...cand, params: { ...(prof?.params ?? {}), ...(cand.params ?? {}) } };
        }));
      }
      if ((!body.kind || body.kind === "revoice" || body.kind === "story") && typeof body.voice === "string" && isCustomVoice(body.voice)) {
        // a recorded voice: hand the worker a link to it (its disk is wiped whenever Colab recycles the runtime)
        const ref = await refSync(body.voice);
        if (ref) body.ref = ref;
      }
      return Response.json(await call("/jobs", { body }), { status: 202 });
    }
    if (a === "myvoices" && !b) {
      // POST {name, label?, key}: clean + transcribe an uploaded recording on the worker, then keep it in R2
      const name = String(body.name ?? "").toLowerCase();
      if (!VOICE_RE.test(name) || !isCustomVoice(name)) return Response.json({ error: "name: lowercase letters, digits, - or _ (not female/male/default)" }, { status: 400 });
      if (body.dataset) {
        // a voice from a Your model dataset: the worker picks ~15-20 s of its clean clips (any engine can then clone it)
        const ds = String(body.dataset);
        if (!VOICE_RE.test(ds)) return Response.json({ error: "dataset: lowercase letters, digits, - or _" }, { status: 400 });
        const parts = (await datasetManifest(ds)).parts.sort((x, y) => y.clips - x.clips);
        if (!parts.length) return Response.json({ error: `the ${ds} dataset is empty: collect first` }, { status: 400 });
        const job = await call("/jobs", { body: { kind: "reference", name, url: parts[0].url, from_dataset: true, label: String(body.label ?? name).slice(0, 60),
          version: Date.now().toString(36), max_seconds: body.max_seconds } });
        return Response.json(job, { status: 202 });
      }
      if (!/^uploads\/[A-Za-z0-9._-]+$/.test(String(body.key ?? ""))) return Response.json({ error: "upload the recording first" }, { status: 400 });
      const job = await call("/jobs", { body: { kind: "reference", name, url: await presignPath(String(body.key), 3600), label: String(body.label ?? name).slice(0, 60),
        version: Date.now().toString(36), language: body.language || undefined, enhance: body.enhance ?? (await getSettings()).enhance_recordings,
        max_seconds: body.max_seconds } });
      return Response.json(job, { status: 202 });
    }
    if (a === "samples" && b && c) {
      // POST {job, line, duration, text}: store one finished line as the audition sample for <engine>/<voice> (used by scripts/make-samples.py)
      if (!/^[a-z]+$/.test(b) || !/^[A-Za-z0-9_-]{1,40}$/.test(c) || !ID.test(String(body.job ?? "")) || !ID.test(String(body.line ?? ""))) return Response.json({ error: "bad sample" }, { status: 400 });
      const res = await call<{ failed: Record<string, string> }>(`/jobs/${body.job}/push`, { body: { targets: { [`${body.line}.wav`]: await samplePutUrl(b, c) }, headers: {} }, timeoutMs: 55_000 });
      if (Object.keys(res.failed).length) throw new Error(Object.values(res.failed)[0]);
      await recordSample(b, c, Number(body.duration) || 0, String(body.text ?? ""));
      return Response.json({ ok: true });
    }
    if (a === "jobs" && c === "cancel") return Response.json(await call(`/jobs/${b}/cancel`, { body: {} }));
    if (a === "engines" && b && (c === "load" || c === "unload" || c === "forget")) return Response.json(await call(`/engines/${b}/${c}`, { body: {} }));
    if (a === "library" && b && c === "presign") {
      // large uploads (videos) go straight to Blob: POST /library/<job>/presign {files: ["video.mp4", ...]}
      const files: string[] = Array.isArray(body.files) ? body.files.map(String) : [];
      if (!ID.test(b) || !files.length || !files.every((f) => FILE_RE.test(f))) return Response.json({ error: "bad job id or file names" }, { status: 400 });
      return Response.json(await presignPuts(b, files));
    }
    if (a === "security") {
      const acc = await import("@/lib/access");
      if (b === "signout-all") { await acc.signOutEverywhere(); return Response.json({ ok: true }); }
      if (b === "password") {
        // your own password (with the current one), or a teammate's that has none yet: signed-in people only
        const me = await currentUser();
        if (!me) return Response.json({ error: "sign in with your account first" }, { status: 403 });
        const why = await (await import("@/lib/users")).setPassword(me.email, String(body.email ?? me.email), String(body.password ?? ""), body.current === undefined ? undefined : String(body.current));
        return why ? Response.json({ error: why }, { status: 400 }) : Response.json({ ok: true });
      }
      const email = String(body.email ?? "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Response.json({ error: "a valid email, please" }, { status: 400 });
      const s = await getSettings();
      if (b === "add") return Response.json(await updateSettings({ workspace_emails: [...s.workspace_emails, email] }).then(() => ({ ok: true })));
      if (b === "remove") {
        if (email === (await currentUser())?.email.toLowerCase()) return Response.json({ error: "you can't remove yourself" }, { status: 400 });
        if ((process.env.WORKSPACE_EMAILS ?? "").toLowerCase().split(",").map((x) => x.trim()).includes(email))
          return Response.json({ error: "this email is in WORKSPACE_EMAILS on the Worker: remove it there" }, { status: 400 });
        await updateSettings({ workspace_emails: s.workspace_emails.filter((x) => x !== email) });
        await (await import("@/lib/data")).removeMember(email);
        await acc.allowedEmails(true);
        return Response.json({ ok: true });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (a === "datasets" && b && VOICE_RE.test(b) && ID.test(String(c ?? ""))) // leave a session out of training, or bring it back
      return Response.json(await (await import("@/lib/datasets")).setAside(b, [String(c)], body.aside === true));
    if (a === "colab") {
      // the GPU from the app: connect Colab once, then start / stop runtimes, read the balance, set reminders
      const colab = await import("@/lib/colab");
      if (b === "auth") return Response.json({ url: await colab.authUrl() });
      if (b === "connect") return Response.json(await colab.connect(String(body.code ?? "")));
      if (b === "disconnect") { await colab.disconnect(); return Response.json({ ok: true }); }
      if (b === "start") {
        // wait: keep asking when Google has none free; use_running: the runtime opened in Colab itself; train: {name,
        // engine} trains that voice on it, whenever it comes (lib/datasets.ts)
        const origin = new URL(req.url).origin, gpu = colab.GPUS.find((g) => g === body.gpu);
        try {
          if (body.train) {
            const name = String(body.train.name ?? "");
            if (!VOICE_RE.test(name)) return Response.json({ error: "name: lowercase letters, digits, - or _" }, { status: 400 });
            return Response.json(await (await import("@/lib/datasets")).trainOnNextGpu(origin, name, body.train.engine === "qwen" ? "qwen" : "orpheus", gpu));
          }
          return Response.json(await colab.start(origin, gpu, { purpose: body.purpose === "voice" || body.purpose === "heavy" ? body.purpose : undefined,
            high_ram: typeof body.high_ram === "boolean" ? body.high_ram : undefined, wait: body.wait === true, use_running: body.use_running === true }));
        } catch (e) {
          return Response.json({ error: (e as Error).message, busy: !!(e as { busy?: boolean }).busy }, { status: 502 });
        }
      }
      if (b === "stop-waiting") return Response.json({ waiting: await colab.stopWaiting("stopped from the dashboard", true) });
      if (b === "stop") {
        const cur = await colab.getSession();
        const ep = String(body.endpoint ?? (cur && !cur.stopped ? cur.endpoint : "") ?? "");
        if (!ep) return Response.json({ error: "no runtime to stop" }, { status: 400 });
        return Response.json(await colab.stopRuntime(ep));
      }
      if (b === "config") return Response.json(await colab.setConfig(body));
      if (b === "notify") return Response.json({ sent: await colab.notify("Voicebox test", "Notifications work: you'll get GPU reminders here.", "bell") });
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (a === "worker" && b === "restart") return Response.json(await call("/admin/restart", { body: {} }));
    if (a === "worker" && b === "update") {
      // the worker fetches the newest code from this dashboard and restarts itself (no Colab restart needed)
      return Response.json(await call("/admin/update", { body: { url: `${new URL(req.url).origin}/api/bundle` }, timeoutMs: 55_000 }));
    }
    if (a === "worker" && b === "selfcheck") return Response.json(await call("/selfcheck", { body: {} }));
    if (a === "refs") return Response.json(await call("/refs", { body, timeoutMs: 55_000 }));
    return Response.json({ error: "not found" }, { status: 404 });
  } catch (e) {
    return err(e);
  }
}

/** The Files page's file manager: folders, moving, stars, renaming, deleting and importing a link (lib/files.ts). */
async function filesAction(b: string | undefined, c: string | undefined, body: Record<string, unknown>, d?: string, origin = "") {
  const fs = await import("@/lib/files");
  const fm = await import("@/lib/filemanager");
  const who = await currentUser();
  const actor = who ? { id: who.id, name: who.name } : { name: "someone" };
  const keys = (v: unknown, folders = false) => {
    const k = Array.isArray(v) ? v.map(String) : [];
    if (!k.length || k.length > 500 || !k.every((x) => fs.ITEM_RE.test(x) || (folders && x.startsWith("f:") && fs.FOLDER_RE.test(x.slice(2)))))
      throw new fs.FilesError("items: 1-500 ids such as m:<upload id>, g:<library id> or f:<folder id>");
    return k;
  };
  const folder = (v: unknown) => {
    if (v == null || v === "") return null;
    if (!fs.FOLDER_RE.test(String(v))) throw new fs.FilesError("bad folder id");
    return String(v);
  };
  try {
    if (b === "folders" && !c) return Response.json(await fs.createFolder({ id: body.id, name: body.name, color: body.color, parent: folder(body.parent) }, actor.name));
    if (b === "folders" && c && fs.FOLDER_RE.test(c))
      return Response.json(await fs.updateFolder(c, { name: body.name, color: body.color, parent: body.parent === undefined ? undefined : folder(body.parent) }));
    if (b === "move") return Response.json(await fs.moveItems(keys(body.items, true), folder(body.folder)));
    if (b === "auto") { await fs.autoFile(keys(body.items)); return Response.json({ ok: true }); }
    if (b === "star") return Response.json({ starred: await fs.starItems(keys(body.items, true), !!body.on) });
    if (b === "rename") return Response.json(await fm.renameItem(keys([body.item])[0], String(body.name ?? ""), actor));
    if (b === "delete") return Response.json(await fm.deleteItems(keys(body.items, true), actor, body.forever === true));
    if (b === "restore") return Response.json(await fm.restore(keys(body.items, true)));
    if (b === "empty-trash") return Response.json(await fm.emptyTrash(actor));
    if (b === "carousels") {
      // make one {id?, name, items, post?}; change one /<id> {name, items (new order), add, remove}; /<id>/ungroup
      const cs = await import("@/lib/carousels");
      if (!c) return Response.json(await cs.createCarousel({ id: body.id, name: body.name, items: body.items, post: body.post }, actor.name));
      if (!cs.CAROUSEL_RE.test(c) && !cs.POST_GROUP_RE.test(c)) throw new fs.FilesError("bad carousel id");
      if (d === "ungroup") return Response.json(await cs.ungroupCarousel(c));
      if (d === "publish") {
        const go = ["draft", "arm", "now"].includes(String(body.go)) ? (String(body.go) as "draft" | "arm" | "now") : undefined;
        try {
          return Response.json(await fm.publishCarousel(c, actor, { go, again: body.again === true, at: body.at ? String(body.at) : undefined, caption: typeof body.caption === "string" ? body.caption.slice(0, 2200) : undefined }));
        } catch (e) {
          if (e instanceof fm.LiveAlready) return Response.json({ error: e.message, live: { url: e.url, post_id: e.post_id } }, { status: 409 });
          throw e;
        }
      }
      return Response.json(await fm.changeCarousel(c, { name: body.name, items: body.items, add: body.add, remove: body.remove }, actor.name));
    }
    if (b === "insight") {
      // smart search: the server looks at photos it hasn't seen (colours, look-alike hash); the browser sends its model's tags
      const ins = await import("@/lib/insight");
      if (c === "scan") return Response.json(await ins.scan(15_000));
      if (c === "vision") return Response.json(await ins.saveVision(body.items));
    }
    if (b === "shares") {
      // share links: make one { kind: carousel | folder, ref, days, downloads }; /<id>/revoke
      const sh = await import("@/lib/shares");
      if (!c) return Response.json(await sh.createShare(body, actor.name, origin));
      if (/^[a-f0-9]{12}$/.test(c) && d === "revoke") return Response.json(await sh.revokeShare(c));
    }
    if (b === "poster") return Response.json(await fm.savePoster(keys([body.item])[0], String(body.data ?? "")));
    if (b === "import") {
      const r = await fm.importUrl(String(body.url ?? ""), { name: body.name ? String(body.name) : undefined, folder: folder(body.folder), backup: (await getSettings()).backup_media }, actor);
      return Response.json({ media: r.media, backup: r.backup, folder: r.folder, ...r.where });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  } catch (e) {
    if (e instanceof fs.FilesError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}

/** Upload into the library: PUT /api/dash/library/<job>/<line>.wav (audio body) or .../<job>/job.json */
export async function PUT(req: Request, ctx: Ctx) {
  const g = await guard(req, ctx);
  if (g.deny) return g.deny;
  const [a, job, file] = g.path;
  if (a !== "library" || !ID.test(job ?? "") || !file) return Response.json({ error: "bad path" }, { status: 400 });
  if (file === "job.json") {
    const j = (await req.json()) as LibJob;
    await putLibJob({ ...j, id: job, archived: Date.now() });
    return Response.json({ ok: true });
  }
  if (!FILE_RE.test(file)) return Response.json({ error: "bad file name" }, { status: 400 });
  await putFile(job, file, await req.arrayBuffer());
  return Response.json({ ok: true });
}

export async function DELETE(req: Request, ctx: Ctx) {
  const g = await guard(req, ctx);
  if (g.deny) return g.deny;
  const [a, b] = g.path;
  if (a === "publish") return (await import("@/lib/publish/api")).publishDelete(g.path.slice(1)).catch((e) => err(e));
  if (a === "downloads" && !b) return Response.json(await (await import("@/lib/downloads")).clearDownloads(new URL(req.url).searchParams.has("all"))); // the history; the files stay
  if (a === "downloads" && b && ID.test(b)) return Response.json({ ok: await (await import("@/lib/downloads")).forgetDownload(b) }); // off the list, with its leftovers; the files stay
  if (a === "qmodels" && b && VOICE_RE.test(b)) return Response.json(await (await import("@/lib/qwenmodels")).deleteQwenModel(b));
  if (a === "datasets" && b && VOICE_RE.test(b) && ID.test(String(g.path[2] ?? ""))) {
    await deleteDatasetPart(b, String(g.path[2]));
    return Response.json({ ok: true });
  }
  if (a === "files" && b === "folders" && g.path[2]) {
    const fs = await import("@/lib/files");
    if (!fs.FOLDER_RE.test(g.path[2])) return Response.json({ error: "bad folder id" }, { status: 400 });
    try {
      return Response.json(await fs.trashItems([`f:${g.path[2]}`], (await currentUser())?.name ?? null)); // to the trash
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: e instanceof fs.FilesError ? e.status : 502 });
    }
  }
  if (a === "files" && b === "carousels" && g.path[2]) {
    // ungroup: the carousel goes, its files stay
    const cs = await import("@/lib/carousels");
    if (!cs.CAROUSEL_RE.test(g.path[2])) return Response.json({ error: "bad carousel id" }, { status: 400 });
    try {
      return Response.json(await cs.ungroupCarousel(g.path[2]));
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: (e as { status?: number }).status ?? 502 });
    }
  }
  if (a === "spaces" && b && ID.test(b)) {
    await (await import("@/lib/captions")).dropCaptions(b);
    await dropTargets(b);
    return Response.json({ ok: true });
  }
  if (a === "myvoices" && b) {
    if (!isCustomVoice(b)) return Response.json({ error: "bad voice" }, { status: 400 });
    await deleteMyVoice(b);
    return Response.json({ ok: true });
  }
  if (a === "library" && !b) {
    // bulk delete: { ids: [...] }
    const body = await req.json().catch(() => ({}));
    const ids: string[] = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (!ids.length || ids.length > 500 || !ids.every((i) => ID.test(i))) return Response.json({ error: "ids must be 1-500 library job ids" }, { status: 400 });
    const out = await Promise.allSettled(ids.map((i) => deleteLibJob(i)));
    const failed = ids.filter((_, k) => out[k].status === "rejected");
    return Response.json({ deleted: ids.filter((i) => !failed.includes(i)), failed });
  }
  if (a !== "library" || !ID.test(b ?? "")) return Response.json({ error: "bad path" }, { status: 400 });
  await deleteLibJob(b);
  return Response.json({ ok: true });
}
