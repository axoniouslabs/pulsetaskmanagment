import { after } from "next/server";
import { tickAll } from "@/server/tick";
import { json } from "@/server/session";
import { secretMatches } from "@/server/secret";

/** The background pass may take a while (backups, a backlog of reminders); give it room. */
export const maxDuration = 300;

/**
 * Called every minute by the scheduler (cron-job.org, GitHub Actions or Vercel
 * Cron). Protected by CRON_SECRET: send it as "Authorization: Bearer <secret>"
 * (Vercel Cron does this automatically) or as ?secret=<secret>.
 *
 * Replies at once and runs the engine after the response, so a slow pass can
 * never make the scheduler time out and switch the job off. Add ?wait=1 to
 * wait for the pass and see its results (for checking by hand).
 */
async function handle(req: Request) {
  const secret = process.env.CRON_SECRET;
  const url = new URL(req.url);
  if (secret) {
    const given = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? url.searchParams.get("secret");
    if (!secretMatches(given, secret)) return json({ ok: false, error: "unauthorized" }, 401);
  } else if (process.env.NODE_ENV === "production") {
    return json({ ok: false, error: "Set CRON_SECRET to enable the reminder engine." }, 503);
  }
  if (url.searchParams.get("wait") === "1") {
    const started = Date.now();
    const results = await tickAll();
    return json({ ok: true, ms: Date.now() - started, results });
  }
  after(async () => {
    const started = Date.now();
    try {
      const results = await tickAll();
      const failed = Object.entries(results).filter(([, r]) => "error" in r);
      if (failed.length) console.error("tick finished with errors", failed);
      console.log("tick done", Date.now() - started, "ms");
    } catch (e) {
      console.error("tick crashed", e);
    }
  });
  return json({ ok: true, queued: true });
}

export const GET = handle;
export const POST = handle;
