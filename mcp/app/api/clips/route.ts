// Copy capture: a browser snippet (docs/CLIPS.md) POSTs whatever you copy on any page here, and it lands in Files →
// Clips as a Markdown file. Body: {sourceUrl, text, html?, copiedAt?}. Takes a session or Bearer an upload key
// (vbup_, Settings → Claude & API), which can only save files: this route saves one file and reads nothing back.
// CORS is open because the snippet runs on other sites; no cookies are accepted cross-origin (the key is the claim).
// The HTML is kept as text inside the Markdown, never saved as an .html file: a page's markup served from our own
// origin would run as ours.
import { addMediaBytes } from "@/lib/data";
import { uploadKeyOk } from "@/lib/inbox";
import { isAuthed } from "@/lib/session";

export const dynamic = "force-dynamic";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};
const MAX_TEXT = 200_000;
const MAX_HTML = 1_000_000;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });
const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request) {
  const key = await uploadKeyOk(req);
  if (!key && !(await isAuthed(req))) return json({ error: "unauthorized: send Authorization: Bearer <upload key>" }, 401);
  if (Number(req.headers.get("content-length") ?? 0) > 1_500_000) return json({ error: "too large (1.5 MB max)" }, 413);
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "send JSON: {sourceUrl, text, html?, copiedAt?}" }, 400);

  const text = str(body.text, MAX_TEXT);
  const html = str(body.html, MAX_HTML);
  if (!text.trim() && !html.trim()) return json({ error: "nothing copied" }, 400);
  let source = "";
  let host = "page";
  try {
    const u = new URL(str(body.sourceUrl, 2000));
    if (u.protocol === "http:" || u.protocol === "https:") { source = u.href; host = u.hostname.replace(/^www\./, ""); }
  } catch { /* no usable source */ }
  const at = Number.isNaN(Date.parse(str(body.copiedAt, 40))) ? new Date() : new Date(str(body.copiedAt, 40));

  const fence = "`".repeat(Math.max(3, ...[...html.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const md = [
    `# Clip from ${host}`,
    "",
    source ? `Source: <${source}>` : "Source: unknown",
    `Copied: ${at.toISOString()}`,
    "",
    "---",
    "",
    text,
    ...(html.trim() ? ["", "---", "", "HTML as copied:", "", `${fence}html`, html, fence] : []),
    "",
  ].join("\n");

  const stamp = at.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const name = `clip-${host.replace(/[^A-Za-z0-9.-]/g, "_").slice(0, 60)}-${stamp}.md`;
  const actor = { name: key ? `Copy capture (${key.name})` : "Copy capture" };
  try {
    const bytes = new TextEncoder().encode(md);
    const { media } = await addMediaBytes(bytes, "text/markdown", name, { postId: null }, actor);
    const fsm = await import("@/lib/files");
    const folder = await fsm.folderOrMake("Clips", actor.name);
    if (folder?.id && !folder.system) await fsm.moveItems([`m:${media.$id}`], folder.id);
    return json({ ok: true, file_id: `m:${media.$id}`, name: media.name, folder: "Clips" });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
}
