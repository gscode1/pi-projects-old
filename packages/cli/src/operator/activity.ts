// Pure activity presentation, intentionally not connected to the operator lifecycle yet.
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { StatusView } from "@pp/protocol";

export type Activity =
  | { freshness: "initial" | "disconnected" | "stale" }
  | {
      freshness: "fresh";
      coordinator: StatusView["coordinator"];
      model: string | undefined;
      running: number;
      queued: number;
      waiting: number;
      stalled: number;
      needsOperator: number;
      cards: number;
    };

/** Map only the current snapshot; terminal threads are not activity. */
export function activityFromStatus(status: StatusView): Activity {
  const t = status.threads;
  return {
    freshness: "fresh",
    coordinator: status.coordinator,
    model: status.coordinator_model,
    running: t.running ?? 0,
    queued: (t.queued ?? 0) + (t.ready ?? 0),
    waiting: (t.waiting_timer ?? 0) + (t.waiting_coordinator ?? 0),
    stalled: t.stalled ?? 0,
    needsOperator: t.waiting_operator ?? 0,
    cards: status.open_cards,
  };
}

/** Compact static text. Important conditions precede ordinary activity when the terminal is narrow. */
export function formatActivity(project: string, activity: Activity, width: number): string {
  if (width <= 0) return "";
  // Project IDs are data, not terminal control sequences; bound their contribution to the line.
  const idBudget = Math.max(1, Math.min(16, width - 26));
  // eslint-disable-next-line no-control-regex -- strip terminal control bytes from an untrusted project ID
  const id = truncateToWidth(project.replace(/[\x00-\x1f\x7f-\x9f]/g, ""), idBudget);
  const parts = [`pp chat: ${id}`];
  if (activity.freshness !== "fresh") {
    parts.push(activity.freshness === "initial" ? "connecting" : activity.freshness);
  } else {
    if (activity.stalled) parts.push(`${activity.stalled} stalled`);
    if (activity.needsOperator) parts.push(`${activity.needsOperator} needs operator`);
    if (activity.cards) parts.push(`${activity.cards} needs you`);
    parts.push(`coord ${activity.coordinator}`);
    if (activity.running) parts.push(`${activity.running} running`);
    if (activity.queued) parts.push(`${activity.queued} queued`);
    if (activity.waiting) parts.push(`${activity.waiting} waiting`);
    // eslint-disable-next-line no-control-regex -- model names are untrusted terminal text
    if (activity.model) parts.push(`model ${activity.model.replace(/[\x00-\x1f\x7f-\x9f]/g, "")}`);
  }
  return truncateToWidth(parts.join(" · "), width);
}
