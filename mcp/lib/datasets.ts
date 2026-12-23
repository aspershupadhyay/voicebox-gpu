// Training data for your own voice model, kept in R2: datasets/<name>/<job>.zip (24 kHz clips + metadata.csv, built by
// the worker's dataset job) and <job>.json (what went in, what was kept). A train job reads the manifest.
import { delObjs, getJson, listObjs, presign, putJson } from "./store";
import { call, liveJobs } from "./worker";

export type DatasetPart = {
  job: string; name: string; clips: number; minutes: number; input_minutes: number; dropped: Record<string, number>;
  created: number; sources: { name: string; duration: number; clips: number; cleanup?: unknown }[];
  // set once for a batch sent with auto_train: the train job it started, or why it didn't
  auto_train?: { job?: string; skipped?: string };
  // left out of training but kept: an older version of a recording that's in again (the same clips twice weigh double,
  // and one held out to judge the epochs would have its twin in the training)
  aside?: boolean;
};
type DatasetJob = { id: string; voice: string; status: string; auto_train?: boolean; dataset?: Omit<DatasetPart, "job" | "created" | "sources">; results: DatasetPart["sources"] };

export const TRAIN_MIN_MINUTES = 15; // auto-train waits for this much; a manual run takes any amount

const dir = (name: string) => `datasets/${name}/`;

/** A finished dataset job: the worker pushes its zip straight into R2, then we record the summary. Idempotent. */
export async function archiveDataset(job: DatasetJob): Promise<DatasetPart | null> {
  if (job.status !== "done" || !job.dataset) return null;
  const meta = `${dir(job.voice)}${job.id}.json`;
  const have = await getJson<DatasetPart>(meta).catch(() => null);
  if (have) return have;
  const url = await presign(`${dir(job.voice)}${job.id}.zip`, "PUT", 3600);
  const res = await call<{ failed: Record<string, string> }>(`/jobs/${job.id}/push`, { body: { targets: { "dataset.zip": url }, headers: {} }, timeoutMs: 55_000 });
  if (Object.keys(res.failed).length) throw new Error(`could not store the dataset: ${Object.values(res.failed)[0]}`);
  const part: DatasetPart = { ...job.dataset, job: job.id, created: Date.now(), sources: job.results.map(({ name, duration, clips, cleanup }) => ({ name, duration, clips, cleanup })) };
  await putJson(meta, part);
  return part;
}

/** Every dataset (one per person) with its minutes collected. */
export async function listDatasets() {
  const names = [...new Set((await listObjs("datasets/")).map((o) => o.key.split("/")[1]).filter(Boolean))];
  return Promise.all(names.map(async (n) => { const d = await listDataset(n); return { name: n, minutes: d.minutes, clips: d.clips }; }));
}

export async function listDataset(name: string) {
  const keys = (await listObjs(dir(name))).map((o) => o.key).filter((k) => k.endsWith(".json"));
  const parts = (await Promise.all(keys.map((k) => getJson<DatasetPart>(k).catch(() => null)))).filter(Boolean) as DatasetPart[];
  parts.sort((a, b) => a.created - b.created);
  const used = parts.filter((p) => !p.aside); // the totals are what a training would learn from
  return { name, parts, clips: used.reduce((s, p) => s + p.clips, 0), minutes: Math.round(used.reduce((s, p) => s + p.minutes, 0) * 100) / 100 };
}

/** Leave sessions out of training (or bring them back). Nothing is deleted. */
export async function setAside(name: string, jobs: string[], aside: boolean) {
  for (const job of jobs) {
    const key = `${dir(name)}${job}.json`;
    const p = await getJson<DatasetPart>(key);
    if (!p) throw new Error(`${name} has no session ${job}`);
    await putJson(key, { ...p, aside });
  }
  return listDataset(name);
}

/** What the training notebook downloads: every part's zip as a 12 h link. */
export async function datasetManifest(name: string) {
  const d = await listDataset(name);
  return { ...d, parts: await Promise.all(d.parts.filter((p) => !p.aside).map(async (p) => ({ job: p.job, clips: p.clips, minutes: p.minutes, url: await presign(`${dir(name)}${p.job}.zip`, "GET", 12 * 3600) }))) };
}

/** The worker body for a train job on everything collected for name: every session travels as a signed link. */
export async function trainJobBody(name: string, label?: string, engine: "orpheus" | "qwen" = "orpheus", tries = 0) {
  const d = await datasetManifest(name);
  if (!d.clips) throw new Error(`${name} has no clips yet: add recordings first`);  // any amount trains; 15+ min sounds right
  label = label ?? (engine === "qwen" ? `Fine-tune Qwen3-TTS · ${name}` : `Train your voice · ${name}`);
  const k = `${RESUME}${name}/${engine}`;
  await putJson(`${k}.pending.json`, { name, engine, label, boot: 0, tries, at: Date.now() } satisfies PendingTrain);
  const resume = { get: await presign(`${k}.zip`, "GET", 24 * 3600), put: await presign(`${k}.zip`, "PUT", 24 * 3600),
    state: await presign(`${k}.state.json`, "PUT", 24 * 3600),
    scores_get: await presign(`${k}.scores.json`, "GET", 24 * 3600), scores_put: await presign(`${k}.scores.json`, "PUT", 24 * 3600) };
  return { kind: "train", name, engine, parts: d.parts.map((p) => ({ url: p.url })), minutes: d.minutes, label, resume };
}

// Training that survives the GPU going away (worker/resume.py): resume/<name>/<engine>.zip is the newest checkpoint,
// .pending.json a run that hasn't finished (and on which runtime it ran), .state.json what the worker said at the end,
// .scores.json the epochs the listening test has judged so far.
// A runtime that dies mid-run leaves .pending.json behind: the next runtime's heartbeat starts the run again and the
// trainer carries on from the checkpoint.
const RESUME = "resume/";
const MAX_RESTARTS = 5;
// queued: nobody is running it yet; it starts on the next training GPU that comes on (trainOnNextGpu).
type PendingTrain = { name: string; engine: "orpheus" | "qwen"; label: string; boot: number; tries: number; at: number; queued?: boolean };

/** Train as soon as there's a GPU: the run is queued, and a GPU is asked for until Google has one (colab.ts retryWaiting).
 *  One opened in Colab itself is used as it is (its page can get an A100 while the studio is told there's none). */
export async function trainOnNextGpu(origin: string, name: string, engine: "orpheus" | "qwen" = "orpheus", gpu?: import("./colab").Gpu) {
  const colab = await import("./colab");
  const [on, cur] = await Promise.all([colab.runtimes(), colab.getSession()]);
  const open = on.length === 1 && !/^(NONE|CPU)?$/.test(on[0].accelerator) ? on[0] : null;
  const ours = !!open && !!cur && !cur.stopped && cur.endpoint === open.endpoint; // the studio's worker is on its way there
  if (ours && (cur!.purpose === "voice" || cur!.for_downloads)) throw new Error(`the ${open!.accelerator} was started for ${cur!.for_downloads ? "downloads" : "voice"}: train on it once its worker is online, or stop it first`);
  const want = (open?.accelerator as import("./colab").Gpu | undefined) ?? gpu ?? (await colab.getConfig()).heavy_gpu;
  if (engine === "qwen" && want === "T4") throw new Error(`the Qwen fine-tune can't run on a T4${open ? ", and that's the GPU that's on" : ""}: use an A100 or L4 (or train Orpheus, which can)`);
  if (!(await listDataset(name)).clips) throw new Error(`${name} has no clips yet: add recordings first`);
  const key = `${RESUME}${name}/${engine}.pending.json`;
  await putJson(key, { name, engine, label: engine === "qwen" ? `Fine-tune Qwen3-TTS · ${name}` : `Train your voice · ${name}`, boot: 0, tries: 0, at: Date.now(), queued: true } satisfies PendingTrain);
  try {
    if (ours) return { queued: name, engine, gpu: want, started: want };
    const r = await colab.start(origin, want, open ? { purpose: "heavy", use_running: true } : { purpose: "heavy", wait: true });
    return { queued: name, engine, gpu: want, ...("waiting" in r ? { waiting: r.waiting } : { started: r.gpu }) };
  } catch (e) {
    await delObjs([key]);
    throw e;
  }
}

/** A finished run's model is stored: its checkpoint, scores and records go (3-6 GB). A Colab heartbeat clears them too,
 *  but a voice trained on a cloud GPU may not see one for weeks. */
export async function clearResume(name: string, engine: "orpheus" | "qwen") {
  await delObjs(["zip", "scores.json", "pending.json", "state.json"].map((x) => `${RESUME}${name}/${engine}.${x}`)).catch((e) => console.error("resume clean-up", e));
}

/** Waiting for a GPU was called off: the runs queued for it are too. */
export async function dropQueuedTraining() {
  for (const key of (await listObjs(RESUME)).map((o) => o.key).filter((k) => k.endsWith(".pending.json")))
    if ((await getJson<PendingTrain>(key).catch(() => null))?.queued) await delObjs([key]);
}

/** Every worker heartbeat: note which runtime a pending run is on; on a new runtime, start an interrupted run again, or
 *  one queued for the next GPU (not on a GPU started for voice or downloads, nor Qwen on a T4, which can't). */
export async function resumeTraining(boot: number, gpu = "") {
  const keys = (await listObjs(RESUME)).map((o) => o.key).filter((k) => k.endsWith(".pending.json"));
  if (!keys.length || !boot) return;
  const same = (b: number) => Math.abs(b - boot) < 120;  // started_at wobbles by a second between heartbeats
  let jobs: { kind: string; voice: string; status: string }[] | null = null;
  const running = async (name: string) => {
    jobs ??= (await call<{ jobs: typeof jobs }>("/jobs")).jobs ?? [];
    return jobs!.some((j) => j.kind === "train" && j.voice === name && ["queued", "running"].includes(j.status));
  };
  for (const key of keys) {
    const p = await getJson<PendingTrain>(key);
    if (!p) continue;
    const base = key.slice(0, -".pending.json".length);
    const end = await getJson<{ state: string; t: number }>(`${base}.state.json`).catch(() => null);
    if (end && end.t * 1000 > p.at) {  // finished, cancelled or failed for good: nothing to resume
      await delObjs([key, ...(end.state === "done" ? [`${base}.zip`, `${base}.scores.json`] : [])]);
      continue;
    }
    if (await running(p.name)) {
      if (!same(p.boot)) await putJson(key, { ...p, boot });
      continue;
    }
    if (p.queued) {
      if (Date.now() - p.at > 24 * 3600_000) { await delObjs([key]); continue; }
      const s = await (await import("./colab")).getSession();
      if ((s && !s.stopped && (s.for_downloads || s.purpose === "voice")) || (p.engine === "qwen" && /\bT4\b/.test(gpu))) continue;
      try {
        const t = await call<{ id: string }>("/jobs", { body: await trainJobBody(p.name, p.label, p.engine) }); // the record is a plain pending run from here
        console.log(`started the queued training ${p.name} (${p.engine}) as ${t.id}`);
      } catch (e) {
        await putJson(key, p); // the worker is still settling: the next heartbeat tries again
        throw e;
      }
      await (await import("./colab")).notify("Training started", `${p.name}'s ${p.engine} training is running on the ${gpu.replace("NVIDIA ", "") || "GPU"} that just came on.`, "rocket").catch(() => null);
      continue;
    }
    if (!p.boot) {  // never seen running: the submit failed or the worker hasn't picked it up yet
      if (Date.now() - p.at > 15 * 60_000) await delObjs([key]);
      continue;
    }
    if (same(p.boot)) continue;  // this runtime ran it and it's gone without a word: leave it to the person
    if (p.tries >= MAX_RESTARTS) { await delObjs([key]); continue; }
    const t = await call<{ id: string }>("/jobs", { body: await trainJobBody(p.name, p.label, p.engine, p.tries + 1) });
    await putJson(key, { ...p, boot, tries: p.tries + 1, at: Date.now() });
    console.log(`resumed training ${p.name} (${p.engine}) as ${t.id} on the new runtime`);
    const { notify } = await import("./colab");
    await notify("Training resumed", `${p.name}'s ${p.engine} training picked up where it stopped, on the new GPU.`, "repeat").catch(() => null);
  }
}

/** A stored batch sent with auto_train: start training on the whole dataset once, if there's enough and none is running.
 *  A voice with no model trains Orpheus at TRAIN_MIN_MINUTES; a voice that has one retrains on the same engine once
 *  RETRAIN_MINUTES of new recordings are in, and the retrained model goes live only if it beats the old one (coach.ts). */
export async function autoTrain(job: DatasetJob, part: DatasetPart): Promise<DatasetPart> {
  if (!job.auto_train || part.auto_train) return part;
  const d = await listDataset(job.voice);
  const { listModels } = await import("./voicemodel");
  const { listQwenModels } = await import("./qwenmodels");
  const { RETRAIN_MINUTES } = await import("./coach");
  const [orpheus, qwen] = await Promise.all([listModels().catch(() => []), listQwenModels().catch(() => [])]);
  const last = [...orpheus.filter((m) => m.name === job.voice).map((m) => ({ ...m, engine: "orpheus" as const })),
    ...qwen.filter((m) => m.name === job.voice).map((m) => ({ ...m, engine: "qwen" as const }))].sort((a, b) => b.created - a.created)[0];
  const fresh = last ? Math.round((d.minutes - last.minutes) * 10) / 10 : d.minutes;
  let result: NonNullable<DatasetPart["auto_train"]>;
  if (!last && d.minutes < TRAIN_MIN_MINUTES) {
    result = { skipped: `${d.minutes} of ${TRAIN_MIN_MINUTES} minutes collected` };
  } else if (last && fresh < RETRAIN_MINUTES) {
    result = { skipped: `${fresh} new minutes since the current model; it retrains at ${RETRAIN_MINUTES}` };
  } else {
    const jobs = await liveJobs<{ kind: string; voice: string; status: string }>();
    if (jobs.some((j) => j.kind === "train" && j.voice === job.voice && ["queued", "running"].includes(j.status))) {
      result = { skipped: "already training" };
    } else {
      const engine = last?.engine ?? "orpheus";
      const t = await call<{ id: string }>("/jobs", { body: await trainJobBody(job.voice, `${last ? "Retrain" : "Auto-train"} · ${job.voice}`, engine) });
      result = { job: t.id };
    }
  }
  const next = { ...part, auto_train: result };
  await putJson(`${dir(job.voice)}${job.id}.json`, next);
  return next;
}

export async function deleteDatasetPart(name: string, job: string) {
  await delObjs([`${dir(name)}${job}.zip`, `${dir(name)}${job}.json`]);
}
