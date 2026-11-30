/**
 * Diagnostic engine ("Ön tanı"): criteria-based preliminary diagnosis with ICD-10 coding, certainty grading,
 * comorbid diagnoses, differential diagnoses that must be excluded, and a confirmation plan.
 *
 * Method: every candidate aetiology has REQUIRED, SUPPORTING and CONTRADICTING criteria evaluated on the
 * feature set extracted from the whole assessment (history, red flags, screening audiogram, psychoacoustics,
 * questionnaires, cause questions, phone tests). Certainty:
 *   high     — all required met, ≥2 supporting, no contradiction
 *   moderate — all required met, ≥1 supporting, no contradiction   (or required met with contradiction + ≥3 supporting)
 *   low      — required met only, or supporting only
 * The primary diagnosis is the mechanism-tier aetiology with the highest certainty (ties → cause score).
 * Must-exclude aetiologies (SSNHL, retrocochlear, vascular, Ménière, SSCD, fistula, myoclonus) become the
 * primary only when their certainty is high; otherwise they are listed as differentials requiring exclusion.
 * The base diagnosis is always tinnitus itself (H93.1), typed (subjective/objective/pulsatile, acute/chronic)
 * and graded (THI). Comorbid screen-positive diagnoses are coded separately.
 *
 * This is an investigational diagnostic output: it is designed to be validated in a clinical investigation
 * (sham-controlled, THI primary endpoint) and used under clinician verification until certified.
 */
import type { Assessment, Profile } from './types';
import { CAUSES, MUST_EXCLUDE, rankCauses, confirmatoryTests, type CauseId, type Curability } from './causes';
import { hearingAsymmetry, noiseNotch, pta4Hl, computeTriage } from './engine';
import { scoreQuestionnaire, QUESTIONNAIRES } from './questionnaires';
import { programArm } from './program';
import { topReferral } from './journey';

export type Certainty = 'high' | 'moderate' | 'low';

export const ICD10: Record<CauseId, string> = {
  noiseCochlear: 'H83.3 + H90.3', presbycusis: 'H91.1', ssnhl: 'H91.2', meniere: 'H81.0', conductive: 'H61.2 / H65 / H69.8',
  otosclerosis: 'H80', ototoxic: 'H91.0', somaticCervical: 'M53.0 / M54.2', somaticTmd: 'M26.6', vascular: 'H93.1 (pulsatil)',
  systemic: 'D64.9 / E05 / I10', retrocochlear: 'MR ile dışlanmalı', myoclonus: 'G25.3', sscd: 'H83.8', traumaFistula: 'H83.1', central: 'H93.1',
};

export type FeatureKey =
  | 'suddenHL' | 'rapidWorsening' | 'unilateral' | 'bilateral' | 'asymmetry' | 'pulsatile' | 'pulsatileUrgent' | 'vertigoAttacks' | 'fullness'
  | 'fluctuating' | 'lowPitch' | 'highPitch' | 'noiseExposure' | 'notch' | 'loudEventOnset' | 'hearingLoss' | 'older' | 'ototoxicMeds'
  | 'somaticModulation' | 'rasstPositive' | 'somaticTestPositive' | 'neckPain' | 'jawPain' | 'bruxism' | 'autophony' | 'soundInducedDizzy'
  | 'clicking' | 'objectiveSound' | 'trauma' | 'blockedAfterCold' | 'pressureRelief' | 'otorrhoea' | 'betterInNoise' | 'familyEarlyHL'
  | 'progressiveYoung' | 'palpitations' | 'highBp' | 'imbalance' | 'neckModulates' | 'normalScreen' | 'chronic' | 'acute' | 'stress' | 'distress' | 'hyperacusis' | 'insomnia';

export type Features = Record<FeatureKey, boolean>;

export function extractFeatures(a: Assessment): Features {
  const h = a.history; const rf = a.redFlags; const q = a.causeAnswers ?? {}; const ps = a.psycho; const ex = a.exam;
  const get = (id: keyof typeof QUESTIONNAIRES) => { const r = a.questionnaires.find((x) => x.id === id); return r ? scoreQuestionnaire(QUESTIONNAIRES[id], r.answers) : null; };
  const rasst = get('RASST'); const hq = get('HQ'); const gad = get('GAD7'); const phq = get('PHQ9'); const sci = get('SCI');
  const hl = pta4Hl(a);
  const unilateral = h?.side === 'left' || h?.side === 'right' || !!rf?.unilateralSymptoms;
  const hearingLoss = (hl != null && hl > 25) || !!h?.hearingDifficulty;
  const older = !!q.ageOver60 || (h?.age != null && h.age >= 60);
  const lowPitch = ps?.pitchHz != null ? ps.pitchHz < 1000 : h?.character === 'roaring' || h?.character === 'buzzing';
  const highPitch = ps?.pitchHz != null ? ps.pitchHz >= 3000 : h?.character === 'tonal' || h?.character === 'hissing';
  return {
    suddenHL: !!rf?.suddenHearingLoss, rapidWorsening: !!rf?.rapidWorsening, unilateral, bilateral: h?.side === 'both' || h?.side === 'head',
    asymmetry: (a.hearing?.mode !== 'both' && hearingAsymmetry(a)) || !!q.reportedAsymmetry, pulsatile: !!rf?.pulsatile,
    pulsatileUrgent: !!rf?.pulsatile && (!!rf.pulsatileHeadacheVisual || !!rf.pulsatileNewUnilateral),
    vertigoAttacks: !!rf?.menierePattern || !!q.vertigoEpisodes, fullness: !!h?.earFullness, fluctuating: !!q.hearingFluctuates,
    lowPitch, highPitch, noiseExposure: !!h?.noiseExposure, notch: noiseNotch(a), loudEventOnset: !!q.loudEventOnset, hearingLoss, older,
    ototoxicMeds: !!h?.ototoxicMeds || !!rf?.newOtotoxicDrug || !!q.highDoseMeds,
    somaticModulation: !!h?.somaticModulation, rasstPositive: !!rasst && rasst.total >= 2, somaticTestPositive: ex?.somaticPositive === true,
    neckPain: !!q.neckPainTrauma || !!h?.neckOrJawPain, jawPain: !!q.jawPainClick, bruxism: !!rasst && (a.questionnaires.find((x) => x.id === 'RASST')?.answers[3] ?? 0) > 0,
    autophony: !!q.autophony, soundInducedDizzy: !!q.soundInducedDizzy, clicking: !!q.clicking || h?.character === 'clicking', objectiveSound: !!rf?.objectiveSound,
    trauma: !!rf?.headTrauma || !!q.barotrauma, blockedAfterCold: !!q.blockedAfterCold, pressureRelief: !!ex?.valsalvaPop || !!ex?.fullnessRelief,
    otorrhoea: !!rf?.otorrhoeaOrPain, betterInNoise: !!q.betterInNoise, familyEarlyHL: !!q.familyEarlyHL,
    progressiveYoung: hearingLoss && !older && h?.onset !== 'lt3m', palpitations: !!q.palpitationsFatigue, highBp: !!q.highBp, imbalance: !!q.imbalanceUnilateral,
    neckModulates: !!q.neckModulates || (!!ex?.headTurnChange && ex.headTurnChange !== 'same') || ex?.positionalChange === true,
    normalScreen: hl != null && hl <= 25, chronic: h?.onset === '1to5y' || h?.onset === 'gt5y' || h?.onset === '3to12m', acute: h?.onset === 'lt3m',
    stress: !!h?.stressWorsens, distress: (!!gad && gad.total >= 10) || (!!phq && phq.total >= 10),
    hyperacusis: (!!hq && hq.total >= 16) || !!h?.soundSensitivity, insomnia: (!!sci && sci.total <= 16) || !!h?.sleepProblem,
  };
}

interface Criteria { required: FeatureKey[][]; supporting: FeatureKey[]; contradicting: FeatureKey[] }
/** required = list of OR-groups, every group must have at least one true feature */
export const CRITERIA: Record<CauseId, Criteria> = {
  noiseCochlear: { required: [['noiseExposure', 'loudEventOnset']], supporting: ['notch', 'highPitch', 'hearingLoss', 'bilateral'], contradicting: ['suddenHL'] },
  presbycusis: { required: [['older']], supporting: ['hearingLoss', 'bilateral', 'highPitch', 'chronic'], contradicting: ['suddenHL', 'unilateral'] },
  ssnhl: { required: [['suddenHL']], supporting: ['unilateral', 'acute', 'fullness'], contradicting: [] },
  meniere: { required: [['vertigoAttacks']], supporting: ['fullness', 'fluctuating', 'lowPitch', 'unilateral', 'hearingLoss'], contradicting: [] },
  conductive: { required: [['blockedAfterCold', 'fullness', 'pressureRelief', 'otorrhoea']], supporting: ['autophony', 'lowPitch', 'pressureRelief', 'blockedAfterCold'], contradicting: ['notch', 'vertigoAttacks'] },
  // Round 2 (ENT): hearing loss alone is not otosclerosis — it needs a specific clue (paracusis or early family hearing loss).
  otosclerosis: { required: [['hearingLoss'], ['betterInNoise', 'familyEarlyHL']], supporting: ['betterInNoise', 'familyEarlyHL', 'progressiveYoung', 'lowPitch'], contradicting: ['suddenHL', 'older'] },
  ototoxic: { required: [['ototoxicMeds']], supporting: ['bilateral', 'highPitch', 'hearingLoss', 'acute'], contradicting: [] },
  somaticCervical: { required: [['somaticModulation', 'rasstPositive', 'somaticTestPositive']], supporting: ['neckPain', 'normalScreen'], contradicting: [] },
  somaticTmd: { required: [['somaticModulation', 'rasstPositive', 'somaticTestPositive']], supporting: ['jawPain', 'bruxism', 'normalScreen'], contradicting: [] },
  vascular: { required: [['pulsatile']], supporting: ['neckModulates', 'unilateral', 'pulsatileUrgent'], contradicting: [] },
  systemic: { required: [['palpitations', 'highBp']], supporting: ['pulsatile', 'bilateral'], contradicting: [] },
  // Round 1 (ENT): 'unilateral' is the entry criterion only — it must not also count as support (two taps gave "high").
  retrocochlear: { required: [['unilateral', 'asymmetry']], supporting: ['asymmetry', 'imbalance', 'hearingLoss'], contradicting: [] },
  myoclonus: { required: [['clicking', 'objectiveSound']], supporting: ['clicking', 'objectiveSound'], contradicting: [] },
  sscd: { required: [['soundInducedDizzy', 'autophony']], supporting: ['soundInducedDizzy', 'autophony'], contradicting: [] },
  traumaFistula: { required: [['trauma']], supporting: ['fluctuating', 'soundInducedDizzy', 'vertigoAttacks', 'acute'], contradicting: [] },
  central: { required: [], supporting: ['normalScreen', 'stress', 'distress', 'chronic', 'bilateral'], contradicting: [] },
};

export interface DxEntry {
  id: CauseId;
  icd: string;
  certainty: Certainty;
  met: FeatureKey[];          // criteria met (required + supporting)
  missing: FeatureKey[];      // supporting criteria not met (what would raise certainty)
  contradictions: FeatureKey[];
  requiredMet: boolean;
  mustExclude: boolean;
}

export interface Diagnosis {
  /** base diagnosis of the symptom itself */
  base: { icd: 'H93.1'; type: 'subjective' | 'objective' | 'pulsatile'; course: 'acute' | 'subacute' | 'chronic' | 'unknown'; severityBand?: string; thi?: number };
  primary: DxEntry | null;
  secondary: DxEntry[];             // other mechanism-tier aetiologies with ≥ moderate certainty
  differentials: DxEntry[];         // must-exclude aetiologies with any criterion met (not primary)
  comorbid: { key: string; icd: string }[];   // screen-positive comorbidities
  confirmation: string[];           // test.* keys
  triageTier: number;
  features: Features;
}

function evaluate(id: CauseId, f: Features): DxEntry {
  const c = CRITERIA[id];
  const requiredMet = c.required.every((group) => group.some((k) => f[k]));
  const reqMetKeys = c.required.map((g) => g.find((k) => f[k] && !c.supporting.includes(k)) ?? g.find((k) => f[k])).filter((k): k is FeatureKey => !!k);
  // Round 2 (ENT): a clue that met a required group is not counted again as support (it inflated sscd/myoclonus/conductive).
  const supMet = c.supporting.filter((k) => f[k] && !reqMetKeys.includes(k));
  const missing = c.supporting.filter((k) => !f[k]);
  const contradictions = c.contradicting.filter((k) => f[k]);
  let certainty: Certainty = 'low';
  if (requiredMet && c.required.length > 0) {
    if (contradictions.length === 0 && supMet.length >= 2) certainty = 'high';
    else if ((contradictions.length === 0 && supMet.length >= 1) || supMet.length >= 3) certainty = 'moderate';
  } else if (c.required.length === 0) {
    certainty = supMet.length >= 3 ? 'high' : supMet.length >= 2 ? 'moderate' : 'low';
  }
  return { id, icd: ICD10[id], certainty, met: Array.from(new Set([...reqMetKeys, ...supMet])), missing, contradictions, requiredMet, mustExclude: MUST_EXCLUDE.includes(id) };
}

const RANK: Record<Certainty, number> = { high: 3, moderate: 2, low: 1 };

export function diagnose(a: Assessment): Diagnosis {
  const f = extractFeatures(a);
  const ranked = rankCauses(a);
  const scoreOf = (id: CauseId) => ranked.find((r) => r.id === id)?.score ?? -99;
  // Rounds 1–2 (ENT): from the history alone (no hearing screen) no cause is "high" certainty — capped at moderate
  // (Ménière's without an audiogram is "probable" at most, Lopez-Escamez 2015).
  // A reported sudden hearing loss is the exception: the history itself is the urgent finding.
  const entries = (Object.keys(CAUSES) as CauseId[]).map((id) => evaluate(id, f)).map((e) => (!a.hearing && e.id !== 'ssnhl' && e.certainty === 'high' ? { ...e, certainty: 'moderate' as Certainty } : e));

  const mechanisms = entries.filter((e) => !e.mustExclude && (e.requiredMet || e.id === 'central') && e.met.length > 0);
  // Round 2 (ENT): a must-exclude cause is listed only when its entry criterion is met (not for any single shared clue).
  const excludes = entries.filter((e) => e.mustExclude && e.requiredMet && e.met.length > 0);
  const byStrength = (x: DxEntry, y: DxEntry) => RANK[y.certainty] - RANK[x.certainty] || scoreOf(y.id) - scoreOf(x.id);
  mechanisms.sort(byStrength); excludes.sort(byStrength);

  // A must-exclude aetiology with HIGH certainty is the primary diagnosis (e.g. sudden SNHL, Ménière with full criteria).
  // Round 1 (ENT): a retrocochlear cause is primary only with a measured asymmetry, never from the history alone.
  const tri0 = computeTriage(a);
  const specific = (e: DxEntry) => (e.id === 'ssnhl' && (f.suddenHL || tri0.reasons.includes('triage.possibleSSNHL'))) || (e.id === 'meniere' && !!a.redFlags?.menierePattern) || (e.id === 'vascular' && f.pulsatile) || (e.id === 'conductive' && f.otorrhoea) || (e.id === 'traumaFistula' && !!a.redFlags?.recentTrauma);
  const strongExclude = excludes.find((e) => e.certainty === 'high' && (e.id !== 'retrocochlear' || f.asymmetry))
    ?? excludes.find((e) => e.certainty === 'moderate' && specific(e))
    // Round 3 (ENT): a reported sudden loss / possible sudden loss or a pulsatile sound is the primary picture even at low certainty.
    ?? entries.find((e) => (e.id === 'ssnhl' || e.id === 'vascular' || e.id === 'conductive' || e.id === 'traumaFistula') && specific(e));
  let primary: DxEntry | null = strongExclude ?? mechanisms.find((m) => m.id !== 'central' && RANK[m.certainty] >= 2) ?? null;
  if (!primary) {
    const central = entries.find((e) => e.id === 'central')!;
    // Primary/central tinnitus is a diagnosis of exclusion: certainty capped at moderate until the screen is clean.
    primary = { ...central, certainty: f.normalScreen && excludes.length === 0 ? 'moderate' : 'low' };
  }
  const secondary = mechanisms.filter((m) => m.id !== primary!.id && m.id !== 'central' && RANK[m.certainty] >= 2);
  const differentials = excludes.filter((e) => e.id !== primary!.id);

  const comorbid: Diagnosis['comorbid'] = [];
  if (f.hearingLoss && primary.id !== 'noiseCochlear' && primary.id !== 'presbycusis' && primary.id !== 'ssnhl') comorbid.push({ key: 'dx.comorbid.hearingLoss', icd: a.hearing ? (f.unilateral ? 'H90.4' : 'H90.3') : 'H91.9' });
  if (f.hyperacusis) comorbid.push({ key: 'dx.comorbid.hyperacusis', icd: 'H93.2' });
  if (f.insomnia) comorbid.push({ key: 'dx.comorbid.insomnia', icd: 'G47.0' });
  const gad = a.questionnaires.find((x) => x.id === 'GAD7'); const phq = a.questionnaires.find((x) => x.id === 'PHQ9');
  if (gad && gad.total >= 10) comorbid.push({ key: 'dx.comorbid.anxiety', icd: 'F41.1' });
  if (phq && phq.total >= 10) comorbid.push({ key: 'dx.comorbid.depression', icd: 'F32.9' });
  if (f.somaticModulation || f.rasstPositive) comorbid.push({ key: 'dx.comorbid.somatic', icd: 'H93.1 (somatosensoriyel)' });
  // Misophonia has no ICD-10 code of its own; it is listed so the hyperacusis/misophonia distinction reaches the clinician (physician B5).
  if (a.history?.misophoniaScreen) comorbid.push({ key: 'dx.comorbid.misophonia', icd: '—' });

  const thi = a.questionnaires.find((x) => x.id === 'THI');
  const thiScored = thi ? scoreQuestionnaire(QUESTIONNAIRES.THI, thi.answers) : null;
  const onset = a.history?.onset;
  const course: Diagnosis['base']['course'] = onset === 'lt3m' ? 'acute' : onset === '3to12m' ? 'subacute' : onset ? 'chronic' : 'unknown';
  const type: Diagnosis['base']['type'] = f.pulsatile ? 'pulsatile' : f.objectiveSound || f.clicking ? 'objective' : 'subjective';

  const confirmation = confirmatoryTests([...(primary ? [{ ...ranked.find((r) => r.id === primary!.id)!, tier: 'mechanism' as const }] : []), ...ranked.filter((r) => differentials.some((d) => d.id === r.id)).map((r) => ({ ...r, tier: 'exclude' as const })), ...ranked.filter((r) => secondary.some((d) => d.id === r.id))], 3);

  return {
    base: { icd: 'H93.1', type, course, severityBand: thiScored?.band, thi: thiScored?.total },
    primary, secondary, differentials, comorbid, confirmation, triageTier: computeTriage(a).tier, features: f,
  };
}

/** One-sentence diagnostic statement (localised via t). */
export function diagnosisStatement(d: Diagnosis, t: (k: string, p?: Record<string, string | number>) => string): string {
  const typeKey = `dx.type.${d.base.type}`; const courseKey = `dx.course.${d.base.course}`;
  const sev = d.base.severityBand ? t('dx.severity', { band: t(`severity.${d.base.severityBand}`), thi: d.base.thi ?? '' }) : t('dx.severity.unknown');
  const primaryName = d.primary ? `${t(`cause.${d.primary.id}.name`)} (${d.primary.icd})` : t('cause.central.name');
  return t('dx.statement', { course: t(courseKey), type: t(typeKey), primary: primaryName, certainty: t(`dx.certainty.${d.primary?.certainty ?? 'low'}`), severity: sev });
}

/** An in-app measurement that would settle one of the primary diagnosis's missing criteria. */
export interface DiagnosisAction { key: string; route: string; minutes: number }

const PITCH_FEATURES: FeatureKey[] = ['highPitch', 'lowPitch'];
const HEARING_FEATURES: FeatureKey[] = ['hearingLoss', 'asymmetry', 'notch', 'normalScreen'];
const EXAM_FEATURES: FeatureKey[] = ['somaticModulation', 'somaticTestPositive', 'pressureRelief', 'neckModulates'];
/** Features that the adaptive cause questions (src/clinical/causes.ts CAUSE_QUESTIONS) can answer. */
const CAUSE_FEATURES: FeatureKey[] = ['older', 'autophony', 'blockedAfterCold', 'fluctuating', 'betterInNoise', 'familyEarlyHL', 'vertigoAttacks', 'soundInducedDizzy', 'clicking', 'neckModulates', 'palpitations', 'highBp', 'jawPain', 'neckPain', 'loudEventOnset', 'trauma', 'ototoxicMeds', 'imbalance'];

/**
 * "Kesinliği artırmak için": maps the primary diagnosis's missing criteria to the in-app measurements that can supply them,
 * only when that measurement has not been done yet. At most three, shortest first (PM sprint 2 A2).
 */
export function diagnosisActions(d: Diagnosis, a: Assessment): DiagnosisAction[] {
  const missing = new Set<FeatureKey>(d.primary?.missing ?? []);
  const any = (keys: FeatureKey[]) => keys.some((k) => missing.has(k));
  const out: DiagnosisAction[] = [];
  // Pitch match sharpens the pitch features for every cause; a tonal user without a match always gets it.
  if (a.psycho?.pitchHz == null && (a.history?.character === 'tonal' || any(PITCH_FEATURES))) out.push({ key: 'dx.action.pitch', route: '/assess/pitch', minutes: 6 });
  if (!a.hearing && any(HEARING_FEATURES)) out.push({ key: 'dx.action.hearing', route: '/assess/hearing', minutes: 6 });
  // The self-exam also supplies the somatic manoeuvre test, a required (not supporting) criterion of the somatic causes.
  const somaticPrimary = d.primary?.id === 'somaticCervical' || d.primary?.id === 'somaticTmd';
  if (!a.exam && (any(EXAM_FEATURES) || (somaticPrimary && !d.features.somaticTestPositive))) out.push({ key: 'dx.action.exam', route: '/assess/exam', minutes: 8 });
  if (!a.causeAnswers && any(CAUSE_FEATURES)) out.push({ key: 'dx.action.causes', route: '/assess/causes', minutes: 2 });
  return out.sort((x, y) => x.minutes - y.minutes).slice(0, 3);
}

// ---------------------------------------------------------------------------------------------------------------------
// "Kesinlik arttı" loop (PM sprint 3 A2 / E5): the results screen snapshots the primary diagnosis every time it opens
// and compares the fresh diagnosis against the previous snapshot.
// ---------------------------------------------------------------------------------------------------------------------

export type DxSnapshot = NonNullable<Assessment['dxSnapshot']>;
/** In-app measurement families the diagnosis can gain (keys of `dx.action.*`). */
export type MeasurementKey = 'pitch' | 'hearing' | 'exam' | 'causes';

export interface DxDelta {
  /** `raised`: certainty went up or more criteria are met; `changed`: another primary cause; `unchanged`: nothing moved. */
  kind: 'raised' | 'changed' | 'unchanged';
  before: Certainty; after: Certainty;
  metBefore: number; metAfter: number;
  prevPrimaryId: CauseId | null; primaryId: CauseId | null;
  /** Measurements present now that were not in the previous snapshot (what "raised" the certainty). */
  measurements: MeasurementKey[];
  /** Supporting criteria still missing on the current primary diagnosis. */
  missing: FeatureKey[];
}

/** Which in-app measurements the assessment already holds. */
export function measurementsDone(a: Assessment): MeasurementKey[] {
  const out: MeasurementKey[] = [];
  if (a.psycho?.pitchHz != null) out.push('pitch');
  if (a.hearing) out.push('hearing');
  if (a.exam) out.push('exam');
  if (a.causeAnswers) out.push('causes');
  return out;
}

/** Snapshot of the primary diagnosis for `Assessment.dxSnapshot`. */
export function snapshotOf(d: Diagnosis, a: Assessment, now = new Date()): DxSnapshot {
  return { date: now.toISOString(), primaryId: d.primary?.id ?? null, certainty: d.primary?.certainty ?? 'low', met: d.primary?.met.length ?? 0, missing: d.primary?.missing.length ?? 0, measurements: measurementsDone(a) };
}

/** Compares the fresh diagnosis with the stored snapshot; null when there is nothing to compare against. */
export function compareDxSnapshot(prev: DxSnapshot | null | undefined, d: Diagnosis, a: Assessment): DxDelta | null {
  if (!prev) return null;
  const after = snapshotOf(d, a);
  const before: Certainty = prev.certainty ?? 'low';
  const measurements = measurementsDone(a).filter((m) => !(prev.measurements ?? []).includes(m));
  const base = { before, after: after.certainty ?? 'low', metBefore: prev.met, metAfter: after.met, prevPrimaryId: (prev.primaryId as CauseId | null) ?? null, primaryId: d.primary?.id ?? null, measurements, missing: d.primary?.missing ?? [] };
  if (prev.primaryId != null && after.primaryId != null && prev.primaryId !== after.primaryId) return { kind: 'changed', ...base };
  if (RANK[base.after] > RANK[before] || after.met > prev.met) return { kind: 'raised', ...base };
  return { kind: 'unchanged', ...base };
}

/** Certainty as a fraction of the primary diagnosis's criteria: met / (met + missing); 0 when nothing is evaluated. */
export function certaintyProgress(d: Diagnosis): { met: number; total: number; fraction: number } {
  const met = d.primary?.met.length ?? 0;
  const total = met + (d.primary?.missing.length ?? 0);
  return { met, total, fraction: total ? met / total : 0 };
}

export interface BestPath { curability: Curability; whoKey: string; whenKey: string; armKey: string; arm: ReturnType<typeof programArm> }

/** Referral urgency line per triage tier (same keys the profile recommendations use). */
export const REFERRAL_BY_TIER: Record<number, string> = { 0: 'rec.urgentCare', 1: 'rec.ent24h', 2: 'rec.ent2w', 3: 'rec.entRoutine', 4: 'rec.audiology', 5: 'rec.audiologyOnce' };

/**
 * "En iyi yol": curability and confirming clinician of the primary cause, the referral urgency from triage, and the
 * programme arm. Differentials still open with a less-than-high certainty never fall below a routine ENT visit.
 */
export function bestPath(d: Diagnosis, profile: Profile): BestPath {
  const cause = CAUSES[d.primary?.id ?? 'central'];
  let whenKey = REFERRAL_BY_TIER[d.triageTier] ?? 'rec.audiologyOnce';
  if (d.differentials.length && d.primary?.certainty !== 'high' && d.triageTier > 3) whenKey = 'rec.entRoutine';
  // The RI result is not on the profile; the sound-first / CBT-first recommendation carries it.
  const ri = profile.recommendations.some((r) => r.key === 'rec.cbtFirst') ? false : profile.recommendations.some((r) => r.key === 'rec.soundFirst') ? true : undefined;
  const arm = programArm(profile, ri);
  // Round 3 (ENT): who to see follows the most urgent triage reason (same as the consultation and Home), else the cause.
  const ref = topReferral(profile.triageReasons);
  return { curability: cause.curability, whoKey: ref?.who ?? cause.who, whenKey, armKey: `setup.overview.arm.${arm}`, arm };
}
