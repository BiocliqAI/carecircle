import { now } from "@/lib/clock";
import { createVisit, getPatient, planPausedSince } from "@/lib/engine";
import { clearPrep } from "@/lib/prep";
import { canView, err, isClinician, json, ready, sessionUser } from "@/lib/server";
import type { CarePlan, ClinicVitals, FluidPlan, LabPlan, Medication } from "@/lib/types";
import { DEFAULT_THRESHOLDS, DEFAULT_TIMERS, KIDNEY_TEMPLATE, VITAL_META } from "@/lib/types";
import { dayKey, visitAtFrom } from "@/lib/time";

export const dynamic = "force-dynamic";

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** How often and by whom a medicine is given: the fields beyond name, dose and times, kept only when set. */
function medSchedule(m: Medication): Partial<Medication> {
  const days = (m.days || []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  const doses = (m.doses || []).map((d) => String(d ?? "").trim());
  const count = (n: unknown) => (Number.isInteger(Number(n)) && Number(n) > 0 ? Number(n) : undefined);
  const out: Partial<Medication> = {
    doses: doses.some(Boolean) ? doses : undefined,
    days: days.length && days.length < 7 ? days : undefined,
    everyNDays: count(m.everyNDays),
    courseDays: count(m.courseDays),
    startDay: count(m.startDay),
    prn: m.prn ? true : undefined,
    prescriber: m.prescriber?.trim() || undefined,
    purpose: m.purpose?.trim() || undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** The daily fluid limit, or why it can't be used. Never dropped silently: kidney patients depend on it. */
function validFluid(raw: FluidPlan): FluidPlan | string {
  const f = { ...KIDNEY_TEMPLATE.fluid, ...raw };
  const fluid: FluidPlan = { limitMl: Number(f.limitMl), checkTime: String(f.checkTime ?? "").trim(), lowOutputMl: Number(f.lowOutputMl), ratioLow: Number(f.ratioLow) };
  if (!(Number.isFinite(fluid.limitMl) && fluid.limitMl > 0)) return "Enter the daily fluid limit in ml";
  if (!HHMM.test(fluid.checkTime)) return `Invalid time "${fluid.checkTime}" for the fluid totals — use HH:MM (24h)`;
  if (!(fluid.lowOutputMl >= 0 && Number.isFinite(fluid.lowOutputMl) && fluid.ratioLow >= 0 && Number.isFinite(fluid.ratioLow))) return "Invalid urine limit";
  return fluid;
}

function validLabs(raw: LabPlan): LabPlan | string {
  const labs: LabPlan = { panel: String(raw.panel ?? "").trim(), everyDays: Number(raw.everyDays) };
  if (!labs.panel) return "Enter which blood tests are needed";
  if (!(Number.isInteger(labs.everyDays) && labs.everyDays > 0)) return "Enter how many days between blood tests";
  return labs;
}

function validPlan(raw: CarePlan): CarePlan | string {
  const plan: CarePlan = {
    medications: (raw.medications || []).filter((m) => m.name?.trim()).map((m, i) => ({
      key: (m.key || m.name.toLowerCase().replace(/[^a-z]+/g, "_")).slice(0, 30) || `med${i}`,
      name: m.name.trim(),
      dose: (m.dose || "").trim(),
      times: (m.times || []).map((x) => x.trim()).filter(Boolean),
      instructions: m.instructions?.trim() || undefined,
      ...medSchedule(m),
    })),
    monitoring: (raw.monitoring || []).filter((m) => m.key in VITAL_META).map((m) => ({ key: m.key, times: (m.times || []).filter(Boolean), days: m.days && m.days.length && m.days.length < 7 ? m.days : undefined })),
    physio: (raw.physio || []).filter((p) => p.name?.trim()).map((p, i) => ({ key: p.key || `ex${i}_${p.name.toLowerCase().replace(/[^a-z]+/g, "").slice(0, 10)}`, name: p.name.trim(), detail: (p.detail || "").trim(), times: (p.times || []).filter(Boolean) })),
    lifestyle: (raw.lifestyle || []).filter((l) => l.text?.trim()).map((l, i) => ({ key: l.key || `l${i}`, text: l.text.trim() })),
    checkinTime: raw.checkinTime && HHMM.test(raw.checkinTime) ? raw.checkinTime : "21:00",
    watchSymptoms: raw.watchSymptoms || [],
    thresholds: { ...DEFAULT_THRESHOLDS, ...(raw.thresholds || {}) },
    escalation: { ...DEFAULT_TIMERS, ...(raw.escalation || {}) },
  };
  if (raw.fluid) {
    const fluid = validFluid(raw.fluid);
    if (typeof fluid === "string") return fluid;
    plan.fluid = fluid;
  }
  if (raw.labs) {
    const labs = validLabs(raw.labs);
    if (typeof labs === "string") return labs;
    plan.labs = labs;
  }
  if (raw.template) plan.template = String(raw.template);
  // de-duplicate medication keys
  const seen = new Set<string>();
  for (const m of plan.medications) {
    while (seen.has(m.key)) m.key += "_2";
    seen.add(m.key);
  }
  for (const item of [...plan.medications, ...plan.monitoring, ...plan.physio]) {
    if (!item.times.length) return `Add at least one time for ${"name" in item ? item.name : VITAL_META[item.key].label}`;
    const bad = item.times.find((x) => !HHMM.test(x));
    if (bad) return `Invalid time "${bad}" — use HH:MM (24h)`;
  }
  for (const [k, v] of Object.entries(plan.thresholds)) if (!Number.isFinite(Number(v))) return `Invalid threshold ${k}`;
  return plan;
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  await ready();
  const { id } = await ctx.params;
  const user = await sessionUser();
  if (!isClinician(user) || !canView(user!, id)) return err("Only the care team can record visits", 403);
  if (!getPatient(id)) return err("Not found", 404);
  const body = (await req.json()) as { vitals: ClinicVitals; diagnosis: string; notes: string; plan: CarePlan; next_visit_at: number | null; visit_date?: string; visit_time?: string; start_plan?: boolean };
  const plan = validPlan(body.plan);
  if (typeof plan === "string") return err(plan);
  const vitals: ClinicVitals = {};
  for (const [k, v] of Object.entries(body.vitals || {})) if (v !== null && v !== undefined && String(v) !== "" && Number.isFinite(Number(v))) (vitals as Record<string, number>)[k] = Number(v);
  const doctorId = user!.role === "DOCTOR" ? user!.id : getPatient(id)!.doctor_id;
  if (user!.role !== "DOCTOR") return err("Only the doctor can record the visit and change the care plan. Use Prepare to get it ready.", 403);
  const t = now();
  const visitAt = visitAtFrom(body.visit_date, t, body.visit_time);
  if (typeof visitAt === "string") return err(visitAt);
  const vid = createVisit(id, doctorId, { vitals, diagnosis: body.diagnosis || "", notes: body.notes || "", plan, next_visit_at: body.next_visit_at || null }, t, visitAt, { start: body.start_plan !== false });
  const pastDated = dayKey(visitAt) < dayKey(t);
  if (!pastDated) clearPrep(id); // a past visit entered from records isn't the visit the assistant prepared for
  return json({ id: vid, pastDated, paused: !!planPausedSince(id) });
}
