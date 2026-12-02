import "server-only";
import { subDays } from "date-fns";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db, schema } from "./db";
import { loadActivitySince, loadEngineState, loadWorld, lockOrg, persist, saveEngineState } from "./repo";
import { runTick } from "@/domain/engine";
import { computeDailyStats } from "@/domain/stats";
import { deliverPush } from "./push";
import { sendDigestEmails } from "./email";
import { newId } from "./ids";
import { accessOf } from "@/lib/access";
import { purgeOld } from "./retention";
import { makeBackup } from "./backup";

const ROLLUP_EVERY_MIN = 15;
const TICK_CONCURRENCY = 4;

/** One engine pass for one organisation: lock, load, decide, save, then push. */
export async function tickOrg(orgId: string, now = new Date()) {
  const out = await db.transaction(async (tx) => {
    await lockOrg(tx, orgId);
    const state = await loadEngineState(tx, orgId);
    const before = await loadWorld(tx, orgId, { skipNotifications: true });
    // the last time a person (not Pulse) touched each piece of work in progress, for the idle check
    const working = before.tasks.filter((t) => t.status === "in_progress" && !t.idleFlaggedAt).map((t) => t.id);
    const lastTouch: Record<string, string> = {};
    if (working.length) {
      const rows = await tx
        .select({ taskId: schema.activity.taskId, at: sql<Date>`max(${schema.activity.at})` })
        .from(schema.activity)
        .where(and(eq(schema.activity.orgId, orgId), inArray(schema.activity.taskId, working), ne(schema.activity.actorId, "system")))
        .groupBy(schema.activity.taskId);
      for (const row of rows) if (row.taskId && row.at) lastTouch[row.taskId] = new Date(row.at).toISOString();
    }
    const r = runTick(before, state, now, newId, { lastTouch });

    const dueRollup = !r.state.rollupAt || now.getTime() - new Date(r.state.rollupAt).getTime() >= ROLLUP_EVERY_MIN * 60000 || r.rollupDates.length > 1;
    if (dueRollup) {
      const activity = await loadActivitySince(tx, orgId, subDays(now, 3));
      const withActivity = { ...r.world, activity: [...r.world.activity.filter((a) => !activity.some((x) => x.id === a.id)), ...activity] };
      r.world.stats = r.rollupDates.flatMap((d) => computeDailyStats(withActivity, d));
      r.state.rollupAt = now.toISOString();
    }

    const today = now.toISOString().slice(0, 10);
    const retention = r.state.retentionDay !== today ? { months: before.settings.retentionMonths } : null;
    if (retention) r.state.retentionDay = today;
    const backup = r.state.backupDay !== today;
    if (backup) r.state.backupDay = today;
    const { newNotificationIds } = await persist(tx, before, r.world);
    await saveEngineState(tx, orgId, r.state);
    return { newNotificationIds, digestIds: r.digestIds, retention, backup };
  });
  await deliverPush(out.newNotificationIds).catch((e) => console.error("push", orgId, e));
  // once a day: anything older than the company keeps records for is removed
  if (out.retention) await purgeOld(orgId, out.retention.months, now).catch((e) => console.error("retention", orgId, e));
  // once a day: a full copy of the company, kept two weeks
  if (out.backup) await makeBackup(orgId, now).catch((e) => console.error("backup", orgId, e));
  if (out.digestIds.length) await sendDigestEmails(out.digestIds).catch((e) => console.error("digest email", orgId, e));
  return { notifications: out.newNotificationIds.length };
}

/** Run the engine for every organisation. Errors in one never stop the others. */
export async function tickAll(now = new Date()) {
  const orgs = await db.select({ id: schema.organizations.id, status: schema.organizations.status, trialEndsAt: schema.organizations.trialEndsAt }).from(schema.organizations);
  const results: Record<string, { notifications: number } | { error: string } | { paused: string }> = {};
  const queue: string[] = [];
  for (const o of orgs) {
    // no reminders for a paused company, or one whose trial is over
    const state = accessOf(o);
    if (state === "paused" || state === "trial_ended") results[o.id] = { paused: state };
    else queue.push(o.id);
  }
  // a few companies at a time, so one big company doesn't hold up the rest
  const run = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        results[id] = await tickOrg(id, now);
      } catch (e) {
        console.error("tick failed", id, e);
        results[id] = { error: e instanceof Error ? e.message : String(e) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TICK_CONCURRENCY, queue.length) }, run));
  return results;
}
