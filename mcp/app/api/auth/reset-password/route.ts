// Owner password reset (.github/workflows/reset-password.yml): the studio sends no email, so a forgotten password is
// reset from GitHub. Only with GitHub's OIDC token for that workflow on main, started by hand by the repository's owner
// (who can already ship code to main, so this widens nothing). The workflow sends a scrypt hash, never a password: the
// repository's logs are public. It replaces the hash of one existing account and reads nothing back.
import { githubOidc, GITHUB_REPO, workflowRef } from "@/lib/cronauth";
import { sql } from "@/lib/db";

export const dynamic = "force-dynamic";
const RESET_AUDIENCE = "voicebox-reset";
const HASH = /^scrypt\$(16384|32768|65536)\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{86}==$/;

export async function POST(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const c = token ? await githubOidc(token, RESET_AUDIENCE, workflowRef("reset-password.yml")) : null;
  const owner = GITHUB_REPO.split("/")[0];
  if (!c || c.event_name !== "workflow_dispatch" || c.actor !== owner || c.repository_owner !== owner) return Response.json({ error: "unauthorized" }, { status: 401 });
  const b = (await req.json().catch(() => null)) as { email?: string; hash?: string } | null;
  const email = String(b?.email ?? "").trim().toLowerCase(), hash = String(b?.hash ?? "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return Response.json({ error: "email" }, { status: 400 });
  if (!HASH.test(hash)) return Response.json({ error: "hash" }, { status: 400 });
  const r = (await sql().query("update users set password_hash = $2, updated_at = now() where email = $1 returning id", [email, hash])) as unknown[];
  return r.length ? Response.json({ ok: true }) : Response.json({ error: "no such account" }, { status: 404 });
}
