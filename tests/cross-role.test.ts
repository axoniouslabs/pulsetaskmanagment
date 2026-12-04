import { describe, expect, it } from "vitest";
import { applyCommand, type Command } from "@/domain/commands";
import { authorize } from "@/domain/permissions";
import { scopeTasks } from "@/lib/selectors";
import type { Person } from "@/lib/types";
import { makeWorld, pkt, task, uid } from "./fixtures";

const NOW = pkt("2026-10-21T10:00:00");
const ctx = (actorId: string) => ({ actorId, now: NOW, uid });
const create = (id: string, assigneeId: string): Command => ({
  type: "createTask",
  id,
  input: { title: "Count stock", assigneeId, priority: "normal", dueAt: pkt("2026-10-23T17:00:00").toISOString() },
});
const toldAbout = (w: ReturnType<typeof makeWorld>, taskId: string) =>
  w.notifications
    .filter((n) => n.taskId === taskId)
    .map((n) => n.recipientId)
    .sort();

/** the fixture company plus an employee in no team and a manager who runs nothing */
function world() {
  const w = makeWorld();
  const base = w.people.find((p) => p.id === "p_kamran")!;
  const extra = (id: string, role: Person["role"], departmentId: string, teamId: string): Person => ({ ...base, id, name: `${id.slice(2)} Test`, role, departmentId, teamId });
  w.people.push(extra("p_nomad", "employee", "d_sales", ""), extra("p_bilal", "manager", "d_sales", "t_field"));
  return w;
}

describe("owner and manager see each other's assignments", () => {
  it("a team lead sees the owner's tasks for their team, and the owner sees the lead's", () => {
    const w = world();
    w.tasks = [task({ id: "t_owner", assigneeId: "p_kamran", createdById: "p_owner", reviewerId: "p_owner" }), task({ id: "t_lead", assigneeId: "p_faisal", createdById: "p_usman" })];
    expect(scopeTasks(w, "manager", "p_usman").map((t) => t.id)).toContain("t_owner");
    expect(scopeTasks(w, "owner", "p_owner").map((t) => t.id)).toContain("t_lead");
  });

  it("a manager who leads no team and heads no department does not see the team's tasks (it's a setup issue)", () => {
    const w = world();
    w.tasks = [task({ id: "t_owner", assigneeId: "p_kamran", createdById: "p_owner", reviewerId: "p_owner" })];
    expect(scopeTasks(w, "manager", "p_bilal").map((t) => t.id)).not.toContain("t_owner");
  });

  it("every manager sees work for an employee in no team", () => {
    const w = world();
    w.tasks = [task({ id: "t_nomad", assigneeId: "p_nomad", createdById: "p_owner", reviewerId: "p_owner" })];
    for (const m of ["p_usman", "p_hina", "p_saad", "p_bilal"]) expect(scopeTasks(w, "manager", m).map((t) => t.id)).toContain("t_nomad");
    expect(scopeTasks(w, "employee", "p_kamran").map((t) => t.id)).not.toContain("t_nomad");
  });

  it("the owner's task for a team member tells that member's lead", () => {
    const w = applyCommand(world(), create("x1", "p_kamran"), ctx("p_owner"));
    expect(toldAbout(w, "x1")).toEqual(["p_kamran", "p_usman"]);
    expect(w.notifications.find((n) => n.recipientId === "p_usman")?.title).toContain("assigned Kamran a task");
  });

  it("a lead's task for their member tells the owner", () => {
    const w = applyCommand(world(), create("x2", "p_kamran"), ctx("p_usman"));
    expect(toldAbout(w, "x2")).toEqual(["p_kamran", "p_owner"]);
  });

  it("the owner's task for an employee in no team tells every manager", () => {
    const w = applyCommand(world(), create("x3", "p_nomad"), ctx("p_owner"));
    expect(toldAbout(w, "x3")).toEqual(["p_bilal", "p_hina", "p_nomad", "p_saad", "p_usman"]);
  });

  it("the owner's task for a member of a team with no lead tells the department head", () => {
    const w = world();
    w.teams.find((t) => t.id === "t_field")!.leadId = "";
    const after = applyCommand(w, create("x4", "p_kamran"), ctx("p_owner"));
    expect(toldAbout(after, "x4")).toEqual(["p_hina", "p_kamran"]);
  });

  it("nobody hears about their own work, and drafts tell no one", () => {
    const self = applyCommand(world(), create("x5", "p_usman"), ctx("p_usman"));
    expect(toldAbout(self, "x5")).toEqual([]);
    const draftCmd: Command = {
      type: "createTask",
      id: "x6",
      input: { title: "Count stock", assigneeId: "p_kamran", priority: "normal", dueAt: pkt("2026-10-23T17:00:00").toISOString(), draft: true },
    };
    const draft = applyCommand(world(), draftCmd, ctx("p_owner"));
    expect(toldAbout(draft, "x6")).toEqual([]);
  });

  it("managers may still change the owner's tasks for their team", () => {
    const w = world();
    w.tasks = [task({ id: "t_owner", assigneeId: "p_kamran", createdById: "p_owner", reviewerId: "p_owner" })];
    expect(authorize(w, "p_usman", { type: "editTask", taskId: "t_owner", patch: { title: "New" } }).ok).toBe(true);
  });
});
