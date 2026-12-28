// D7 (docs/E2E_TEST_REPORT.md): a paused care plan that is started again sends its reminders from that moment, not
// from the day after next.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

process.env.CARECIRCLE_DB = path.join(os.tmpdir(), `carecircle-test-restart-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const { all, get } = await import("../lib/db");
const { seedDemo } = await import("../lib/seed");
const engine = await import("../lib/engine");
const { now } = await import("../lib/clock");
const { DAY, HOUR, MIN, atLocal, dayStart } = await import("../lib/time");
const { DEFAULT_THRESHOLDS, DEFAULT_TIMERS } = await import("../lib/types");

const visit = () => ({
  vitals: {}, diagnosis: "Hypertension", notes: "", next_visit_at: null,
  plan: { medications: [{ key: "amlo", name: "Amlodipine", dose: "5 mg", times: ["08:00", "18:00"] }], monitoring: [], physio: [], lifestyle: [], checkinTime: "21:00", watchSymptoms: [], thresholds: DEFAULT_THRESHOLDS, escalation: DEFAULT_TIMERS },
});

describe("D7: restarting a paused care plan", () => {
  let doc = "", day = 0, seq = 0;
  before(async () => {
    await seedDemo();
    doc = all<{ id: string }>("SELECT id FROM users WHERE role = 'DOCTOR'")[0].id;
    day = dayStart(now()) + DAY; // tomorrow, so the times below don't depend on when the test runs
  });
  /** A patient whose plan started at 07:00 and was paused at 10:00 by a visit saved without starting its plan. */
  const paused = () => {
    const pid = engine.onboardPatient({ name: `Restart Patient ${"abcdefghij"[seq]}`, age: 60, sex: "M", phone: `+91981330000${seq++}`, conditions: "", address: "", doctorId: doc, caregivers: [] }, day + 6 * HOUR, doc);
    engine.createVisit(pid, doc, visit(), day + 7 * HOUR);
    engine.createVisit(pid, doc, visit(), day + 10 * HOUR, day + 10 * HOUR, { start: false });
    assert.ok(engine.planPausedSince(pid));
    assert.equal(pending(pid).length, 0, "nothing is due while paused");
    return pid;
  };
  const pending = (pid: string) => all<{ due_at: number }>("SELECT due_at FROM tasks WHERE patient_id = ? AND status = 'PENDING' ORDER BY due_at", pid).map((x) => x.due_at);
  const restOfTodayAndTomorrow = () => [atLocal(day, "18:00"), atLocal(day, "21:00"), atLocal(day + DAY, "08:00"), atLocal(day + DAY, "18:00"), atLocal(day + DAY, "21:00")];
  const prompted = (pid: string, at: number) => !!get("SELECT 1 FROM messages WHERE user_id = ? AND kind = 'prompt' AND created_at = ?", engine.getPatient(pid)!.user_id!, at);

  it("“Start care plan” schedules the rest of today and tomorrow, and the evening reminder goes out", () => {
    const pid = paused();
    engine.startCarePlan(pid, day + 12 * HOUR, doc);
    assert.deepEqual(pending(pid).filter((d) => d < day + 2 * DAY), restOfTodayAndTomorrow());
    engine.tick(atLocal(day, "18:00") + MIN);
    assert.ok(prompted(pid, atLocal(day, "18:00")), "prompt at 18:00");
  });

  it("a new visit that starts its plan does the same", () => {
    const pid = paused();
    engine.createVisit(pid, doc, visit(), day + 12 * HOUR);
    assert.equal(engine.planPausedSince(pid), null);
    assert.deepEqual(pending(pid).filter((d) => d < day + 2 * DAY), restOfTodayAndTomorrow());
  });

  it("doses that fell due while paused stay cancelled", () => {
    const pid = paused();
    engine.startCarePlan(pid, day + 19 * HOUR, doc);
    assert.equal(get<{ status: string }>("SELECT status FROM tasks WHERE patient_id = ? AND item_key = 'med:amlo' AND due_at = ?", pid, atLocal(day, "18:00"))?.status, "CANCELLED");
    assert.equal(pending(pid)[0], atLocal(day, "21:00"));
  });
});
