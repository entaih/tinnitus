/**
 * "Tinnitus Doktoru" consultation (v1.1): a short, doctor-style interview (7 taps) that is enough for the existing
 * engine to estimate the likely cause and to prescribe a personal treatment right away.
 *
 * The answers are written into the same data model the long assessment uses (RedFlags, CaseHistory, causeAnswers),
 * plus `Assessment.quick` (impact 1–4 and a one-item mood screen) which stands in for the THI until the user takes it.
 * Nothing here is a diagnosis: the result is a preliminary estimate; the referral line names who confirms it.
 */
import type { Assessment, CaseHistory, Character, Onset, Profile, RedFlags, Side } from './types';
import { buildProfile, computeTriage } from './engine';
import { diagnose, type Diagnosis } from './diagnosis';
import { CAUSES, type CauseId } from './causes';
import { topReferral } from './journey';

// ---------------------------------------------------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------------------------------------------------

export type ConsultStepId = 'safety' | 'side' | 'onset' | 'sound' | 'clues' | 'impact' | 'mood';

export interface ConsultStep { id: ConsultStepId; multi: boolean; options: string[]; /** multi-select option that clears the others */ none?: string }

export const SAFETY_OPTIONS = ['suddenHL', 'vertigo', 'neuro', 'otorrhoea', 'trauma', 'selfHarm'] as const;
export const CLUE_OPTIONS = ['noise', 'hearing', 'fullness', 'vertigoAttacks', 'jawNeckMoves', 'jawNeckPain', 'soundSensitive', 'sleep', 'stress', 'meds', 'age60', 'testedBefore'] as const;

export const CONSULT_STEPS: ConsultStep[] = [
  { id: 'safety', multi: true, options: [...SAFETY_OPTIONS, 'none'], none: 'none' },
  { id: 'side', multi: false, options: ['left', 'right', 'both', 'head'] },
  { id: 'onset', multi: false, options: ['lt3m', '3to12m', '1to5y', 'gt5y'] },
  { id: 'sound', multi: false, options: ['tonal', 'hissing', 'buzzing', 'roaring', 'pulsatile', 'clicking'] },
  { id: 'clues', multi: true, options: [...CLUE_OPTIONS, 'none'], none: 'none' },
  { id: 'impact', multi: false, options: ['1', '2', '3', '4'] },
  { id: 'mood', multi: false, options: ['no', 'yes'] },
];

export type ConsultAnswers = Partial<Record<ConsultStepId, string[]>>;

const one = (a: ConsultAnswers, id: ConsultStepId) => a[id]?.[0];
const has = (a: ConsultAnswers, id: ConsultStepId, v: string) => !!a[id]?.includes(v);

export const consultComplete = (a: ConsultAnswers) => CONSULT_STEPS.every((s) => (a[s.id]?.length ?? 0) > 0);

/** Steps the doctor still asks. An emergency answer on the first screen ends the interview (straight to the referral). */
export function consultSteps(a: ConsultAnswers): ConsultStep[] {
  if (emergencyAnswer(a)) return CONSULT_STEPS.slice(0, 1);
  return CONSULT_STEPS;
}

/** Answers that mean "see a doctor today / within 24 h": the interview stops there. */
export function emergencyAnswer(a: ConsultAnswers): boolean {
  return ['selfHarm', 'neuro', 'vertigo', 'suddenHL'].some((v) => has(a, 'safety', v));
}

export interface ConsultRecord {
  redFlags: RedFlags;
  /** absent when the interview stopped on an emergency answer (the history was not asked) */
  history?: CaseHistory;
  causeAnswers: Record<string, boolean>;
  quick: NonNullable<Assessment['quick']>;
}

/** Maps the seven answers onto the shared data model. */
export function consultToRecord(a: ConsultAnswers, now = new Date()): ConsultRecord {
  const sideRaw = one(a, 'side');
  const side: Side = sideRaw === 'left' || sideRaw === 'right' || sideRaw === 'head' ? sideRaw : 'both';
  const onsetRaw = one(a, 'onset');
  const onset: Onset = onsetRaw === 'lt3m' || onsetRaw === '3to12m' || onsetRaw === 'gt5y' ? onsetRaw : '1to5y';
  const soundRaw = one(a, 'sound');
  const pulsatile = soundRaw === 'pulsatile';
  const character: Character = soundRaw === 'tonal' || soundRaw === 'hissing' || soundRaw === 'buzzing' || soundRaw === 'roaring' || soundRaw === 'clicking' ? soundRaw : pulsatile ? 'roaring' : 'tonal';
  const c = (v: string) => has(a, 'clues', v);
  const unilateral = side === 'left' || side === 'right';
  const redFlags: RedFlags = {
    suddenHearingLoss: has(a, 'safety', 'suddenHL'),
    unilateralSymptoms: unilateral,
    pulsatile,
    vertigo: has(a, 'safety', 'vertigo'),
    neuroSigns: has(a, 'safety', 'neuro'),
    otorrhoeaOrPain: has(a, 'safety', 'otorrhoea'),
    headTrauma: has(a, 'safety', 'trauma'),
    selfHarm: has(a, 'safety', 'selfHarm'),
    ...(pulsatile && unilateral && onset === 'lt3m' ? { pulsatileNewUnilateral: true } : {}),
    ...(c('vertigoAttacks') && (c('fullness') || c('hearing')) ? { menierePattern: true } : {}),
  };
  const history: CaseHistory | undefined = !a.side?.length ? undefined : {
    side, onset, pattern: pulsatile ? 'pulsatile' : 'constant', character,
    noiseExposure: c('noise'), hearingDifficulty: c('hearing'), soundSensitivity: c('soundSensitive'),
    somaticModulation: c('jawNeckMoves'), neckOrJawPain: c('jawNeckPain'), ototoxicMeds: c('meds'), earFullness: c('fullness'),
    sleepProblem: c('sleep'), stressWorsens: c('stress'), priorAudiometry: c('testedBefore'),
  };
  // Every key the consultation decides is written (true or false) so a newer consultation overrides an older answer.
  const causeAnswers: Record<string, boolean> = {
    ageOver60: c('age60'), vertigoEpisodes: c('vertigoAttacks'), jawPainClick: c('jawNeckPain'), neckPainTrauma: c('jawNeckPain'),
    clicking: soundRaw === 'clicking', loudEventOnset: c('noise') && onset === 'lt3m',
  };
  const impactN = Number(one(a, 'impact'));
  const severity = (impactN >= 1 && impactN <= 4 ? impactN : 2) as 1 | 2 | 3 | 4;
  return { redFlags, history, causeAnswers, quick: { date: now.toISOString(), severity, mood: one(a, 'mood') === 'yes' } };
}

// ---------------------------------------------------------------------------------------------------------------------
// Treatment
// ---------------------------------------------------------------------------------------------------------------------

/** Sound prescription: which player preset fits, and whether a pitch match must come first. */
export interface SoundRx {
  preset: 'notched' | 'enrichment' | 'hyperacusis' | 'sleep' | null;
  /** a tonal/hissing tinnitus without a pitch match: find the frequency first */
  needsPitch: boolean;
  pitchHz?: number;
  /** i18n key of the one-line reason */
  whyKey: string;
}

const TONAL_MAX_HZ = 8000;

export function soundRx(a: Assessment, profile: Profile): SoundRx {
  const h = a.history;
  const pitch = a.psycho?.pitchHz;
  const pulsatile = h?.pattern === 'pulsatile' || !!a.redFlags?.pulsatile;
  if (pulsatile || h?.character === 'clicking') return { preset: 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.mask' };
  if (profile.drivers.includes('hyperacusis')) return { preset: 'hyperacusis', needsPitch: false, whyKey: 'consult.sound.why.hyper' };
  const tonal = h?.character === 'tonal' || h?.character === 'hissing';
  if (tonal) {
    if (pitch == null) return { preset: 'notched', needsPitch: true, whyKey: 'consult.sound.why.findPitch' };
    if (a.psycho?.pitchConfidence === 'low') return { preset: 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.enrichment' };
    if (pitch <= TONAL_MAX_HZ) return { preset: 'notched', needsPitch: false, pitchHz: Math.round(pitch), whyKey: 'consult.sound.why.notched' };
    return { preset: 'enrichment', needsPitch: false, pitchHz: Math.round(pitch), whyKey: 'consult.sound.why.tooHigh' };
  }
  return { preset: 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.enrichment' };
}

export interface RxItem {
  /** i18n key of the title; `bodyKey` the one-paragraph "what and why" */
  titleKey: string;
  bodyKey: string;
  params?: Record<string, string | number>;
  /** what the in-app button does */
  action?: 'pitch' | 'sound' | 'crisis' | 'hearing' | 'mood';
  /** daily minutes the item asks for (shown as a chip) */
  minutes?: number;
}

export interface ConsultPlan {
  dx: Diagnosis;
  profile: Profile;
  causeId: CauseId;
  /** 'high' | 'moderate' | 'low' */
  certainty: string;
  /** most urgent referral (null = self-care only) */
  referral: { who: string; when: 'now' | 'h24' | 'w2' | 'routine' } | null;
  /** programme cannot start until a clinician has seen the user */
  blocked: boolean;
  sound: SoundRx;
  items: RxItem[];
}

const DOCTOR_WHEN: Record<string, string> = { now: 'consult.when.now', h24: 'consult.when.h24', w2: 'consult.when.w2', routine: 'consult.when.routine' };
const HARD_BLOCK = ['triage.selfHarm', 'triage.neuro', 'triage.vertigo', 'triage.suddenHL'];

/** The doctor's plan: likely cause, who confirms it and how soon, and the treatment items in the order to do them. */
export function consultPlan(a: Assessment): ConsultPlan {
  const profile = buildProfile(a);
  const dx = diagnose(a);
  const tri = computeTriage(a);
  const causeId = (dx.primary?.id ?? 'central') as CauseId;
  const ref = topReferral(tri.reasons);
  const blocked = tri.tier <= 1 || tri.reasons.some((r) => HARD_BLOCK.includes(r));
  const sound = soundRx(a, profile);
  const items: RxItem[] = [];
  const d = profile.drivers;

  if (tri.reasons.includes('triage.selfHarm')) items.push({ titleKey: 'consult.rx.crisis.title', bodyKey: 'consult.rx.crisis.body', action: 'crisis' });
  // 1. Who confirms the cause (always one line; urgent ones first).
  const who = ref?.who ?? CAUSES[causeId].who;
  const whenKey = ref ? DOCTOR_WHEN[ref.when] : 'consult.when.routine';
  items.push({ titleKey: 'consult.rx.doctor.title', bodyKey: 'consult.rx.doctor.body', params: { who: `@${who}`, when: `@${whenKey}` } });
  if (blocked) return { dx, profile, causeId, certainty: dx.primary?.certainty ?? 'low', referral: ref, blocked, sound, items };

  // 2. Cause-specific treatment.
  items.push({ titleKey: 'consult.rx.cause.title', bodyKey: `consult.rx.cause.${causeId}` });
  // 3. Sound therapy, tuned to the user's own tinnitus when it is tonal.
  if (sound.needsPitch) items.push({ titleKey: 'consult.rx.pitch.title', bodyKey: 'consult.rx.pitch.body', action: 'pitch', minutes: 3 });
  if (sound.preset === 'notched' && !sound.needsPitch) items.push({ titleKey: 'consult.rx.notched.title', bodyKey: 'consult.rx.notched.body', params: { hz: sound.pitchHz ?? 0 }, action: 'sound', minutes: 60 });
  else if (sound.preset === 'notched') items.push({ titleKey: 'consult.rx.notched.title', bodyKey: 'consult.rx.notched.pending', minutes: 60 });
  else if (sound.preset === 'hyperacusis') items.push({ titleKey: 'consult.rx.hyper.title', bodyKey: 'consult.rx.hyper.body', action: 'sound', minutes: 20 });
  else if (sound.preset === 'enrichment') items.push({ titleKey: 'consult.rx.enrichment.title', bodyKey: sound.pitchHz ? 'consult.rx.enrichment.tuned' : 'consult.rx.enrichment.body', params: { hz: sound.pitchHz ?? 0 }, action: 'sound', minutes: 60 });
  // 4. Driver-specific add-ons.
  if (d.includes('hearingLoss')) items.push({ titleKey: 'consult.rx.hearing.title', bodyKey: 'consult.rx.hearing.body', action: 'hearing', minutes: 4 });
  if (d.includes('somatic')) items.push({ titleKey: 'consult.rx.somatic.title', bodyKey: 'consult.rx.somatic.body', minutes: 10 });
  if (d.includes('insomnia')) items.push({ titleKey: 'consult.rx.sleep.title', bodyKey: 'consult.rx.sleep.body', minutes: 10 });
  if (a.quick?.mood) items.push({ titleKey: 'consult.rx.mood.title', bodyKey: 'consult.rx.mood.body', action: 'mood', minutes: 1 });
  // 5. The brain side: CBT is the treatment with the strongest evidence for the distress tinnitus causes.
  const sev = a.quick?.severity ?? 2;
  items.push({ titleKey: 'consult.rx.cbt.title', bodyKey: sev >= 3 ? 'consult.rx.cbt.bodyStrong' : 'consult.rx.cbt.body', minutes: sev >= 3 ? 15 : 10 });
  return { dx, profile, causeId, certainty: dx.primary?.certainty ?? 'low', referral: ref, blocked, sound, items };
}
