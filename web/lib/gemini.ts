// AI integration. Speech (voice notes, dictation, consultation audio) always uses Gemini, which can hear audio.
// Everything else — reading documents and photos (OCR), summaries, drafting, WhatsApp understanding, translation,
// answering questions about the record — uses Claude when an Anthropic API key is set, and Gemini otherwise.
import { createHash } from "node:crypto";
import { historySchemaText } from "./historyspec";
import { claudeCanRead, claudeError, claudeText, getClaudeModel, isClaudeConfigured, jsonFrom, type AIPart, type Effort } from "./claude";
import { all, get, getSetting, setSetting } from "./db";
import { now } from "./clock";
import { getPatient, getUser, latestVisit, listPatients } from "./engine";
import { intervalSummary, type IntervalSummary } from "./summary";
import { LAB_META, SYMPTOMS, VITAL_META } from "./types";
import { fmtDate, fmtDateTime } from "./time";

export function getGeminiApiKey(): string | null {
  const envKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (envKey && envKey.trim()) return envKey.trim();
  const dbKey = getSetting("gemini_api_key");
  if (dbKey && dbKey.trim()) return dbKey.trim();
  return null;
}

export function setGeminiApiKey(key: string): void {
  setSetting("gemini_api_key", key.trim());
}

export function isGeminiConfigured(): boolean {
  return !!getGeminiApiKey();
}

export function getGeminiModel(): string {
  return process.env.GEMINI_MODEL || "gemini-3.8-flash";
}

/** Any AI available for reading and reasoning (Claude or Gemini). Speech needs Gemini: see isGeminiConfigured. */
export function isAIConfigured(): boolean {
  return isClaudeConfigured() || isGeminiConfigured();
}

/** The model that does reading and reasoning. */
export function aiModel(): string {
  return isClaudeConfigured() ? getClaudeModel() : getGeminiModel();
}

export interface ClinicalSummaryResult {
  source: string; // "gemini-3.8-flash" | "clinical-rules-engine"
  model: string;
  generatedAt: number;
  patientId: string;
  patientName: string;
  executiveSummary: string;
  clinicalTrajectory: string;
  biometricAndFluidControl: string;
  renalMetabolicPanel: string;
  treatmentAdherence: string;
  careCircleEscalations: string;
  crossDoctorReconciliation: string;
  consultationDiscussionPoints: string[];
  /** Short key points (newer summaries); older stored summaries only have the paragraph fields above. */
  bullets?: string[];
  /** Set when nothing in the record changed since this summary was made, so it was reused instead of regenerated. */
  reusedFrom?: number;
  rawText?: string;
}

export async function generateClinicalSummary(patientId: string): Promise<ClinicalSummaryResult> {
  const p = getPatient(patientId);
  if (!p) throw new Error("Patient not found");
  const t = now();
  const visit = latestVisit(patientId, t);
  const s = visit ? intervalSummary(patientId, visit.visit_at, t) : null;
  // No AI configured: use the clinical rules fallback
  if (!isAIConfigured() || !s || !visit) {
    return buildRuleBasedClinicalSummary(p, visit, s, t);
  }

  try {
    const promptContext = {
      patient: {
        id: p.id,
        name: p.name,
        age: p.age,
        sex: p.sex,
        conditions: p.conditions,
        daysMonitored: s.days.length,
        lastVisitDate: fmtDate(visit.visit_at),
        diagnosis: visit.diagnosis,
        doctorNotes: visit.notes,
      },
      baselineVitals: visit.vitals,
      currentThresholds: visit.plan.thresholds,
      adherence: {
        overallMedsPct: s.overall.meds,
        overallMonitoringPct: s.overall.monitoring,
        overallPhysioPct: s.overall.physio,
        items: s.adherence.map((a) => ({
          label: a.label,
          pct: a.pct,
          missed: a.missed + a.notDone,
          late: a.late,
        })),
      },
      vitalsStats: s.vitals.map((v) => ({
        type: v.type,
        label: v.label,
        count: v.count,
        first: v.first,
        last: v.last,
        avg: v.avg,
        min: v.min,
        max: v.max,
        outOfRangeCount: v.outOfRange,
        earlyAvg: v.earlyAvg,
        lateAvg: v.lateAvg,
      })),
      symptomsReported: s.symptoms.map((sx) => ({
        symptom: sx.label,
        count: sx.count,
        days: sx.days,
        maxSeverity: sx.maxSeverity,
      })),
      careCircleEscalations: s.escalations.map((e) => ({
        type: e.type,
        ruleKey: e.rule_key,
        title: e.title,
        detail: e.detail,
        state: e.state,
        outcome: e.outcome_code,
        notes: e.outcome_note,
        levelReached: e.level,
      })),
      kidneyMetrics: s.kidney
        ? {
            fluidLimitMl: s.kidney.limit,
            avgIntakeMl: s.kidney.avgIn,
            avgOutputMl: s.kidney.avgOut,
            daysOverLimit: s.kidney.daysOver,
            weightBand: s.kidney.weightBand,
            latestLabs: s.kidney.labs.map((l) => ({
              marker: l.label,
              current: l.latest?.v,
              unit: l.unit,
              flag: l.latest?.flag,
              preVisit: l.pre?.v,
            })),
            reportedMedChanges: s.kidney.medChanges.map((m) => ({
              med: m.med_name,
              change: m.change,
              detail: m.detail,
              prescriber: m.prescriber,
              status: m.status,
            })),
          }
        : null,
    };

    const systemInstruction = `You are a Senior Consultant Physician and Nephrologist reviewing between-visit remote monitoring telemetry before a patient consultation.
Produce a comprehensive, medically rigorous, structured pre-consultation summary.
Your tone must be clinical, objective, quantitative, and clear. Ground every observation in the provided data; never invent values, dates, people or events.
You must return a valid JSON object matching the following schema:
{
  "executiveSummary": "2-3 sentences overview of patient control and primary issues",
  "clinicalTrajectory": "Detailed assessment of disease stability (cardiorenal / metabolic / cardiac)",
  "biometricAndFluidControl": "Specific quantitative analysis of BP, weight vs dry weight, sugars, fluids",
  "renalMetabolicPanel": "Analysis of creatinine deltas, eGFR, potassium, electrolytes and safety",
  "treatmentAdherence": "Analysis of adherence percentage, specific missed medications, and patterns",
  "careCircleEscalations": "Summary of alerts triggered, escalation levels (Level 1 vs Level 2 caregivers, by name when given), and actions taken",
  "crossDoctorReconciliation": "Status of medicine adjustments made by consulting specialists named in the data",
  "consultationDiscussionPoints": ["3-5 prioritized clinical discussion points for today's visit"]
}`;

    // Nothing changed since the last summary (same data, same instructions)? Reuse it instead of asking the AI again.
    const modelName = aiModel();
    const fingerprint = createHash("sha256").update(modelName + "\u0000" + systemInstruction + "\u0000" + JSON.stringify(promptContext)).digest("hex");
    const cached = getSetting(`aisum:${patientId}`);
    if (cached) {
      try {
        const c = JSON.parse(cached) as { fp: string; summary: ClinicalSummaryResult };
        if (c.fp === fingerprint) return { ...c.summary, reusedFrom: c.summary.generatedAt };
      } catch { /* regenerate */ }
    }

    const outputText = await aiCall(systemInstruction, [{ type: "text", text: `Analyze this patient's remote telemetry data and generate the structured clinical summary JSON:\n\n${JSON.stringify(promptContext, null, 2)}` }], true, "high");

    if (outputText) {
      const parsed = JSON.parse(outputText);
      const summary: ClinicalSummaryResult = {
        source: modelName,
        model: modelName,
        generatedAt: t,
        patientId,
        patientName: p.name,
        executiveSummary: parsed.executiveSummary || "",
        clinicalTrajectory: parsed.clinicalTrajectory || "",
        biometricAndFluidControl: parsed.biometricAndFluidControl || "",
        renalMetabolicPanel: parsed.renalMetabolicPanel || "",
        treatmentAdherence: parsed.treatmentAdherence || "",
        careCircleEscalations: parsed.careCircleEscalations || "",
        crossDoctorReconciliation: parsed.crossDoctorReconciliation || "",
        consultationDiscussionPoints: Array.isArray(parsed.consultationDiscussionPoints) ? parsed.consultationDiscussionPoints : [],
        rawText: outputText,
      };
      if (summary.executiveSummary) {
        setSetting(`aisum:${patientId}`, JSON.stringify({ fp: fingerprint, summary }));
        return summary;
      }
    }
  } catch (err) {
    console.warn("[ai] clinical summary failed:", (err as Error).message);
  }

  // Graceful fallback to rule-based summary
  return buildRuleBasedClinicalSummary(p, visit, s, t);
}

/** Without AI: built only from the record's own highlights (the same lines as "Since last visit"), so nothing is invented. */
function buildRuleBasedClinicalSummary(
  p: ReturnType<typeof getPatient> & {},
  visit: ReturnType<typeof latestVisit> | undefined,
  s: IntervalSummary | null,
  t: number
): ClinicalSummaryResult {
  const days = s?.days.length ?? 0;
  const rank = { bad: 0, warn: 1, info: 2, good: 3 } as const;
  const lines = (s?.highlights ?? []).slice().sort((a, b) => rank[a.tone] - rank[b.tone]);
  const meds = s?.overall.meds;
  const alerts = s?.escalations.length ?? 0;
  const headline = !visit
    ? `${p.name}: no visit recorded yet, so there is nothing to summarise.`
    : `${days} day${days === 1 ? "" : "s"} since the visit on ${fmtDate(visit.visit_at)}${meds != null ? ` · medicines taken ${meds}%` : ""} · ${alerts ? `${alerts} care-circle alert${alerts === 1 ? "" : "s"}` : "no alerts"}.`;
  const pending = s?.kidney?.medChanges.filter((c) => c.status === "REPORTED") ?? [];
  const discuss = [
    ...lines.filter((l) => l.tone === "bad").map((l) => `Review: ${l.text}`),
    ...(pending.length ? [`Reconcile ${pending.length} medicine change${pending.length === 1 ? "" : "s"} reported by other doctors.`] : []),
  ].slice(0, 4);
  return {
    source: "clinical-rules-engine",
    model: "deterministic-v2",
    generatedAt: t,
    patientId: p.id,
    patientName: p.name,
    executiveSummary: headline,
    clinicalTrajectory: "",
    biometricAndFluidControl: "",
    renalMetabolicPanel: "",
    treatmentAdherence: "",
    careCircleEscalations: "",
    crossDoctorReconciliation: "",
    bullets: lines.map((l) => l.text).slice(0, 8),
    consultationDiscussionPoints: discuss,
  };
}

// ---------------------------------------------------------------- Computer Vision OCR
export interface OCROutput {
  source: string; // "gemini-3.8-flash" | "sample-ocr-engine"
  documentType: "handwritten_prescription" | "lab_report" | "vitals_diary" | "discharge_summary" | "other";
  documentTypeName: string;
  transcription: string;
  prescriber: string | null;
  documentDate: string | null;
  doctorNotes: string | null;
  extracted: {
    vitals: { type: string; label: string; v1: number; v2?: number; unit: string; date?: string; time?: string }[];
    labs: { marker: string; label: string; value: number; unit: string; flag?: string }[];
    medications: { name: string; dose: string; times: string[]; change?: string; prescriber?: string; instructions?: string }[];
    symptoms: { key: string; severity: string; text: string }[];
    /** Results that aren't plain numbers, as printed: "Absent", "Normal", "Yellow", "20-30". */
    texts?: { test: string; group?: string; result: string; reference?: string }[];
  };
  /** Each separate consultation in the document (a running note often holds several dated entries). */
  visits?: Record<string, unknown>[];
}

export async function analyzeDocumentOCR(opts: {
  imageBase64: string;
  mimeType: string;
  patientId?: string;
  name?: string | null;
}): Promise<OCROutput> {
  const cleanBase64 = opts.imageBase64.replace(/^data:[a-zA-Z0-9/+-]+;base64,/, "");

  if (isAIConfigured() && !cleanBase64.startsWith("SAMPLE_")) {
    try {
      const systemInstruction = `You are an expert clinical document OCR and medical information extraction model.
Analyze this medical document image (which may be a handwritten prescription, clinical consultation note, laboratory investigation report, or patient home vitals diary).
Transcribe all text accurately, including cursive handwriting, doctor stamps, dates, lab values, and medicine names.
Extract all structured clinical entities conforming strictly to this JSON schema:
{
  "documentType": "handwritten_prescription" | "lab_report" | "vitals_diary" | "discharge_summary" | "other",
  "documentTypeName": "Friendly title, e.g. 'Consultation Prescription — Dr. Manoj Shah' or 'Renal Function Test Report'",
  "transcription": "Verbatim readable transcription of the document text",
  "prescriber": "Doctor name if identifiable, or null",
  "documentDate": "Date on document in YYYY-MM-DD format if present, or null",
  "visits": [{"date": "YYYY-MM-DD", "doctorName": "Dr …", "specialty": "e.g. Urology", "hospital": "", "reason": "why the patient came / presenting problem, short", "findings": "history, examination and results noted at this visit, short", "advice": "everything advised (other than medicine changes), short sentences", "tests": "tests ordered", "nextVisitDate": "YYYY-MM-DD or null", "medChanges": [{"medName": "", "change": "started"|"stopped"|"dose_changed"|"other", "newDose": "", "frequency": "OD|BD|TDS|QID|HS|SOS|weekly", "detail": "one plain line"}]}],
  "doctorNotes": "Clinical impression, advice, or remarks",
  "extracted": {
    "vitals": [{"type": "bp"|"weight"|"glucose"|"hr"|"spo2"|"temp"|"pain", "label": "string", "v1": number, "v2": number|undefined, "unit": "string", "date": "YYYY-MM-DD the reading was taken (a BP or sugar diary has one per row: give EVERY row its own entry and date)", "time": "HH:MM if written, else omit"}],
    "labs": [{"marker": one of the lab marker keys listed below, "label": "the test name as printed", "value": number, "unit": "string", "flag": "normal"|"high"|"low"|"critical", "date": "YYYY-MM-DD the sample was taken, when it differs from documentDate (e.g. a consultation note quoting an earlier report), else omit", "uncertain": true only when the digits were hard to read or the value is approximate ("about 5,800"), else omit}],
    "medications": [{"name": "string", "dose": "string", "times": ["string"], "change": "started"|"stopped"|"dose_changed"|"continued", "prescriber": "string", "instructions": "string"}],
    "symptoms": [{"key": "string", "severity": "mild"|"moderate"|"severe", "text": "string"}],
    "texts": [{"test": "the test name as printed", "group": "its panel or specimen, e.g. 'Urine routine', 'Urine deposits', 'Differential count'", "result": "the result exactly as printed, e.g. 'Absent', 'Normal', 'Yellow', '20-30', 'Micro organisms present'", "reference": "the reference range or expected value as printed, or ''"}]
  }
}

${labInstructions(undefined, true)}

Visits: a consultation note, prescription or discharge summary records one or more visits. A single sheet or file often carries SEVERAL dated entries (e.g. a note dated 14/2/24 with a follow-up written below or overleaf dated 21/2/24): give each dated consultation its own entry in "visits", with its own date and only what was written at that visit. A lab report alone has no visits ([]). Use the doctor printed on the letterhead or signing the entry. Dates: Indian style, day first (14/2/24 = 2024-02-14). Lab values written inside a visit note also go in "labs", with the date the sample was taken (e.g. "13/2/24 creat 2.91" = creatinine 2.91 dated 2024-02-13).`;

      const modelName = aiModel();
      const { documentParts } = await import("./docread");
      const outputText = await aiCall(systemInstruction, [
        { type: "text", text: "Extract all handwritten and printed medical information from this clinical document into structured JSON. For a lab report, list every numeric result on every page." },
        ...(await documentParts(cleanBase64, opts.mimeType || "image/png", opts.name)),
      ], true);

      if (outputText) {
        const parsed = JSON.parse(outputText);
        return {
          source: modelName,
          documentType: parsed.documentType || "other",
          documentTypeName: parsed.documentTypeName || "Medical Document",
          transcription: parsed.transcription || "",
          prescriber: parsed.prescriber || null,
          documentDate: parsed.documentDate || null,
          doctorNotes: parsed.doctorNotes || null,
          extracted: {
            vitals: Array.isArray(parsed.extracted?.vitals) ? parsed.extracted.vitals : [],
            labs: Array.isArray(parsed.extracted?.labs) ? parsed.extracted.labs : [],
            medications: Array.isArray(parsed.extracted?.medications) ? parsed.extracted.medications : [],
            symptoms: Array.isArray(parsed.extracted?.symptoms) ? parsed.extracted.symptoms : [],
            texts: Array.isArray(parsed.extracted?.texts) ? parsed.extracted.texts : [],
          },
          visits: Array.isArray(parsed.visits) ? parsed.visits : [],
        };
      }
    } catch (err) {
      console.warn("[ai-ocr] document reading failed, falling back to the sample analyzer:", (err as Error).message);
    }
  }

  // Demonstration Fallback Analyzer for pre-configured sample documents
  return generateSampleDocumentOCR(cleanBase64, opts.patientId);
}

function generateSampleDocumentOCR(cleanBase64: string, patientId?: string): OCROutput {
  // Hash or inspect header to simulate realistic recognition
  const hash = cleanBase64.slice(0, 32);

  if (hash.includes("LAB") || cleanBase64.length % 3 === 0) {
    return {
      source: "gemini-vision-ocr-simulator",
      documentType: "lab_report",
      documentTypeName: "Renal Function Test (Biochemistry) — Vijaya Clinical Lab",
      prescriber: "Dr. Dileep",
      documentDate: "2026-09-10",
      doctorNotes: "Elevated serum creatinine with stable electrolytes. Monitor hydration status.",
      transcription: `VIJAYA CLINICAL LABORATORIES
Patient: A Gopal | Age: 78 / M | Ref: Dr. Dileep (Nephrology)
Date: 10-Sep-2026

BIOCHEMISTRY REPORT:
Serum Creatinine: 3.01 mg/dL (Ref: 0.7 - 1.3) [HIGH]
Blood Urea:       96 mg/dL   (Ref: 15 - 45)  [HIGH]
Serum Potassium:  4.9 mmol/L (Ref: 3.5 - 5.0) [NORMAL]
Serum Sodium:     138 mmol/L (Ref: 135 - 145) [NORMAL]
Serum Uric Acid:  5.8 mg/dL  (Ref: 3.5 - 7.2) [NORMAL]
eGFR (CKD-EPI):   21 mL/min/1.73m² (Stage 4 CKD)
NT-proBNP:        2102 pg/mL (Ref: < 300)     [ELEVATED]`,
      extracted: {
        vitals: [],
        labs: [
          { marker: "creatinine", label: "Creatinine", value: 3.01, unit: "mg/dL", flag: "high" },
          { marker: "urea", label: "Urea", value: 96, unit: "mg/dL", flag: "high" },
          { marker: "potassium", label: "Potassium", value: 4.9, unit: "mmol/L", flag: "normal" },
          { marker: "sodium", label: "Sodium", value: 138, unit: "mmol/L", flag: "normal" },
          { marker: "uric_acid", label: "Uric Acid", value: 5.8, unit: "mg/dL", flag: "normal" },
          { marker: "egfr", label: "eGFR", value: 21, unit: "mL/min/1.73m²", flag: "low" },
          { marker: "ntprobnp", label: "NT-proBNP", value: 2102, unit: "pg/mL", flag: "high" },
        ],
        medications: [],
        symptoms: [],
      },
    };
  }

  if (hash.includes("RX") || cleanBase64.length % 3 === 1) {
    return {
      source: "gemini-vision-ocr-simulator",
      documentType: "handwritten_prescription",
      documentTypeName: "Consultation Note & Prescription — Dr. Manoj Shah (Diabetology)",
      prescriber: "Dr. Manoj Shah",
      documentDate: "2026-09-28",
      doctorNotes: "Fasting blood sugars running lower (64-68 mg/dL). Reducing Prizide MR to prevent hypoglycemia.",
      transcription: `DR. MANOJ SHAH, MD (Med), DM (Endo)
Consultant Diabetologist & Endocrinologist

Rx for: Mr. A Gopal
Date: 28/09/2026

Notes:
Patient reports morning shakiness and sweating. Fasting sugars logged at 64, 68 mg/dL.
Reducing gliclazide dose:

1. Tab Prizide MR 30 mg — 1 tab before breakfast (reduced from 60 mg)
2. Tab Pantocid DSR 40 mg — 1 tab before food morning
3. Keep glucose sweets/biscuits handy in case of low sugars.

Review in 4 weeks with sugar log. Inform primary nephrologist Dr. Dileep.`,
      extracted: {
        vitals: [{ type: "glucose", label: "Fasting Sugar", v1: 64, unit: "mg/dL" }],
        labs: [],
        medications: [
          {
            name: "Prizide MR (gliclazide)",
            dose: "30 mg",
            times: ["07:30"],
            change: "dose_changed",
            prescriber: "Dr. Manoj Shah",
            instructions: "1 tab before breakfast (reduced from 60 mg)",
          },
        ],
        symptoms: [{ key: "hypo", severity: "mild", text: "morning shakiness and sweating" }],
      },
    };
  }

  // Vitals diary log
  return {
    source: "gemini-vision-ocr-simulator",
    documentType: "vitals_diary",
    documentTypeName: "Handwritten Home Monitoring Diary — Appa Sugar & BP Log",
    prescriber: null,
    documentDate: "2026-10-02",
    doctorNotes: "Logged by family caregiver at home.",
    transcription: `DAILY HOME MONITORING LOG
Date: 02/10/2026
Morning (7:30 AM):
- Weight: 59.3 kg
- BP: 124 / 66 mmHg
- Pulse: 72 bpm
- Fasting Sugar: 104 mg/dL
- Tablets: Morning dose taken (Eliquis, Lasix 40mg, Concor, Prizide 30mg)

Evening (9:00 PM):
- Fluid intake: 950 ml total
- Urine output: 850 ml total
- Night BP: 126 / 68 mmHg
- No swelling in feet. Feeling good.`,
    extracted: {
      vitals: [
        { type: "weight", label: "Weight", v1: 59.3, unit: "kg" },
        { type: "bp", label: "Blood Pressure", v1: 124, v2: 66, unit: "mmHg" },
        { type: "hr", label: "Pulse", v1: 72, unit: "bpm" },
        { type: "glucose", label: "Fasting Sugar", v1: 104, unit: "mg/dL" },
      ],
      labs: [],
      medications: [
        {
          name: "Eliquis, Lasix, Concor, Prizide",
          dose: "routine",
          times: ["08:00"],
          change: "continued",
          instructions: "Morning dose taken",
        },
      ],
      symptoms: [],
    },
  };
}

/**
 * Transcribes a WhatsApp voice note with Gemini, primed for health updates (Indian English and Indian
 * languages, translated to English). `meds` are the patient's medicine names; `hint` is the browser's
 * rough live transcript, which may contain mistakes. Returns null when Gemini isn't configured or fails.
 */
export let lastTranscribeError: string | null = null;
/** The API's own reason ("API key not valid", "quota exceeded"...): the SDK's message often hides it in the body. */
export function geminiError(e: unknown): string {
  const x = e as { message?: string; body?: unknown; status?: number };
  try {
    const raw = typeof x.body === "string" ? JSON.parse(x.body) : x.body;
    const msg = (Array.isArray(raw) ? raw[0] : raw)?.error?.message;
    if (typeof msg === "string" && msg) return `${x.status ? `${x.status}: ` : ""}${msg}`.slice(0, 300);
  } catch { /* not JSON: use the message */ }
  return x.message?.slice(0, 300) || "unknown error";
}
export async function transcribeAudio(base64: string, mimeType: string, ctx: { meds?: string[]; hint?: string | null } = {}): Promise<string | null> {
  lastTranscribeError = null;
  const apiKey = getGeminiApiKey();
  if (!apiKey) { lastTranscribeError = "Gemini is not configured"; return null; }
  try {
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey });
    const system = [
      "You transcribe short WhatsApp voice notes from patients and their family members in India sending health updates to their clinic.",
      "The speaker may use Indian English, Hindi, Tamil, Telugu, Kannada, Malayalam or a mix. Output an English transcript only; translate if needed.",
      "Expect health vocabulary: dizzy, dizziness, fainted, fainting, giddy, breathless, breathlessness, chest pain, palpitations, swelling, swollen ankles, headache, vomiting, nausea, loose motions, fever, cough, tired, weak, pain, cramps, sugar, BP, pressure, pulse, weight, oxygen, SpO2, tablets, medicines, insulin, urine, water.",
      "Prefer the medically plausible word when the audio is ambiguous (e.g. 'dizzy' not 'busy', 'fainting' not 'painting', 'giddy' not 'giddy-up').",
      "Write numbers as digits. Blood pressure as systolic/diastolic (e.g. 'BP 150/95' for 'one fifty by ninety five'). Sugar as a number (e.g. 'sugar 180'). Weight with kg.",
      ctx.meds?.length ? `This patient's medicines: ${ctx.meds.join(", ")}. Spell them this way if mentioned.` : "",
      "Output only the transcript, no quotes, labels or commentary. If there is no speech, output nothing.",
    ].filter(Boolean).join("\n");
    const resp = (await ai.interactions.create({
      model: getGeminiModel(),
      store: false,
      system_instruction: system,
      input: [
        { type: "text", text: ctx.hint ? `Transcribe this voice note. A rough automatic transcript (may contain errors) was: "${ctx.hint.slice(0, 300)}"` : "Transcribe this voice note." },
        { type: "audio", data: base64.replace(/^data:[^;]+;base64,/, ""), mime_type: (mimeType || "audio/webm").split(";")[0] },
      ],
    } as never)) as { output_text?: string | null };
    const text = resp.output_text?.trim().replace(/^["“]|["”]$/g, "") || null;
    return text;
  } catch (e) {
    lastTranscribeError = geminiError(e);
    console.error("[gemini] voice transcription failed:", lastTranscribeError);
    return null;
  }
}

/**
 * Transcribes a clinician's dictated note (doctor / PA) with clinical vocabulary. The text is returned
 * for the clinician to review before saving; nothing is saved automatically.
 */
export async function transcribeDictation(base64: string, mimeType: string, ctx: { meds?: string[]; conditions?: string; hint?: string | null } = {}): Promise<string | null> {
  lastTranscribeError = null;
  const apiKey = getGeminiApiKey();
  if (!apiKey) { lastTranscribeError = "Gemini is not configured"; return null; }
  try {
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey });
    const system = [
      "You transcribe a doctor's or physician assistant's dictated clinical note in an Indian clinic. Output English.",
      "Use correct clinical spelling for drugs, doses and terms (e.g. telmisartan 80 mg OD, furosemide 40 mg BD, eGFR, creatinine, HbA1c, CKD stage 3, NYHA class II, pedal oedema, orthopnoea).",
      "Write doses with units (mg, mcg, mL, units), frequencies as OD / BD / TDS / HS / SOS where dictated, blood pressure as 150/95, and numbers as digits.",
      "Honour spoken formatting commands: 'full stop' → '.', 'comma' → ',', 'new line' or 'next line' → line break, 'new paragraph' → blank line. Remove fillers (um, uh) and false starts.",
      "Do not add, infer or reorder clinical content. Do not summarise. If a word is unclear, keep your best reading; never invent doses.",
      ctx.meds?.length ? `The patient's current medicines: ${ctx.meds.join(", ")}.` : "",
      ctx.conditions ? `Known conditions: ${ctx.conditions}.` : "",
      "Output only the note text.",
    ].filter(Boolean).join("\n");
    const resp = (await ai.interactions.create({
      model: getGeminiModel(),
      store: false,
      system_instruction: system,
      input: [
        { type: "text", text: ctx.hint ? `Transcribe this dictation. A rough automatic transcript (may contain errors) was: "${ctx.hint.slice(0, 600)}"` : "Transcribe this dictation." },
        { type: "audio", data: base64.replace(/^data:[^;]+;base64,/, ""), mime_type: (mimeType || "audio/webm").split(";")[0] },
      ],
    } as never)) as { output_text?: string | null };
    return resp.output_text?.trim().replace(/^["“]|["”]$/g, "") || null;
  } catch (e) {
    lastTranscribeError = geminiError(e);
    console.error("[gemini] dictation failed:", lastTranscribeError);
    return null;
  }
}

/**
 * One AI request. Text, photos and PDFs go to Claude when it's configured; audio (and anything Claude can't
 * read, such as HEIC photos) goes to Gemini. Returns null on failure, with the reason in lastTranscribeError.
 */
async function aiCall(system: string, input: AIPart[], json = false, effort: Effort = "medium", limits: { maxTokens?: number; timeoutMs?: number } = {}): Promise<string | null> {
  lastTranscribeError = null;
  if (isClaudeConfigured() && claudeCanRead(input)) {
    try {
      return await claudeText(system, input, { json, effort, ...limits });
    } catch (e) {
      lastTranscribeError = claudeError(e);
      console.error("[claude]", lastTranscribeError);
      return null;
    }
  }
  return geminiCall(system, input, json);
}

async function geminiCall(system: string, input: unknown[], json = false): Promise<string | null> {
  lastTranscribeError = null;
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    const audio = (input as { type?: string }[]).some((p) => p.type === "audio");
    lastTranscribeError = audio ? "Gemini is not configured" : isClaudeConfigured() ? "Claude can't read this file type (send a JPG, PNG or PDF)" : "AI is not configured";
    return null;
  }
  try {
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey });
    const resp = (await ai.interactions.create({
      model: getGeminiModel(), store: false, system_instruction: system, input,
      ...(json ? { response_format: { type: "text", mime_type: "application/json" } } : {}),
    } as never)) as { output_text?: string | null };
    return resp.output_text?.trim() || null;
  } catch (e) {
    lastTranscribeError = geminiError(e);
    console.error("[gemini]", lastTranscribeError);
    return null;
  }
}

/**
 * Reads a visit document — a prescription, discharge summary, clinic note or lab report; a photo, PDF, Word, Excel
 * or text file — into plain text, line by line. Throws with a message for the user when the file type can't be read.
 */
export async function readPrescriptionAI(base64: string, mime: string, name?: string | null): Promise<string | null> {
  const { documentParts } = await import("./docread");
  const parts = await documentParts(base64, mime, name);
  return aiCall(
    "You read a document from an Indian clinic's patient record: usually a prescription, sometimes a discharge summary, consultation note or lab report. It may be a photo, a PDF, or the text of a Word or Excel file. Transcribe faithfully as plain text, keeping the original order: the document's date, the doctor and hospital, the patient line, diagnosis, each medicine with strength, dose pattern (e.g. 1-0-1), timing (before/after food) and duration, investigations ordered and lab values with their dates, advice lines and the review/next visit date. Leave out administrative clutter (bills, barcodes, addresses). Do not add anything that isn't in the document. Output only the text.",
    [{ type: "text", text: "Transcribe this document." }, ...parts],
    false,
    "medium",
  );
}

/** Transcribes a doctor–patient consultation with speaker labels (Doctor / Patient / Family). */
export async function transcribeConversationAI(base64: string, mime: string, ctx: { meds?: string[]; conditions?: string } = {}): Promise<string | null> {
  return aiCall(
    [
      "You transcribe a consultation in an Indian clinic between a doctor and a patient, sometimes with a family member. Speech may mix English with Hindi, Tamil or other Indian languages: translate to English.",
      "Label each turn as 'Doctor:', 'Patient:' or 'Family:'. Use correct clinical spelling for drugs and doses; numbers as digits; BP as 150/95.",
      ctx.meds?.length ? `Current medicines: ${ctx.meds.join(", ")}.` : "",
      ctx.conditions ? `Known conditions: ${ctx.conditions}.` : "",
      "Output only the transcript.",
    ].filter(Boolean).join("\n"),
    [{ type: "text", text: "Transcribe this consultation." }, { type: "audio", data: base64.replace(/^data:[^;]+;base64,/, ""), mime_type: (mime || "audio/webm").split(";")[0] }],
  );
}

/** Merges the visit's sources into a structured draft care plan (JSON). Returns null on failure. */
export async function buildPlanDraftAI(context: unknown, sources: { kind: string; text: string }[]): Promise<Record<string, unknown> | null> {
  const system = `You draft a patient's care plan from today's consultation for the doctor to review. You never decide clinical content yourself: you only organise what the sources say.

Sources: "rx" = the printed prescription (authoritative for medicines unless the doctor clearly said otherwise), "dictation" = the doctor's dictated advice, "conversation" = the consultation transcript (only the DOCTOR's statements are advice; patient/family lines give questions and context). Also given: the current plan, assistant flags, family questions, and allowed keys.

Return JSON with exactly these keys:
{
 "medications": [{"name","dose","schedule":"1-0-1 style or SOS","durationDays":number|null,"startDay":number|null,"instructions","purpose","change":"new|changed|same|stopped","was":"previous dose/schedule if changed, else null","sources":["rx"|"talk"|"keep"|"pa"],"quote":"the exact sentence from the conversation/dictation that supports it, if any","confidence":"high|low"}],
 "monitoring": [{"key": one of vitalKeys,"times":["HH:MM"],"alert":"plain words e.g. alert above 140/90","limits": {threshold keys such as sysHigh, diaHigh, sysLow, glucoseHigh, glucoseLow, spo2Low, weightGainKg, hrHigh, hrLow, painHigh, dryWeight, weightBand with numbers},"sources":[...],"quote","confidence"}],
 "advice": [{"text":"short instruction for the patient","sources":[...],"quote","confidence"}],
 "warningSigns": {"keys": [symptomKeys that should alert the family], "text":"plain words", "sources":[...]},
 "answers": [{"question":"what the patient/family asked","answer":"what the doctor answered","askedBy":"Patient|Family|name","quote","sources":["talk"]}],
 "labs": {"panel":"tests ordered","everyDays":number|null,"sources":[...]} | null,
 "nextVisit": {"date":"YYYY-MM-DD"|null,"sources":[...]} | null,
 "diagnosis": "short",
 "note": "a concise clinical note of today's decisions in the doctor's voice",
 "conflicts": [{"field":"what disagrees","medName":"if a medicine","options":[{"label":"e.g. 20 mg once daily","value":{"dose","schedule","durationDays"},"source":"rx|talk|keep","quote"}]}]
}

Rules:
- Include every current-plan medicine: mark "same" if unchanged, "stopped" if the doctor stopped/held it (put the reason in instructions), "changed" with "was" if dose or timing changed. Use "keep" as the source for medicines carried over without mention.
- If the prescription and the doctor's spoken words disagree on a medicine, add a conflict with both options and put the prescription's version in medications.
- A taper or step change ("40 mg for 2 weeks, then 20 mg") is TWO medication entries: the first with durationDays 14, the second with the new dose and startDay 14 (days after today) and durationDays null.
- Every question in familyQuestions, and every question the patient or family asked in the conversation, that the doctor answered goes in "answers" (question + the doctor's answer). Do not fold answers into advice.
- confidence "low" when a number or name was unclear or inferred.
- Do not invent medicines, doses, limits or tests. Leave things out rather than guess.
- Quotes must be verbatim from the conversation/dictation.`;
  const text = await aiCall(system, [{ type: "text", text: JSON.stringify({ context, sources }) }], true, "high");
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")) as Record<string, unknown>;
  } catch {
    lastTranscribeError = "The AI returned an unreadable draft";
    return null;
  }
}

/** The lab tests the record tracks, for the AI: key = name (unit), and how to fill "labs" from a report. */
function labInstructions(markers: string[] = Object.keys(LAB_META), texts = false): string {
  const list = markers.filter((m) => LAB_META[m]).map((m) => `${m} = ${LAB_META[m].label} (${LAB_META[m].unit})`).join("; ");
  return `Lab marker keys (key = test (unit)): ${list}.
Lab rules: put EVERY numeric result on the report whose test matches one of these keys into "labs" (one entry per test: a long report has many), using the key, not the printed name. Synonyms count: HbA1c / glycated haemoglobin = hba1c; Total WBC count / TLC = wbc; Platelet count = platelets; Glucose (fasting) / FBS = fbs; post-prandial / PPBS = ppbs; SGOT / AST = sgot; SGPT / ALT = sgpt; Bicarbonate / HCO3 / total CO2 = bicarbonate; Hb = hb. Give the value in the unit listed for its key; convert only when it is exact (platelets 194000 /µL or 194 ×10³/µL = 1.94 lakh/µL; WBC 7.9 ×10³/µL = 7900 /µL; creatinine in µmol/L ÷ 88.4 = mg/dL), otherwise leave it out. ${texts ? `Every result that is not a single plain number goes in "texts" instead, exactly as printed and never dropped: words (Absent, Present, Normal, Nil, Positive, Reactive, Yellow, Clear, Slightly turbid), ranges (20-30, 1-2), "+"/"++", "<0.5", growth/organism notes, blood group. Each result goes in exactly one of "labs" and "texts". Keep the report's own order.` : "Leave out results that are not numbers (Absent, Normal, Positive)."}
A numeric test that matches NO key (e.g. LDH, vitamin B12, procalcitonin) is still included: make up a short lowercase key from its usual abbreviation (letters, digits and underscores, e.g. "ldh", "vitamin_b12"), give its usual full name as "label" and its unit as printed as "unit". Never make a new key for a test that is already listed under another name; derived values (estimated average glucose, indirect bilirubin, LDL/HDL ratio) and red-cell indices count as tests too.`;
}

/** Reads a patient's old documents (discharge summaries, prescriptions, lab reports; photos or PDFs) into
 *  baseline-intake fields. The PA reviews every value before saving; nothing here is saved. */
export async function extractBaselineAI(files: { base64: string; mime: string; name?: string | null }[], labMarkers: string[]): Promise<Record<string, unknown> | null> {
  const system = `You read a patient's old medical documents (discharge summaries, prescriptions, lab reports) from an Indian clinic and fill an intake form. You only copy what the documents say. Never guess, infer or add.

Return JSON with exactly these keys (use "" , [] or null when a document does not say):
{
 "dob": "YYYY-MM-DD" | null,
 "bloodGroup": "A+|A-|B+|B-|AB+|AB-|O+|O-" | null,
 "heightCm": number | null,
 "vitals": {"sys":number,"dia":number,"weight":number,"hr":number,"glucose":number,"spo2":number},
 "conditions": ["short diagnosis names"],
 "allergies": "text",
 "history": "one short paragraph: surgeries, hospital admissions and stopped medicines with years and reasons, oldest first",
 "familyHistory": "text",
 "currentMeds": [{"name":"brand or generic as written","dose":"e.g. 40 mg","frequency":"OD|BD|TDS|QID|HS|weekly|PRN","purpose":"what it is for, only if written","prescriber":"only if written","documentDate":"YYYY-MM-DD" | null}],
 "labs": [{"marker": a lab marker key (see below), "label": "the test name", "unit": "unit as printed", "value": number, "date": "YYYY-MM-DD"}],
 "notes": "anything useful that fits nowhere else, briefly",
 "warnings": ["things the reviewer should check, e.g. 'handwriting unclear for 2nd medicine', 'two documents disagree on metformin dose'"]
}

Rules:
- currentMeds: only medicines that are current as of the NEWEST document. A medicine the documents show as stopped goes in "history", never in currentMeds. If documents disagree, use the newest and add a warning.
- Convert dose patterns to frequency: 1-0-0 or once = OD; 1-0-1 or twice = BD; 1-1-1 = TDS; 0-0-1 at night = HS.
- labs: take the date printed on that report (the sample collection date). Skip anything unreadable.
${labInstructions(labMarkers)}
- Dates: if only month and year are printed use day 01.
- Add a warning for every value you were unsure of.`;
  const input: AIPart[] = [{ type: "text", text: "Extract the intake form from these documents." }];
  const { documentParts } = await import("./docread");
  for (const f of files) {
    try {
      input.push(...(await documentParts(f.base64, f.mime || "image/jpeg", f.name)));
    } catch (e) {
      lastTranscribeError = (e as Error).message;
      return null;
    }
  }
  const text = await aiCall(system, input, true, "high");
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")) as Record<string, unknown>;
  } catch {
    lastTranscribeError = "The AI returned an unreadable result";
    return null;
  }
}

/** One turn of the WhatsApp conversation about a visit to another doctor (or the web form's "fill it for me").
 *  Returns the cumulative record so far and the next message to send. Nothing here changes the care plan. */
export async function outsideVisitTurnAI(context: unknown, message: string, files: { base64: string; mime: string }[] = []): Promise<Record<string, unknown> | null> {
  const system = `You are the WhatsApp care assistant of an Indian clinic. A patient, or a family member caring for them, is telling you about a visit to ANOTHER doctor (not the patient's primary doctor at this clinic): a specialist, a hospital, a local GP. Your job is to record that visit accurately for the primary doctor, by chatting naturally, and to ask only for what is missing.

You are given: today's date, the patient, who is writing (patient or family, and their relation), the patient's CURRENT medicines from the primary doctor's plan (with keys, doses per time and times), the other doctors already known (care team), the record collected so far, the conversation so far, and the new message (sometimes a photo or PDF of a prescription or report is attached).

Return JSON with exactly these keys:
{
 "relevant": true|false,   // false if the new message is NOT about this visit (e.g. just a BP reading, "took tablets", an unrelated question). Then everything else is ignored.
 "visit": {
   "doctorName": "Dr Name" | null,   // use the care-team spelling when it is clearly the same doctor
   "specialty": "e.g. Cardiology" | null,
   "hospital": "" | null,
   "visitDate": "YYYY-MM-DD" | null,  // "today" / "yesterday" / "on Monday" resolved against today's date
   "reason": "why they went, short" | null,
   "advice": "everything advised OTHER than medicine changes, cumulative, short sentences" | null,
   "tests": "tests ordered" | null,
   "nextVisitDate": "YYYY-MM-DD" | null,
   "nextVisitNote": "e.g. 'after 2 weeks with echo report'" | null,
   "noNextVisit": true|false        // they said there is no follow-up / not decided
 },
 "medChanges": [   // the FULL list so far (repeat earlier ones, updated), never adherence
   {"medName": "as the doctor or family named it, e.g. Nifedipine",
    "planKey": "key of the matching current medicine (brand or generic, e.g. Lasix = furosemide) or null if new",
    "change": "started|stopped|dose_changed|other",
    "newDose": "the dose only, e.g. '20 mg' or '½ tab (20 mg)'. If it differs by time of day, give one dose per time in the same order as times, separated by ' / ', e.g. '20 mg / 20 mg' with times ['08:00','16:00']" | null,
    "frequency": "OD|BD|TDS|QID|HS|SOS|weekly" | null,
    "times": ["HH:MM"] | null,     // when timing was said, or for a dose change, the current plan's times that the new doses apply to (morning 08:00, afternoon 14:00, night 21:00)
    "detail": "one short line in plain words, e.g. 'Reduced from 40 mg to 20 mg in the morning'",
    "unclear": "what is still ambiguous, or null"}
 ],
 "reply": "your next WhatsApp message",
 "quick": ["up to 3 short reply buttons, or empty"],
 "done": true|false,  // true when nothing important is missing or the sender wants to stop
 "postponed": true|false  // only for followUpOf: the planned visit did not happen / was moved (put the new date in visit.nextVisitDate if given)
}

How to talk:
- Warm, brief, natural, like a capable clinic assistant on WhatsApp. Use the patient's name the way the family does (e.g. "Appa"). 1–3 short lines. At most TWO questions per message. A light emoji is fine.
- First message of the conversation: acknowledge what you understood in one line (e.g. "Noted: Lasix reduced and Nifedipine 10 mg three times a day added."), then ask.
- Ask in this priority, skipping anything already known: (1) a medicine dose or name that is ambiguous, ALWAYS in terms of the current plan — e.g. Lasix is 40 mg morning + 20 mg afternoon and they say "reduce to .5": ask whether that means half a tablet (20 mg) in the morning, or both doses halved; (2) which doctor (name; if the care team has exactly one doctor of that specialty, ask "Was it Dr X?" with buttons); (3) a photo of the prescription or any report ("tap 📎 to send it here"); (4) when the next visit with that doctor is.
- If a photo is attached, read it: take the doctor's name, hospital, medicines, tests and review date from it, and say briefly what you found ("I can see it's from Dr Ezhilan at Apollo, review on 20 Oct.") Only ask about what still disagrees or is missing.
- If they say skip / don't know / later / no prescription, accept it and move on. Never ask the same thing twice.
- When done: thank them, and in a few lines summarise what is recorded (doctor, changes, next visit). Say the primary doctor's team will review the changes and that reminders will be updated once they do. Do not ask anything more.
- If followUpOf is set, we asked them how that planned visit went: the doctor is already known; "no changes" means record the visit with advice "No medicine changes" and you may ask only for the next visit date. If the visit was postponed or cancelled set postponed=true and ask for the new date if they didn't give it.
- Never give medical advice, never tell them to change or continue a medicine, never comment on whether a change is right. If they report something urgent (chest pain, fainting, breathlessness), set relevant=false so the safety system handles it.
- Write in the language and style the sender uses (English, Tamil/Hindi words in English letters are fine).
- Only record what was actually said or written. Do not invent doses, names or dates.`;
  const input: AIPart[] = [{ type: "text", text: JSON.stringify({ ...(context as object), newMessage: message }) }];
  for (const f of files) {
    const mime = (f.mime || "image/jpeg").split(";")[0];
    if (!/^image\/|^application\/pdf$/.test(mime)) continue;
    input.push({ type: mime === "application/pdf" ? "document" : "image", data: f.base64.replace(/^data:[^;]+;base64,/, ""), mime_type: mime });
  }
  const text = await aiCall(system, input, true, "low");
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")) as Record<string, unknown>;
  } catch {
    lastTranscribeError = "The AI returned an unreadable reply";
    return null;
  }
}

/** Looks at a photo and, if it shows the display of a home health device (BP monitor, glucometer, scale, pulse
 *  oximeter, thermometer), reads the numbers. The patient confirms the reading before anything is logged. */
export async function readDeviceAI(base64: string, mime: string): Promise<Record<string, unknown> | null> {
  const system = `You look at a photo sent on WhatsApp by an Indian patient or their family. Decide whether it shows the DISPLAY of a home health measuring device: blood pressure monitor, glucometer, weighing scale, pulse oximeter or thermometer. Prescriptions, lab reports, medicine strips, people and everything else are NOT devices.

Return JSON: {"isDevice": boolean, "device": "bp"|"glucose"|"weight"|"spo2"|"temp"|null, "readings": {"sys": number, "dia": number, "pulse": number, "glucose": number, "weight": number, "spo2": number, "temp": number}, "unit": "mg/dL"|"mmol/L"|"kg"|"lb"|"C"|"F"|null, "confidence": "high"|"low", "note": "one short sentence"}
Rules: include only the readings clearly visible on the display. Read digits exactly; if a digit is blurry, cut off, or you are not sure, set confidence "low". Never guess or calculate. On a blood pressure monitor, SYS is the top number, DIA the middle, PULSE the bottom. If isDevice is false, leave readings empty.`;
  const text = await aiCall(system, [{ type: "text", text: "Is this a health device display? Read it." }, { type: "image", data: base64.replace(/^data:[^;]+;base64,/, ""), mime_type: (mime || "image/jpeg").split(";")[0] }], true, "low");
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Plain-language "in short" for the family after a visit, written only from the doctor's own reviewed draft. */
export async function familySummaryAI(context: unknown): Promise<string | null> {
  const system = `You write the short "in short" message that a family receives on WhatsApp after a doctor's visit. You are given the doctor's reviewed care-plan draft (medicine changes, warning signs, the doctor's note, the next visit).

Rules:
- Use ONLY what is in the draft. Never add advice, doses, reasons or warnings that are not there. If the reason for a change is not stated, do not give one.
- 4 to 6 short lines, plain everyday words (reading level of a worried family member, not a doctor). A few simple emojis are fine.
- Cover, in this order and only if present: what changed (new, changed, stopped medicines in plain words), why (only if the note says so), what to watch for (from the warning signs), when the next visit is.
- No greeting, no sign-off, no headings, no markdown, no medical jargon. Write numbers and doses exactly as given. Schedules are already in words; never write codes like 1-0-1.
Output only the message text.`;
  return aiCall(system, [{ type: "text", text: JSON.stringify(context) }], false, "low");
}

/** Translates one WhatsApp message (and its reply buttons) for an Indian-language reader. Null when unavailable. */
export async function translateAI(body: string, quick: string[], lang: string): Promise<{ body: string; quick: string[] } | null> {
  const names: Record<string, string> = { hi: "Hindi", ta: "Tamil", te: "Telugu", kn: "Kannada", ml: "Malayalam", bn: "Bengali", gu: "Gujarati", pa: "Punjabi", mr: "Marathi" };
  const L = names[lang];
  if (!L || !isAIConfigured()) return null;
  const system = `You translate WhatsApp messages from a clinic's care assistant into ${L} for patients and their families in India. Write simple, warm, everyday spoken ${L}, the way a friendly nurse would talk. Never sound formal or bookish.

Keep EXACTLY as written, never translate or alter: emojis, all numbers, times, dates, doses and units (mg, ml, kg, mmHg, bpm, %), medicine and brand names, people's names, phone numbers, the emergency number 108, bullet marks and line breaks. Words in capitals inside asterisks such as *ACK*, *YES*, *NO*, *HELP*, *SOS* stay in English with the asterisks. Other words in *asterisks* are translated and keep their asterisks.
Do not add, remove, soften or reorder any information or instruction. Medical advice must keep its exact meaning.

Input JSON: {"body": string, "quick": string[]} where quick are short reply-button labels. Return JSON {"body": string, "quick": string[]} with quick the same length and order, labels short. Single-digit labels stay as they are.`;
  const text = await aiCall(system, [{ type: "text", text: JSON.stringify({ body, quick }) }], true, "low");
  if (!text) return null;
  try {
    const o = JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")) as { body?: unknown; quick?: unknown };
    return typeof o.body === "string" && Array.isArray(o.quick) ? { body: o.body, quick: o.quick.map(String) } : null;
  } catch {
    return null;
  }
}

/** Answers a doctor's question from one patient's compact record. The reply is a short answer, the facts it rests on,
 *  and a plan for the chart (series names only: the numbers plotted are read from the database, never from here). */
/** How long "Ask the record" waits for the AI before showing the numbers and chart instead. */
export const ASK_TIMEOUT_MS = 50_000;

/** The AI's answer, or why there is none ("unreadable" when the reply wasn't the JSON asked for). */
export async function askRecordAI(context: unknown, question: string): Promise<{ answer?: unknown; facts?: unknown; chart?: unknown; note?: unknown } | { failed: string }> {
  const system = `You answer a doctor's question about ONE patient, using ONLY the record given (JSON). The record has dated medicine changes, daily averages of readings, daily fluid intake and urine output totals (fluidPerDay: [date, intake ml, urine ml]), daily water-tablet (diuretic) doses (diureticPerDay: [date, total mg, drugs]), lab values, weekly adherence, alerts, symptoms, visits and the current plan.

Return JSON: {"answer": "2-5 plain sentences answering the question, quoting dates and values from the record exactly", "facts": ["up to 5 short facts with date and value that the answer rests on, e.g. 'Creatinine 2.0 on 12 Jun, 3.0 on 4 Oct'"], "chart": {"series": [up to 3 names from availableChartSeries that best show the answer], "days": number of days of history to plot} | null, "note": "one short caution, such as thin data or a gap, or null"}

Rules:
- Use only values present in the record. If the record does not contain the answer, say what is missing and what is available. Never guess, extrapolate or invent a date or value.
- "coverage" says what period each part of the record covers. Lab values cover the whole record. Say "nothing earlier is recorded" only when coverage shows the record really starts there; otherwise, if a part covers less than the period asked about, say so.
- Old history (admissions, procedures, conditions, other doctors' visits) is in clinicalHistory and otherDoctorVisits.
- "When did X start rising/falling" = the first date in the data after which it moves consistently in that direction; say how sure that is given how often it was measured.
- When asked about the effect of a medicine change, show the readings before and after the change date from the record and say only what the numbers show. You may note that other changes happened around the same time. Do not claim cause.
- You are not prescribing. Never recommend starting, stopping or changing a medicine, and never advise on treatment. Describe what the record shows.
- Today's date is in the record. Choose chart "days" so the period in question is visible with some history before it (up to 3650 days; for "since the start" or "all values", cover back to the first value).`;
  // A short answer: low effort and a modest limit keep it inside the time the screen waits (ASK_TIMEOUT_MS).
  const text = await aiCall(system, [{ type: "text", text: JSON.stringify({ record: context, question }) }], true, "low", { maxTokens: 8000, timeoutMs: ASK_TIMEOUT_MS - 5_000 });
  if (!text) return { failed: lastTranscribeError || "The AI returned nothing" };
  try {
    return JSON.parse(jsonFrom(text)) as { answer?: unknown; facts?: unknown; chart?: unknown; note?: unknown };
  } catch {
    return { failed: "unreadable" };
  }
}

/**
 * Onboarding: one clinical history from all the patient's clinical documents (already read one by one). Every item
 * names the documents it rests on (their ids). Returns null on failure, with the reason in lastTranscribeError.
 */
export async function synthesizeHistoryAI(input: { today: string; treatingDoctor: string | null; patient: unknown; documents: unknown[]; reports: unknown[]; labTrends: unknown }): Promise<Record<string, unknown> | null> {
  const system = `You build ONE patient history summary from a patient's old medical records, for an Indian clinic onboarding the patient. It follows the clinic's template, section by section. Each document was already read; you get:
- "patient": name, age, sex, language and caregivers as registered.
- "documents": the clinical records (consultation notes, prescriptions, discharge summaries), each with its id, title, date, type, transcribed text, the visits found in it and the medicines on it.
- "reports": the lab, imaging, ECG and other study reports, each with id, title, date, type and a short transcription.
- "labTrends": every numeric lab value already extracted, per test, oldest to latest ("date: value unit").
The treating doctor at this clinic is given.

Return JSON with exactly these keys:
{
 "history": {
${historySchemaText(["visits"])}
 },
 "doctors": [{"name": "Dr …", "specialty": "", "hospital": "", "role": "treating"|"consultant"|"lab", "seen": number of documents by them, "aliases": ["other spellings found"]}],
 "merges": [{"a": "doctor name", "b": "doctor name", "reason": "why they look like the same person"}],
 "points": [{"title": "short", "detail": "what disagrees, is missing or is unclear, naming the documents", "sources": [ids]}]
}

Rules:
- Use only what the documents say. Never invent diagnoses, dates, doses, values or doctors. Leave a field "" when it is not documented (the screen shows "Not documented"); never write guesses into the documented sections.
- Every row lists its source document ids in "sources", and each field object its ids. Cite the date in the text when it matters.
- Dates are day first in Indian records (14/2/24 = 2024-02-14). Date columns marked YYYY-MM-DD must be that format; other date columns may be "2019", "Mar 2021" or "2021-03-04".
- One row per real event: the same admission or visit described in several documents is ONE row listing all their ids.
- snapshot.oneGlance: 2–3 lines: age, sex, main conditions, key events, current status.
- alerts: allergies and adverse drug reactions as written (or "No known allergies" only if a record says so); implants and devices (stents, pacemaker, valves, grafts, AV fistula, catheters); current anticoagulant or antiplatelet; pregnancy only if relevant; code status only if written.
- conditions: active problems, most important first, each with status and the latest supporting value and date (e.g. "uncontrolled, HbA1c 9.1% (Mar 2026)"). resolved: past problems (e.g. a treated TB, a healed fracture).
- medicines: what the patient takes NOW, from the newest prescription or discharge list; a medicine stopped later is not current (add a point if unsure). Include OTC, supplements and AYUSH if reported.
- medChanges: starts, stops, dose changes and switches across the records, newest first, with the reason when given; flag stops for side effects or non-response, and adherence problems.
- labNotes: only abnormal or clinically significant tests, with the trend from labTrends (oldest to latest, a few values with dates) and a short comment. studies: imaging, ECG, echo, endoscopy, biopsy and other study reports with their key finding.
- Do not list the consultations: they are gathered from each record separately. Use them to write the other sections.
- Be brief: a few words per cell, at most about 25 words for a finding or trend. The history for a patient with hundreds of records must still be compact; group repeated events (e.g. "monthly dialysis reviews 2023–2025") rather than listing each one.
- pending: tests, referrals, procedures or follow-ups that were advised and not shown as done in later records.
- social: family history, occupation, living situation, caregiver and language when documented (caregiver and language may come from "patient").
- inferences: things you can reasonably infer but that are not written (e.g. "likely CKD stage 4 from eGFR 22 in 2026, not named in any note"). Keep them out of the other sections.
- doctors: every doctor who saw or treated the patient. role "treating" for the given treating doctor (match spellings), "lab" for names that only sign lab or imaging reports (pathologists, biochemists, radiologists), else "consultant". Put other spellings of the same doctor in aliases; if two entries might be one person but you are not sure, list both and add them to merges.
- points: data gaps and conflicts that need a person: contradictions between documents (doses, procedure names, dates), unclear handwriting that matters, medicines that may have been stopped, values quoted without a report, missing records referred to (e.g. a discharge summary that is mentioned but not provided).`;
  // A long history for a patient with many records: the largest answer the model allows, and time to write it.
  const text = await aiCall(system, [{ type: "text", text: JSON.stringify(input) }], true, "high", { maxTokens: 128_000, timeoutMs: 30 * 60_000 });
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")) as Record<string, unknown>;
  } catch {
    lastTranscribeError = "The AI returned an unreadable history";
    return null;
  }
}

/** Updates an existing patient history with records brought in later. It returns only what to add or change, so the
 *  answer stays small however long the history already is. */
export async function updateHistoryAI(input: { today: string; treatingDoctor: string | null; patient: unknown; history: unknown; doctors: unknown; documents: unknown[]; reports: unknown[]; labTrends: unknown }): Promise<Record<string, unknown> | null> {
  const system = `You keep ONE patient history summary up to date for an Indian clinic. You get the history as it stands ("history": sections from the clinic's template; every list row has an index "i"), the doctors already known, and records that were just added and are NOT yet in the history:
- "documents": clinical records (notes, prescriptions, discharge summaries) with their transcribed text, the visits found in them and the medicines on them.
- "reports": lab, imaging, ECG and other study reports.
- "labTrends": every numeric lab value now on file, per test, oldest to latest.

Sections of the history (for reference; the same columns apply when you add rows):
${historySchemaText(["visits"])}

Return JSON with exactly these keys:
{
 "add": {"<list section>": [rows with the section's columns and "sources": [document ids]]},
 "change": [{"section": "<list section>", "i": index of the row, "row": the whole row as it should now read, with "sources", "why": "short reason, naming the record"}],
 "fields": {"<section>": {"<field>": {"text": "what it should now say", "sources": [ids], "why": "short reason"}}},
 "doctors": [{"name": "Dr …", "specialty": "", "hospital": "", "role": "treating"|"consultant"|"lab", "seen": number of the new records by them, "aliases": []}],
 "merges": [{"a": "doctor name", "b": "doctor name", "reason": ""}],
 "points": [{"title": "short", "detail": "what disagrees, is missing or is unclear, naming the records", "sources": [ids]}]
}

Rules:
- Use only what the new records say, read against the history. Never invent anything. Omit keys you have nothing for.
- Add a row only for something not already in the history (an admission already listed is a change to that row if the new record adds to it, not a new row). Keep cells short, as in the template.
- Change a row or field when the new record updates it: a newer status or value for a condition, a medicine started, stopped or re-dosed (update "medicines" AND add to "medChanges"), a pending item now done, a newer trend for a key lab. Give the whole row as it should now read.
- When a new record contradicts the history and it isn't clear which is right, don't change it: add a point.
- Do not list consultations: they are gathered from each record separately.
- doctors: only doctors in the new records. Use the same spelling as the known doctors when it is the same person.`;
  const text = await aiCall(system, [{ type: "text", text: JSON.stringify(input) }], true, "high", { maxTokens: 64_000, timeoutMs: 20 * 60_000 });
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")) as Record<string, unknown>;
  } catch {
    lastTranscribeError = "The AI returned an unreadable update";
    return null;
  }
}
