import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { StatusView } from "@pp/protocol";
import { activityFromStatus, formatActivity } from "../src/operator/activity.ts";

function status(overrides: Partial<StatusView> = {}): StatusView {
  return {
    project_id: "p",
    mode: { coord_mode: "normal", capped: false, safe: false },
    coordinator: "idle",
    threads: {},
    open_cards: 0,
    unseen: 0,
    cost_24h_usd: 0,
    reserve_24h_usd: 0,
    push_failing: false,
    uncertain_ops: 0,
    unkillable_runs: 0,
    ...overrides,
  };
}

describe("activity footer presentation", () => {
  it("maps thread categories separately and ignores terminal states", () => {
    const a = activityFromStatus(
      status({
        coordinator: "streaming",
        open_cards: 2,
        threads: {
          running: 3,
          queued: 2,
          ready: 1,
          waiting_timer: 2,
          waiting_coordinator: 1,
          waiting_operator: 4,
          stalled: 1,
          done: 99,
          failed: 9,
        },
      }),
    );
    expect(a).toEqual({
      freshness: "fresh",
      coordinator: "streaming",
      model: undefined,
      running: 3,
      queued: 3,
      waiting: 3,
      stalled: 1,
      needsOperator: 4,
      cards: 2,
    });
    expect(formatActivity("p", a, 200)).toBe(
      "pp chat: p · 1 stalled · 4 needs operator · 2 needs you · coord streaming · 3 running · 3 queued · 3 waiting",
    );
  });

  it("distinguishes unknown and unavailable snapshots from an idle coordinator", () => {
    expect(formatActivity("p", { freshness: "initial" }, 100)).toContain("connecting");
    expect(formatActivity("p", { freshness: "disconnected" }, 100)).toContain("disconnected");
    expect(formatActivity("p", { freshness: "stale" }, 100)).toContain("stale");
    expect(formatActivity("p", activityFromStatus(status()), 100)).toBe("pp chat: p · coord idle");
  });

  it("fits narrow and wide terminals, including wide project characters", () => {
    const a = activityFromStatus(status({ threads: { stalled: 1, running: 2 } }));
    for (let width = 0; width < 80; width++) {
      expect(visibleWidth(formatActivity("项目-very-long-project-id", a, width))).toBeLessThanOrEqual(width);
    }
    expect(formatActivity("p", a, 30)).toContain("1 stalled");
    expect(formatActivity("a-very-long-project-id", a, 30)).toContain("1 stalled");
    expect(formatActivity("p\u001b[31m", a, 100)).not.toContain("\u001b");
  });
});
