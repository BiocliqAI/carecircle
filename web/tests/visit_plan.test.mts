// D3 (docs/E2E_TEST_REPORT.md): the plan the doctor saves on the visit form is stored as entered, including the
// fluid limit, the blood-test plan and each medicine's own schedule.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

process.env.CARECIRCLE_DB = path.join(os.tmpdir(), `carecircle-test-visitplan-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const { as, post } = await import("./session.mts");
const { all, get } = await import("../lib/db");
const { seedDemo } = await import("../lib/seed");
const engine = await import("../lib/engine");
const { now } = await import("../lib/clock");
const { DAY } = await import("../lib/time");
const { DEFAULT_THRESHOLDS, DEFAULT_TIMERS, KIDNEY_TEMPLATE } = await import("../lib/types");
const { POST } = await import("../app/api/patients/[id]/visits/route");

const kidneyPlan = () => ({
  medications: [{ key: "", name: "Amlodipine", dose: "5 mg", times: ["08:00"] }] as Record<string, unknown>[],
  monitoring: [{ key: "weight", times: ["07:00"] }], physio: [], lifestyle: [], checkinTime: "21:00", watchSymptoms: [],
  thresholds: { ...DEFAULT_THRESHOLDS, ...KIDNEY_TEMPLATE.thresholds }, escalation: DEFAULT_TIMERS,
  fluid: { limitMl: 1200, checkTime: "20:30", lowOutputMl: 450, ratioLow: 0.6 } as Record<string, unknown>,
  labs: { panel: "RFT + electrolytes", everyDays: 14 } as Record<string, unknown>,
  template: "kidney",
});

describe("D3: saving a visit keeps the whole care plan", () => {
  let doc = "", seq = 0;
  before(async () => {
    await seedDemo();
    doc = all<{ id: string }>("SELECT id FROM users WHERE role = 'DOCTOR'")[0].id;
  });
  const patient = () => engine.onboardPatient({ name: `Plan Patient ${"abcdefghij"[seq]}`, age: 70, sex: "F", phone: `+91981220000${seq++}`, conditions: "CKD", address: "", doctorId: doc, caregivers: [] }, now(), doc);
  const save = async (pid: string, plan: unknown) => {
    const r = await as(doc, () => POST(post({ vitals: {}, diagnosis: "CKD", notes: "", plan, next_visit_at: null }), { params: Promise.resolve({ id: pid }) }));
    return { status: r.status, data: (await r.json()) as { id?: string; error?: string } };
  };

  it("stores the fluid limit, blood-test plan and template, and tells the patient", async () => {
    const pid = patient(), plan = kidneyPlan();
    const r = await save(pid, plan);
    assert.equal(r.status, 200, r.data.error);
    const saved = engine.latestVisit(pid)!.plan;
    assert.deepEqual(saved.fluid, plan.fluid);
    assert.deepEqual(saved.labs, plan.labs);
    assert.equal(saved.template, "kidney");
    const msg = get<{ body: string }>("SELECT body FROM messages WHERE user_id = ? AND body LIKE '%care plan%' ORDER BY id DESC LIMIT 1", engine.getPatient(pid)!.user_id!)!.body;
    assert.match(msg, /Fluid limit: 1200 ml\/day/);
    assert.match(msg, /Blood tests: RFT \+ electrolytes every 14 days/);
  });

  it("schedules the daily fluid check and the blood test", async () => {
    const pid = patient();
    assert.equal((await save(pid, kidneyPlan())).status, 200);
    const t = now();
    engine.ensureTasks(pid, t + DAY);
    assert.ok(get("SELECT 1 FROM tasks WHERE patient_id = ? AND kind = 'fluid' AND status = 'PENDING'", pid), "fluid check");
    engine.ensureTasks(pid, t + 13 * DAY);
    assert.ok(get("SELECT 1 FROM tasks WHERE patient_id = ? AND kind = 'lab' AND status = 'PENDING'", pid), "blood test");
  });

  it("keeps split doses, only-if-required and every-N-days medicines as entered", async () => {
    const pid = patient();
    const meds = [
      { key: "split", name: "Furosemide", dose: "40 mg", doses: ["40 mg", "20 mg"], times: ["08:00", "16:00"], prescriber: "Dr. Other", purpose: "fluid" },
      { key: "prn", name: "Paracetamol", dose: "500 mg", times: ["08:00"], prn: true },
      { key: "alt", name: "Metolazone", dose: "2.5 mg", times: ["09:00"], everyNDays: 2 },
      { key: "taper", name: "Prednisolone", dose: "10 mg", times: ["08:00"], startDay: 3, courseDays: 7 },
      { key: "days", name: "Iron", dose: "1 tab", times: ["13:00"], days: [1, 4] },
    ];
    assert.equal((await save(pid, { ...kidneyPlan(), medications: meds })).status, 200);
    assert.deepEqual(engine.latestVisit(pid)!.plan.medications, meds);
    assert.equal(get("SELECT 1 FROM tasks WHERE patient_id = ? AND item_key = 'med:prn'", pid), undefined, "no reminders for an only-if-required medicine");
  });

  it("refuses an unusable fluid or blood-test plan instead of dropping it", async () => {
    const pid = patient(), p = kidneyPlan();
    for (const bad of [{ fluid: { ...p.fluid, limitMl: 0 } }, { fluid: { ...p.fluid, checkTime: "9pm" } }, { labs: { ...p.labs, everyDays: -3 } }, { labs: { ...p.labs, panel: " " } }]) {
      const r = await save(pid, { ...p, ...bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal(engine.latestVisit(pid), undefined, "nothing saved");
  });

  it("a plan without kidney care still saves without it", async () => {
    const pid = patient();
    const { fluid: _f, labs: _l, template: _t, ...plain } = kidneyPlan();
    assert.equal((await save(pid, plain)).status, 200);
    const saved = engine.latestVisit(pid)!.plan;
    assert.ok(!("fluid" in saved) && !("labs" in saved) && !("template" in saved));
  });
});
