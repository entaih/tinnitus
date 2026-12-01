/**
 * "Tinnitus Doktoru" consultation (v1.1): a short, doctor-style interview (8 taps) that is enough for the existing
 * engine to estimate the likely cause and to propose a personal treatment right away.
 *
 * The answers are written into the same data model the long assessment uses (RedFlags, CaseHistory, causeAnswers),
 * plus `Assessment.quick` (impact 1–4, a one-item mood screen, onset within the last month) which stands in for the THI
 * until the user takes it. Nothing here is a diagnosis: the result is a preliminary estimate; the referral line names
 * who confirms it.
 */
import type { Assessment, CaseHistory, Character, Onset, Profile, RedFlags, Side } from './types';
import { buildProfile, computeTriage, earInfectionActive, quickRecent, toHlEstimate } from './engine';
import { diagnose, type Diagnosis } from './diagnosis';
import { CAUSES, type CauseId } from './causes';
import { REFERRAL, topReferral } from './journey';

// ---------------------------------------------------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------------------------------------------------

export type ConsultStepId = 'safety' | 'side' | 'onset' | 'sound' | 'ear' | 'body' | 'impact' | 'mood';

export interface ConsultStep { id: ConsultStepId; multi: boolean; options: string[]; /** multi-select option that answers "none of these" in one tap */ none?: string }

/** Round 1 (ENT): pulsatile moved here from the sound question (a pulsing roar was answered as "roaring"); self-harm moved to the mood question. */
/** Round 2 (ENT): ear discharge split into a recent infection and a chronic/foul discharge (different clinician and deadline). */
export const SAFETY_OPTIONS = ['earInfection', 'suddenHL', 'vertigo', 'neuro', 'pulsatile', 'chronicDischarge', 'trauma'] as const;
/** Ear clues (round 1: hearing-aid use, blocked after a cold/flight and autophony replace "tested before" and "stress"). */
/** Round 3 (ENT): hearing loss asked per side — a worse ear is an asymmetry to work up (ENT + audiology). */
export const EAR_OPTIONS = ['hearingOneSide', 'hearingBoth', 'hearingAid', 'fullness', 'blockedAfterCold', 'autophony', 'noise'] as const;
/** Body clues (round 1: jaw and neck asked apart; sound sensitivity only when it makes the user avoid places or plug the ears). */
export const BODY_OPTIONS = ['vertigoAttacks', 'jawMoves', 'jawPain', 'neckPain', 'soundAvoid', 'sleep', 'meds', 'age60'] as const;

export const CONSULT_STEPS: ConsultStep[] = [
  { id: 'safety', multi: true, options: [...SAFETY_OPTIONS, 'none'], none: 'none' },
  { id: 'side', multi: false, options: ['left', 'right', 'both', 'head'] },
  // Round 1 (ENT): the first month is split out — a new one-sided tinnitus with fullness/hearing drop is a possible sudden hearing loss.
  { id: 'onset', multi: false, options: ['lt1m', '1to3m', '3to12m', 'gt1y'] },
  { id: 'sound', multi: false, options: ['tonal', 'hissing', 'buzzing', 'roaring', 'clicking'] },
  { id: 'ear', multi: true, options: [...EAR_OPTIONS, 'none'], none: 'none' },
  { id: 'body', multi: true, options: [...BODY_OPTIONS, 'none'], none: 'none' },
  { id: 'impact', multi: false, options: ['1', '2', '3', '4'] },
  { id: 'mood', multi: false, options: ['no', 'yes', 'selfHarm'] },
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
  return ['neuro', 'vertigo', 'suddenHL'].some((v) => has(a, 'safety', v));
}

export interface ConsultRecord {
  redFlags: RedFlags;
  /** absent when the interview stopped on an emergency answer (the history was not asked) */
  history?: CaseHistory;
  causeAnswers: Record<string, boolean>;
  quick: NonNullable<Assessment['quick']>;
}

/** Maps the answers onto the shared data model. */
export function consultToRecord(a: ConsultAnswers, now = new Date()): ConsultRecord {
  const sideRaw = one(a, 'side');
  const side: Side = sideRaw === 'left' || sideRaw === 'right' || sideRaw === 'head' ? sideRaw : 'both';
  const onsetRaw = one(a, 'onset');
  const onset: Onset = onsetRaw === 'lt1m' || onsetRaw === '1to3m' ? 'lt3m' : onsetRaw === '3to12m' ? '3to12m' : '1to5y';
  const soundRaw = one(a, 'sound');
  const pulsatile = has(a, 'safety', 'pulsatile');
  const character: Character = soundRaw === 'tonal' || soundRaw === 'hissing' || soundRaw === 'buzzing' || soundRaw === 'roaring' || soundRaw === 'clicking' ? soundRaw : 'tonal';
  const e = (v: string) => has(a, 'ear', v);
  const b = (v: string) => has(a, 'body', v);
  const unilateral = side === 'left' || side === 'right';
  const moodRaw = one(a, 'mood');
  const redFlags: RedFlags = {
    suddenHearingLoss: has(a, 'safety', 'suddenHL'),
    unilateralSymptoms: unilateral,
    pulsatile,
    vertigo: has(a, 'safety', 'vertigo'),
    neuroSigns: has(a, 'safety', 'neuro'),
    otorrhoeaOrPain: has(a, 'safety', 'earInfection') || has(a, 'safety', 'chronicDischarge'),
    headTrauma: has(a, 'safety', 'trauma'),
    earInfection: has(a, 'safety', 'earInfection'),
    ...(has(a, 'safety', 'earInfection') ? { earInfectionAt: now.toISOString() } : {}),
    chronicDischarge: has(a, 'safety', 'chronicDischarge'),
    recentTrauma: has(a, 'safety', 'trauma') && onsetRaw === 'lt1m',
    selfHarm: moodRaw === 'selfHarm',
    pulsatileNewUnilateral: pulsatile && unilateral && onset === 'lt3m',
    menierePattern: b('vertigoAttacks') && (e('fullness') || e('hearingOneSide') || e('hearingBoth')),
  };
  const history: CaseHistory | undefined = !a.side?.length ? undefined : {
    side, onset, pattern: pulsatile ? 'pulsatile' : 'constant', character,
    noiseExposure: e('noise'), hearingDifficulty: e('hearingOneSide') || e('hearingBoth') || e('hearingAid'), soundSensitivity: b('soundAvoid'),
    somaticModulation: b('jawMoves'), neckOrJawPain: b('jawPain') || b('neckPain'), ototoxicMeds: b('meds'), earFullness: e('fullness'),
    // Round 2 (ENT): "tested before" is not asked — unknown (undefined), not "never tested", unless they wear an aid.
    sleepProblem: b('sleep'), stressWorsens: false, ...(e('hearingAid') ? { priorAudiometry: true } : {}), hearingAidUser: e('hearingAid'),
  };
  // Every key the consultation decides is written (true or false) so a newer consultation overrides an older answer.
  const causeAnswers: Record<string, boolean> = {
    ageOver60: b('age60'), vertigoEpisodes: b('vertigoAttacks'), jawPainClick: b('jawPain'), neckPainTrauma: b('neckPain'),
    clicking: soundRaw === 'clicking', loudEventOnset: e('noise') && onset === 'lt3m', blockedAfterCold: e('blockedAfterCold'), autophony: e('autophony'), reportedAsymmetry: e('hearingOneSide'),
  };
  const impactN = Number(one(a, 'impact'));
  const severity = (impactN >= 1 && impactN <= 4 ? impactN : 2) as 1 | 2 | 3 | 4;
  return { redFlags, history, causeAnswers, quick: { date: now.toISOString(), severity, mood: !!moodRaw && moodRaw !== 'no', recent: onsetRaw === 'lt1m' } };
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

/**
 * Round 3 (audiologist): screened hearing near the tinnitus pitch (nearest screening frequency, the tinnitus ear —
 * the worse ear when both/head). Removing sound from a region the user cannot hear does little.
 */
export function hearingAtPitch(a: Assessment, hz: number): { reduced: boolean } | null {
  const th = a.hearing?.thresholds;
  if (!th?.length || a.hearing?.reliability === 'low') return null;
  const freqs = Array.from(new Set(th.map((t) => t.freq)));
  const target = Math.min(hz, 8000);
  const nearest = freqs.reduce((best, f) => (Math.abs(Math.log2(f / target)) < Math.abs(Math.log2(best / target)) ? f : best), freqs[0]);
  const side = a.history?.side;
  const ears = side === 'left' || side === 'right' ? [side] : ['left', 'right'];
  const pts = th.filter((t) => t.freq === nearest && ears.includes(t.ear));
  if (!pts.length) return null;
  return { reduced: pts.some((p) => p.notHeard || toHlEstimate(p.levelDb) > 30) };
}

/**
 * Sound prescription (round 1, audiologist): notched sound only for a TONAL tinnitus with a high-confidence pitch ≤ 8 kHz
 * and no hearing loss / hearing aid (a notch in a region the user cannot hear does little); hissing or a less certain
 * pitch gets enrichment tuned to the pitch; hearing-aid users are pointed to their device's sound generator.
 */
export function soundRx(a: Assessment, profile: Profile): SoundRx {
  const h = a.history;
  const pitch = a.psycho?.pitchHz;
  const pulsatile = h?.pattern === 'pulsatile' || !!a.redFlags?.pulsatile;
  if (pulsatile || h?.character === 'clicking') return { preset: 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.mask' };
  if (profile.drivers.includes('hyperacusis')) return { preset: 'hyperacusis', needsPitch: false, whyKey: 'consult.sound.why.hyper' };
  if (h?.hearingAidUser) return { preset: 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.aid' };
  const pitched = h?.character === 'tonal' || h?.character === 'hissing';
  if (!pitched) return { preset: 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.enrichment' };
  const notchCandidate = h?.character === 'tonal' && !profile.drivers.includes('hearingLoss') && !a.redFlags?.suddenHearingLoss;
  if (pitch == null) return { preset: notchCandidate ? 'notched' : 'enrichment', needsPitch: true, whyKey: 'consult.sound.why.findPitch' };
  if (pitch > TONAL_MAX_HZ) return { preset: 'enrichment', needsPitch: false, pitchHz: Math.round(pitch), whyKey: 'consult.sound.why.tooHigh' };
  if (notchCandidate && a.psycho?.pitchConfidence === 'high' && hearingAtPitch(a, pitch)?.reduced) return { preset: 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.hearingAtPitch', pitchHz: Math.round(pitch) };
  // Round 5 (audiologist): no screen (or an unreliable one) → tuned enrichment; the hearing screen can unlock notched sound.
  if (notchCandidate && a.psycho?.pitchConfidence === 'high' && hearingAtPitch(a, pitch)?.reduced !== false) return { preset: 'enrichment', needsPitch: false, pitchHz: Math.round(pitch), whyKey: 'consult.sound.why.needsScreen' };
  if (notchCandidate && a.psycho?.pitchConfidence === 'high') return { preset: 'notched', needsPitch: false, pitchHz: Math.round(pitch), whyKey: 'consult.sound.why.notched' };
  const tuned = a.psycho?.pitchConfidence !== 'low';
  return { preset: 'enrichment', needsPitch: false, ...(tuned ? { pitchHz: Math.round(pitch) } : {}), whyKey: tuned ? 'consult.sound.why.tuned' : 'consult.sound.why.enrichment' };
}

export interface RxItem {
  /** i18n key of the title; `bodyKey` the one-paragraph "what and why" (its first sentence is the instruction) */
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
  /** the user confirmed an examination for the hard red flags now present (round 4) */
  seen: boolean;
  sound: SoundRx;
  items: RxItem[];
  /** i18n key of the plain headline (consult.lay.*) */
  layKey: string;
}

const DOCTOR_WHEN: Record<string, string> = { now: 'consult.when.now', h24: 'consult.when.h24', w2: 'consult.when.w2', routine: 'consult.when.routine' };
/** Reasons that close in-app treatment until a clinician has seen the user (shared with the results/programme gate). */
export const HARD_BLOCK = ['triage.selfHarm', 'triage.neuro', 'triage.vertigo', 'triage.suddenHL', 'triage.possibleSSNHL', 'triage.recentTrauma'];
/** Causes whose own treatment text already sends the user to a hearing test (no separate hearing item). */
const HEARING_IN_CAUSE: CauseId[] = ['noiseCochlear', 'presbycusis', 'otosclerosis', 'retrocochlear', 'ssnhl'];

/** Round 9 (ENT): reasons for which an audiogram must come first — no headphone pitch test, no notch. */
export const AUDIOGRAM_FIRST = ['triage.acousticTrauma', 'triage.recentHearingDrop', 'triage.recentUnilateralHL', 'triage.possibleSSNHL', 'triage.suddenHL'];
/** Round 9 (ENT): headphone tests (pitch match, hearing screen) are not offered with an infected/discharging ear, an open
 *  audiogram-first reason or a paused programme. */
export function headphoneTestsAllowed(a: Assessment | null | undefined): boolean {
  if (!a) return true;
  const reasons = computeTriage(a).reasons;
  return !(earInfectionActive(a) || a.redFlags?.chronicDischarge || AUDIOGRAM_FIRST.some((r) => reasons.includes(r)) || programPaused(a));
}

/** Hard-block reasons in force (tier 0–1 reasons and the shared hard-block list). */
export const hardReasons = (reasons: string[]) => reasons.filter((r) => HARD_BLOCK.includes(r));
/** Round 6 (ENT): reasons that pause a running programme — hard blocks and 24-hour referrals (self-harm never pauses coping tools). */
export const pauseReasons = (reasons: string[]) => reasons.filter((r) => r !== 'triage.selfHarm' && (HARD_BLOCK.includes(r) || REFERRAL[r]?.when === 'h24'));
/** True while a red flag that needs a doctor first is still open (not covered by an "examined" confirmation). */
export function programPaused(a: Assessment | null | undefined): boolean {
  if (!a) return false;
  return pauseReasons(residualReasons(a, computeTriage(a).reasons)).length > 0;
}
/** Reasons not covered by the user's "examined" confirmation (all reasons when there is none). */
export function residualReasons(a: Assessment | null | undefined, reasons: string[]): string[] {
  const seenFor = a?.quick?.clinicianSeenAt ? a.quick.clinicianSeenFor ?? [] : [];
  return reasons.filter((r) => !seenFor.includes(r));
}

/** True when the user confirmed an examination for every hard-block reason now present (never for self-harm). */
export function clinicianSeenCovers(a: Assessment | null | undefined, reasons: string[]): boolean {
  const seenFor = a?.quick?.clinicianSeenAt ? a.quick.clinicianSeenFor ?? [] : null;
  if (!seenFor || reasons.includes('triage.selfHarm')) return false;
  const hard = pauseReasons(reasons);
  return hard.length > 0 && hard.every((r) => seenFor.includes(r));
}

/** The doctor's plan: likely cause, who confirms it and how soon, and the treatment items in the order to do them. */
export function consultPlan(a: Assessment): ConsultPlan {
  const profile = buildProfile(a);
  const dx = diagnose(a);
  const tri = computeTriage(a);
  // Round 2 (ENT): a pulsatile tinnitus is always discussed as vascular until imaging says otherwise.
  const causeId = (a.redFlags?.pulsatile ? 'vascular' : dx.primary?.id ?? 'central') as CauseId;
  // Round 5 (ENT): after an examination, the referral line follows what is still open.
  const ref = topReferral(residualReasons(a, tri.reasons));
  // Round 4 (ENT): after the user confirms a clinician examined them, a hard block becomes an acknowledgement (never for self-harm).
  const seen = clinicianSeenCovers(a, tri.reasons);
  const blocked = (!seen && (tri.tier <= 1 || tri.reasons.some((r) => HARD_BLOCK.includes(r)))) || pauseReasons(residualReasons(a, tri.reasons)).length > 0;
  // Round 4 (ENT): no headphones (pitch test, hearing screen) in an infected or discharging ear — speaker sound only.
  const earDisease = earInfectionActive(a) || !!a.redFlags?.chronicDischarge;
  const sound0 = soundRx(a, profile);
  const acoustic = AUDIOGRAM_FIRST.some((r) => tri.reasons.includes(r));
  const sound: SoundRx = acoustic && !earDisease ? { ...sound0, preset: sound0.preset === 'notched' ? 'enrichment' : sound0.preset, needsPitch: false, whyKey: sound0.preset === 'hyperacusis' ? sound0.whyKey : 'consult.sound.why.enrichment' } : earDisease ? { preset: sound0.preset === 'hyperacusis' ? 'hyperacusis' : 'enrichment', needsPitch: false, whyKey: 'consult.sound.why.speaker' } : sound0;
  const items: RxItem[] = [];
  const d = profile.drivers;
  const certainty = dx.primary?.certainty ?? 'low';
  /** Round 5 (ENT): a new hearing drop is not headlined as the reassuring "central" picture. */
  const newHearingDrop = tri.reasons.includes('triage.recentHearingDrop') || tri.reasons.includes('triage.recentUnilateralHL');

  if (tri.reasons.includes('triage.selfHarm')) items.push({ titleKey: 'consult.rx.crisis.title', bodyKey: 'consult.rx.crisis.body', action: 'crisis' });
  // 1. Who confirms the cause (always one line; urgent ones first).
  // Round 4 (ENT): a routine audiology referral must not contradict a cause whose text sends the user to ENT.
  const causeWho = CAUSES[causeId].who;
  const who = ref && !(ref.when === 'routine' && causeWho !== 'who.audiology') ? ref.who : ref ? 'who.entAudiology' : causeWho;
  const whenKey = ref ? DOCTOR_WHEN[ref.when] : 'consult.when.routine';
  items.push({ titleKey: 'consult.rx.doctor.title', bodyKey: 'consult.rx.doctor.body', params: { who: `@${who}`, when: `@${whenKey}` } });
  const ssnhl = tri.reasons.includes('triage.suddenHL') || tri.reasons.includes('triage.possibleSSNHL');
  // Round 1 (ENT): the time window of a sudden hearing loss is the one message that must reach a blocked user.
  if (blocked) {
    // Round 2 (ENT): an emergency stop says exactly what to do now.
    if (tri.reasons.includes('triage.neuro')) items.unshift({ titleKey: 'consult.rx.emergency.title', bodyKey: 'consult.rx.emergency.neuro' });
    else if (tri.reasons.includes('triage.vertigo')) items.unshift({ titleKey: 'consult.rx.emergency.title', bodyKey: 'consult.rx.emergency.vertigo' });
    if (ssnhl) items.push({ titleKey: 'consult.rx.cause.title', bodyKey: 'consult.rx.cause.ssnhl' });
    if (tri.reasons.includes('triage.recentTrauma')) items.push({ titleKey: 'consult.rx.cause.title', bodyKey: 'consult.rx.cause.traumaRecent' });
    if (earInfectionActive(a)) items.push({ titleKey: 'consult.rx.cause.title', bodyKey: 'consult.rx.cause.earInfection' });
    return { dx, profile, causeId: ssnhl ? 'ssnhl' : causeId, certainty, referral: ref, blocked, seen, sound, items, layKey: tri.reasons.includes('triage.neuro') || tri.reasons.includes('triage.vertigo') ? 'consult.lay.emergency' : earInfectionActive(a) ? 'consult.lay.earInfection' : `consult.lay.${ssnhl ? 'ssnhl' : causeId}` };
  }

  // 2. Cause-specific treatment. Round 2 (ENT): the reassuring "central" text only when nothing is still to be excluded.
  const causeBody = earInfectionActive(a) ? 'consult.rx.cause.earInfection' : causeId !== 'central' ? `consult.rx.cause.${causeId}`
    : dx.differentials.length || tri.tier <= 3 || a.history?.earFullness || a.causeAnswers?.blockedAfterCold || a.causeAnswers?.autophony ? 'consult.rx.cause.centralCheck'
      : d.includes('hearingLoss') ? 'consult.rx.cause.centralHearing' : 'consult.rx.cause.central';
  items.push({ titleKey: 'consult.rx.cause.title', bodyKey: causeBody });
  // 3. Hearing first when hearing is down (hearing aids are the guideline treatment, before any sound therapy).
  const hearingItem: RxItem = { titleKey: d.includes('hearingLoss') && !a.history?.hearingAidUser ? 'consult.rx.hearing.titleAid' : 'consult.rx.hearing.title', bodyKey: a.history?.hearingAidUser ? 'consult.rx.hearing.aid' : 'consult.rx.hearing.body', action: 'hearing', minutes: 10 };
  const oneSided = a.history?.side === 'left' || a.history?.side === 'right';
  const needsHearing = !earDisease && !HEARING_IN_CAUSE.includes(causeId) && (d.includes('hearingLoss') || oneSided || a.history?.onset !== 'lt3m');
  if (needsHearing && d.includes('hearingLoss')) items.push(hearingItem);
  // 4. Sound therapy, tuned to the user's own tinnitus when it has a pitch.
  if (sound.needsPitch) {
    items.push({ titleKey: 'consult.rx.pitch.title', bodyKey: 'consult.rx.pitch.body', action: 'pitch', minutes: 3 });
    items.push({ titleKey: sound.preset === 'notched' ? 'consult.rx.notched.title' : 'consult.rx.enrichment.title', bodyKey: 'consult.rx.notched.pending', minutes: 60 });
  } else if (sound.preset === 'notched') {
    items.push({ titleKey: 'consult.rx.notched.title', bodyKey: 'consult.rx.notched.body', params: { hz: sound.pitchHz ?? 0 }, action: 'sound', minutes: 120 });
  } else if (sound.preset === 'hyperacusis') {
    items.push({ titleKey: 'consult.rx.hyper.title', bodyKey: 'consult.rx.hyper.body', action: 'sound', minutes: 60 });
  } else if (sound.preset === 'enrichment') {
    const body = sound.whyKey === 'consult.sound.why.speaker' ? 'consult.rx.enrichment.speaker'
      : sound.whyKey === 'consult.sound.why.aid' ? 'consult.rx.enrichment.aid'
      : sound.whyKey === 'consult.sound.why.hearingAtPitch' ? 'consult.rx.enrichment.hearingAtPitch'
      : sound.whyKey === 'consult.sound.why.needsScreen' ? 'consult.rx.enrichment.needsScreen'
      : sound.whyKey === 'consult.sound.why.tooHigh' ? 'consult.rx.enrichment.tooHigh'
        : sound.pitchHz ? 'consult.rx.enrichment.tuned' : 'consult.rx.enrichment.body';
    items.push({ titleKey: 'consult.rx.enrichment.title', bodyKey: body, params: { hz: sound.pitchHz ?? 0 }, action: 'sound', minutes: 60 });
  }
  // 5. Driver-specific add-ons.
  if ((needsHearing || sound.whyKey === 'consult.sound.why.needsScreen') && !d.includes('hearingLoss')) items.push(sound.whyKey === 'consult.sound.why.needsScreen' ? { ...hearingItem, bodyKey: 'consult.rx.hearing.unlockNotch' } : hearingItem);
  if (d.includes('somatic')) items.push({ titleKey: 'consult.rx.somatic.title', bodyKey: 'consult.rx.somatic.body', minutes: 10 });
  if (d.includes('insomnia')) items.push({ titleKey: 'consult.rx.sleep.title', bodyKey: 'consult.rx.sleep.body', minutes: 10 });
  if (a.quick?.mood) items.push({ titleKey: 'consult.rx.mood.title', bodyKey: 'consult.rx.mood.body', action: 'mood', minutes: 1 });
  // 6. The brain side: CBT is the treatment with the strongest evidence for the distress tinnitus causes.
  const sev = a.quick?.severity ?? 2;
  items.push({ titleKey: 'consult.rx.cbt.title', bodyKey: sev >= 3 ? 'consult.rx.cbt.bodyStrong' : 'consult.rx.cbt.body', minutes: sev >= 3 ? 15 : 10 });
  return { dx, profile, causeId, certainty, referral: ref, blocked, seen, sound, items, layKey: earInfectionActive(a) ? 'consult.lay.earInfection' : causeId === 'central' && newHearingDrop ? 'consult.lay.newHearingDrop' : `consult.lay.${causeId}` };
}

/** Programme sound preference derived from the plan (single source of truth for consultation, programme and player). */
export function programSoundOf(plan: ConsultPlan): 'notched' | 'enrichment' {
  return plan.sound.preset === 'notched' && !plan.sound.needsPitch ? 'notched' : 'enrichment';
}
