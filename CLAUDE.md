# Working in this repo

## Shipping (standing instruction from the owner)

Always ship finished work: commit, push the branch, open a pull request to `main`, and merge it once checks pass.
Merging to `main` makes it live: `.github/workflows/deploy.yml` builds `mcp/` (dashboard + MCP server) with OpenNext
and deploys it to Cloudflare Workers (the `voicebox-studio` Worker; moved off Vercel on 2026-10-30, docs/MIGRATION.md).
The address is https://voiceboxstudio.pages.dev: a Pages project whose `_worker.js` hands every request to the Worker
(a service binding), so the URL stays short until a custom domain replaces it, with the worker bundle that Colab pulls. Settings and keys live on the Worker
(`npx wrangler secret put`), never in git. After merging, check the Deploy
run succeeded and say so. A restarted Colab worker picks up `worker/` changes.

## The owner's feedback (read first)

`docs/FEEDBACK.md` keeps every piece of design and product feedback the owner has given, newest first, and it wins over
older rules. Read it before any dashboard work. Whenever the owner gives new feedback, add it there in the same pull
request as the change, so the next session doesn't repeat the mistake.

## Videos

Videos (Reels, Shorts, tutorials) are made in **aspershupadhyay/content-creation**, not here (the owner, 2026-11-05):
the video-director skill, the video rules, the brand and its ident, every video kit and the owner's video feedback
live there. This repo is the app they use through the VoiceBox MCP (voice, Files, publishing, analytics). Don't add
video kits or video rules here.

## Design

Every dashboard change follows `docs/DESIGN.md`. In short:

- Clean product UI, matte black only (the owner's call): pure black sidebar and canvas, sharp cards with hairline
  borders, white primary buttons, soft tinted status pills, small animated pixel accents for warmth. Flat: no gradients
  anywhere (the owner's call), including the logo; the hatched KPI bars are stripes, not gradients.
- Geist only (Mono for moving numbers). Every page opens with `PageHeader` (the page name as the H1, one sub line).
- Build from `components/ui.tsx`; every text colour is a token at 4.5:1 or better; every control has a label.
- Two modes, switched at the top of the sidebar: Create (Home at `/home`, Voices, Posts, Files, Voiceover,
  Clean-up/Subtitles/Images, Download) and Grow (analytics under `/analytics`: Overview, Live, Content, Audience, When to post,
  Competitors, Radar, YouTube, Instagram, pinned rivals). The studio opens on Grow. Search and Settings are at the top right;
  the GPU lives only in Settings → GPU & engines. Making a voice lives under Voices (`/voices/new`, `/voices/professional`, `/voices/revoice`).
- Never a native `<select>`: use `Select` from `components/pop.tsx`. Every popup closes on Escape and a click outside.
  New capabilities become views or tabs, not new pages. Pages rise in; only live things loop.

Check dark (the only theme) and 390px width before you ship.

## The automation suite

The MCP is a cloud workbench any model (Claude, Gemini…) can drive: approvals, units cap, call log and kill switch
(`lib/auto/control.ts`, `wrap.ts`: every tool call goes through them), a sandbox with code mode (`worker/bench.py`),
repos, media recipes (`worker/media.py`), the browser, templates, workflows, roles, the audit and lessons, projects
(`lib/auto/projects.ts`), and one adaptive endpoint (`lib/auto/endpoint.ts`: a 10-tool core (with `import_file` for ChatGPT), toolsets on demand,
strict schemas for non-Claude clients; `/api/mcp/lean` is its alias). All nine phases shipped; `docs/AUTOMATION.md` has the decisions, what's waiting on the
owner and what still needs checking on Colab: read it before working on any of it. What's next is `docs/FACTORY.md`
(the video factory: fixes from the audit, projects that own and clean their files, one adaptive endpoint, batches,
many agents at once), in order. A new tool goes in
`lib/auto/tools.ts` with an action enum and a worked example (`scripts/check_tools.py`); anything risky gets a gate in
`wrap.ts`.

## Where things run

Done moving (2026-10-31, `docs/MIGRATION.md`): the app on a Cloudflare Worker, files in R2 (the Worker reads it through its
`BUCKET` binding, `lib/store.ts`), except Files and audio (uploads, downloads, finished voice jobs), which live in Backblaze B2 (bucket
`voicebox-files`, `B2_*` secrets on the Worker, switched on by `B2_FILES=on`; `B2_PREFIXES` in `lib/store.ts`; a file
saved with `save_file` `storage: "r2"` stays on R2, `R2_MEDIA`, and a voiceover B2 refuses is kept on R2, `check-library.mts`). Never
put state that's read often on B2 (no `.json`, no publish state, no thumbnail cache): every B2 read is a capped, paid
transaction, and that once took the whole app down (FEEDBACK.md, 2026-11-10), posts, comments, activity, file rows and accounts in Postgres on Neon (`lib/db.ts`,
`lib/data.ts`, `lib/users.ts`), backups in Neon storage, deploys from GitHub. The GPU is Colab, Kaggle, Modal or Cerebrium (`docs/MODAL.md`: same worker, `lib/gpus.ts` picks one and
falls back down the list, free ones first; every call goes through `lib/worker.ts`). Google is often out of A100, L4
and G4 (`503`; a T4 starts): never loop on start, use `wait` (`lib/colab.ts` `retryWaiting`: every 10 min, 12 h). Kaggle (`lib/kaggle.ts`) is started by the app
through Kaggle's API when work needs a GPU and stops itself when idle (`KAGGLE_USERNAME`, `KAGGLE_API_TOKEN` on the Worker). Appwrite and Vercel are not used by any
code. The trained voices in R2 (`models/`, `datasets/`) are never touched.

## Inference work

Speed-ups for the voice engines follow `docs/INFERENCE.md` (the plan, in order, with its rules: behind a flag, works
on L4 and A100, measured before and after on a real GPU, same review scores). Tick `docs/ROADMAP.md` → Inference.

## Security

- The dashboard is invite-only: see `mcp/lib/access.ts` and `mcp/lib/session.ts`.
- The MCP (`/api/mcp`, `/api/mcp/lean`, `lib/auto/auth.ts`) takes `MCP_TOKEN`, OAuth access tokens, model keys
  (`vbmk_`, `lib/auto/keys.ts`, made and revoked only by a signed-in person, MCP only) and code-mode run keys.
- Tool keys (GitHub, search) pasted in Settings → Automation → Keys live encrypted in R2 (`lib/auto/secrets.ts`): never
  return one to the browser or a model, and only a signed-in person sets them.
- Never add a route without `isAuthed(req)` (worker routes use `WORKER_SECRET`, or the cloud key (Modal and Cerebrium) from Settings → GPU &
  engines (`lib/gpus.ts` `workerCaller`: it opens the worker routes and `/api/modal/app`, never the Colab worker's
  record or the cron routes); `/api/cron/live` also takes the
  Cloudflare live timer's secret, kept only as a SHA-256; `/api/files/upload`, `/complete` and `/api/files/carousels` also take an
  upload key, which can save files and arrange carousels and nothing else: no reading other files, no deleting;
  `/api/clips` (docs/CLIPS.md) takes one too, with open CORS for the copy-capture snippet, and saves one Markdown file
  into Files → Clips, never HTML). The
  share page `/s/<token>` is public by design (lib/shares.ts): it shows only what one unexpired, unrevoked link names,
  read-only; the token is kept only as a SHA-256 and files are served by hour-long R2 links made on each visit.
  `/api/gpus/deploy-keys` and `/api/gpus/deploy-report` take only GitHub's OIDC token for `gpu-deploy.yml` on main
  (audience `voicebox-deploy`, `lib/cronauth.ts` `githubOidc`): the keys route hands a cloud's deploy tokens and the
  cloud key out once per one-time deploy id that a signed-in person started in the dashboard, within 30 minutes
  (`lib/clouddeploy.ts`). The tokens are saved only by a signed-in person and never returned to the browser or a model.
  `/api/files/put/<ticket>` is public by design too: the ticket (HMAC-signed, one hour, one file, its size and type)
  is the claim; it takes one PUT of that file's bytes into its R2 key and reads or lists nothing.
  `/api/auth/reset-password` takes only GitHub's OIDC token for `reset-password.yml` on main, started by hand by the
  repository's owner (audience `voicebox-reset`): it replaces one existing account's scrypt hash with the one the run
  sends (never a password: the logs are public) and reads nothing back. It's how a forgotten password is reset.
  `/api/kaggle/boot` is public by design too (lib/kaggle.ts): the Kaggle notebook's boot ticket (HMAC-signed, 30
  minutes, one use, only the latest start's) is swapped once for the worker's secret; it reads or lists nothing else.
  `/privacy`, `/terms` and `/data-deletion` are public by design: static text Meta requires to publish the Instagram
  app; they read nothing.
  An upload link `/u/<token>` (and `/api/u/<token>`, lib/auto/uplinks.ts) is public by design too: a signed, expiring
  claim that can only start and finish uploads into its one folder, up to its file cap; it reads and lists nothing.
  A Files upload is served by `/api/m/<token>/<key>` (lib/r2files.ts), public by design: the token is an HMAC of the
  key kept only in team-only rows, and it serves `workspace/media/` and nothing else.
  The browser reads and writes rows through `/api/ws/rows` and watches them through sealed Neon Realtime queries from
  `/api/ws/live` (signed-in only; the query is built on the server from allowed columns, the Realtime secret never
  leaves it). `/api/login` checks email and password against Postgres (`lib/users.ts`: scrypt hashes, the same lockout
  and invite list); the password is never stored, only its hash. Settings → Security sets a password (signed-in only):
  your own with the current one, or a teammate's that has none yet, never replacing someone else's. `/api/cron/sweep`,
  `/api/cron/backup`, `/api/cron/publish` and `/api/cron/live` take `WORKER_SECRET`, `CRON_SECRET`, the Cloudflare timer's secret (kept as a
  SHA-256), or GitHub's OIDC token for `sweep.yml` on main
  (`lib/cronauth.ts`: signed by GitHub, audience `voicebox-cron`, this repository's workflow only).
- Facebook Login (`lib/publish/facebook.ts`, `/api/publish/facebook/*`, signed-in only) is only for reading Instagram
  rivals: the Page tokens are sealed in R2 like the publishing tokens and never returned to the browser or a model.
- Never loosen the allow-list, the same-origin check or the session expiry.

## Checks before pushing

- `cd mcp && npx tsc --noEmit` and `npx next build` (and `npx opennextjs-cloudflare build` for anything runtime-sensitive:
  Workers forbid code generated at run time and native modules such as sharp)
- `cd mcp && npx -y tsx scripts/check-register.mts` for any tool change: every tool registered and its schema
  converted as clients get it (a throw there is a dead MCP in production; #131 shipped one)
- `python3 -m py_compile worker/*.py` for worker changes
- `cd mcp && npx -y tsx scripts/check-colab.mts` for `lib/colab.ts` or training-queue changes (a fake Colab, 45 s)

## Secrets

Never commit keys. `.env*`, `.secrets.local` and `.local/` are gitignored; ElevenLabs keys live in `.env.local`
(`ELEVENLABS_API_KEYS`, comma-separated, used by `scripts/elevenlabs-longform.py`).
