// D5 and D4 (docs/E2E_TEST_REPORT.md): only the clinic changes a patient's list of doctors, and only the clinic admin
// or a doctor sees or changes the Gemini key.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

process.env.CARECIRCLE_DB = path.join(os.tmpdir(), `carecircle-test-access-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
delete process.env.GEMINI_API_KEY;
delete process.env.GOOGLE_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const { as, post } = await import("./session.mts");
const { all, run } = await import("../lib/db");
const { seedDemo } = await import("../lib/seed");
const { getGeminiApiKey, setGeminiApiKey } = await import("../lib/gemini");
const team = await import("../app/api/patients/[id]/team/route");
const gemini = await import("../app/api/settings/gemini/route");

before(async () => {
  await seedDemo();
  run("INSERT OR IGNORE INTO users(id, name, role) VALUES('u_test_admin', 'Admin', 'ADMIN')");
});

describe("D5: the list of doctors is changed by the clinic only", () => {
  const pid = "p_ramesh"; // u_ramesh is the patient, u_lakshmi a caregiver
  const rows = () => all<{ id: number; name: string; role: string }>("SELECT * FROM care_team WHERE patient_id = ? ORDER BY id", pid);
  const call = async (user: string | null, body: unknown) => {
    const r = await as(user, () => team.POST(post(body), { params: Promise.resolve({ id: pid }) }));
    return { status: r.status, data: (await r.json()) as { id?: number } };
  };

  it("the doctor and the assistant can add, edit and remove a consulting doctor", async () => {
    for (const user of ["u_dr_rao", "u_pa_priya"]) {
      const add = await call(user, { action: "add", name: `Dr. Added by ${user}` });
      assert.equal(add.status, 200);
      assert.equal((await call(user, { action: "update", id: add.data.id, name: "Dr. Renamed" })).status, 200);
      assert.equal((await call(user, { action: "delete", id: add.data.id })).status, 200);
    }
  });

  it("the patient, a caregiver and a signed-out visitor can't", async () => {
    const id = (await call("u_dr_rao", { action: "add", name: "Dr. Consulting" })).data.id;
    const before = rows();
    for (const user of ["u_ramesh", "u_lakshmi", null])
      for (const body of [{ action: "add", name: "Dr. Extra" }, { action: "update", id, name: "Dr. Changed" }, { action: "delete", id }])
        assert.equal((await call(user, body)).status, 403, `${user} ${body.action}`);
    assert.deepEqual(rows(), before, "nothing changed");
  });
});

describe("D4: the Gemini key belongs to the admin and doctors", () => {
  const KEY = "AIzaSyTestKeyForAccessChecks0001";
  const get = (user: string | null) => as(user, () => gemini.GET());
  const save = (user: string | null, apiKey: string) => as(user, () => gemini.POST(post({ apiKey })));

  it("the admin and a doctor can see its status and replace it", async () => {
    for (const user of ["u_test_admin", "u_dr_rao"]) {
      setGeminiApiKey("");
      assert.equal((await save(user, KEY)).status, 200);
      assert.equal(getGeminiApiKey(), KEY);
      const r = await get(user);
      assert.equal(r.status, 200);
      const text = await r.text();
      assert.ok(text.includes("0001") && !text.includes(KEY), "masked");
    }
  });

  it("nobody else can, signed in or not", async () => {
    setGeminiApiKey(KEY);
    for (const user of [null, "u_ramesh", "u_lakshmi", "u_pa_priya", "u_nobody"]) {
      assert.equal((await save(user, "AIzaSyReplacementKey")).status, 403, `save as ${user}`);
      const r = await get(user);
      assert.equal(r.status, 403, `read as ${user}`);
      assert.ok(!(await r.text()).includes("maskedKey"));
    }
    assert.equal(getGeminiApiKey(), KEY, "unchanged");
  });
});
