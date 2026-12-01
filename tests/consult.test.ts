import test from 'node:test';
import assert from 'node:assert/strict';
import { CONSULT_STEPS, consultPlan, consultSteps, consultToRecord, emergencyAnswer, programPaused, programSoundOf, soundRx, type ConsultAnswers } from '../src/clinical/consult.ts';
import { buildProfile, computeTriage } from '../src/clinical/engine.ts';
import { diagnose } from '../src/clinical/diagnosis.ts';
import { generateProgram } from '../src/clinical/program.ts';
import type { Assessment } from '../src/clinical/types.ts';

const base: ConsultAnswers = { safety: ['none'], side: ['both'], onset: ['gt1y'], sound: ['tonal'], ear: ['none'], body: ['none'], impact: ['2'], mood: ['no'] };
const asAssessment = (ans: ConsultAnswers, extra: Partial<Assessment> = {}): Assessment => {
  const r = consultToRecord(ans, new Date('2026-11-29T10:00:00Z'));
  return { id: 'c', date: '2026-11-29', questionnaires: [], redFlags: r.redFlags, history: r.history, causeAnswers: r.causeAnswers, quick: r.quick, ...extra };
};
const pitch = (hz: number, conf: 'high' | 'medium' | 'low' = 'high') => ({ psycho: { date: '2026-11-29', pitchHz: hz, pitchConfidence: conf } });

test('C1 eight short questions; the consultation stops on an emergency answer (not on pulsatile)', () => {
  assert.equal(CONSULT_STEPS.length, 8);
  assert.equal(consultSteps({ safety: ['neuro'] }).length, 1);
  assert.ok(emergencyAnswer({ safety: ['suddenHL'] }));
  assert.ok(!emergencyAnswer({ safety: ['pulsatile'] }));
  assert.ok(!emergencyAnswer({ safety: ['otorrhoea'] }));
});

test('C2 noise + high ringing → noise-related cause, pitch first, then notched only with a high-confidence pitch', () => {
  const a = asAssessment({ ...base, ear: ['noise'] });
  const plan = consultPlan(a);
  assert.equal(plan.causeId, 'noiseCochlear');
  assert.equal(plan.blocked, false);
  assert.ok(plan.sound.needsPitch);
  assert.ok(plan.items.some((i) => i.action === 'pitch'));
  // round 5 (audiologist): without a hearing screen → tuned enrichment; with a reliable screen heard at the pitch → notched
  assert.equal(consultPlan({ ...a, ...pitch(6000) }).sound.whyKey, 'consult.sound.why.needsScreen');
  const okScreen: Assessment['hearing'] = { date: '2026-11-29', ambientOk: true, calibrated: false, mode: 'separate', reliability: 'ok', thresholds: [4000, 6000, 8000].flatMap((f) => [{ ear: 'left' as const, freq: f, levelDb: -60 }, { ear: 'right' as const, freq: f, levelDb: -60 }]) };
  const tuned = consultPlan({ ...a, ...pitch(6000), hearing: okScreen });
  assert.equal(tuned.sound.preset, 'notched');
  assert.equal(programSoundOf(tuned), 'notched');
  assert.equal(consultPlan({ ...a, ...pitch(6000, 'medium') }).sound.preset, 'enrichment', 'medium confidence → tuned enrichment');
  // the programme follows the consultation's prescription, from week 1
  const prog = generateProgram(buildProfile({ ...a, ...pitch(6000) }), { minutesPerDay: 15, style: 'cbt', pitchHz: 6000, tunedFromStart: true, soundPreset: 'notched' });
  assert.equal(prog.notchHz, 6000);
  assert.ok(prog.weeks[0].days.some((d) => d.tasks.some((x) => x.id === 'sound.notched')));
  const plain = generateProgram(buildProfile({ ...a, ...pitch(6000, 'medium') }), { minutesPerDay: 15, style: 'cbt', pitchHz: 6000, tunedFromStart: true, soundPreset: 'enrichment' });
  assert.equal(plain.notchHz, undefined);
});

test('C3 sound prescription: avoidance → graded exposure, pulsatile → masking, hissing/hearing loss/hearing aid → enrichment', () => {
  const hyper = asAssessment({ ...base, body: ['soundAvoid'] });
  assert.equal(soundRx(hyper, buildProfile(hyper)).preset, 'hyperacusis');
  const puls = asAssessment({ ...base, safety: ['pulsatile'] });
  assert.equal(soundRx(puls, buildProfile(puls)).preset, 'enrichment');
  const hiss = asAssessment({ ...base, sound: ['hissing'] }, pitch(5000));
  assert.equal(soundRx(hiss, buildProfile(hiss)).preset, 'enrichment');
  assert.equal(soundRx(hiss, buildProfile(hiss)).pitchHz, 5000, 'tuned to the pitch');
  const loss = asAssessment({ ...base, ear: ['hearingBoth'] }, pitch(4000));
  assert.equal(soundRx(loss, buildProfile(loss)).preset, 'enrichment');
  const aid = asAssessment({ ...base, ear: ['hearingAid'] });
  assert.equal(soundRx(aid, buildProfile(aid)).whyKey, 'consult.sound.why.aid');
  const high = asAssessment(base, pitch(11000));
  assert.equal(soundRx(high, buildProfile(high)).whyKey, 'consult.sound.why.tooHigh');
});

test('C4 emergencies block the programme; a sudden hearing loss still gets its time-window message', () => {
  const plan = consultPlan(asAssessment({ safety: ['suddenHL'] }));
  assert.ok(plan.blocked);
  assert.equal(plan.referral?.when, 'h24');
  assert.equal(plan.items[0].titleKey, 'consult.rx.doctor.title');
  assert.ok(plan.items.some((i) => i.bodyKey === 'consult.rx.cause.ssnhl'));
  const harm = consultPlan(asAssessment({ ...base, mood: ['selfHarm'] }));
  assert.ok(harm.blocked);
  assert.equal(harm.items[0].action, 'crisis');
});

test('C5 ENT: new one-sided tinnitus with fullness → possible sudden hearing loss (24 h), not a routine visit', () => {
  const a = asAssessment({ ...base, side: ['left'], onset: ['lt1m'], ear: ['fullness'] });
  assert.ok(computeTriage(a).reasons.includes('triage.possibleSSNHL'));
  const plan = consultPlan(a);
  assert.ok(plan.blocked);
  assert.equal(plan.referral?.when, 'h24');
  // the same picture after a year is not urgent
  const old = asAssessment({ ...base, side: ['left'], onset: ['gt1y'], ear: ['fullness'] });
  assert.ok(!computeTriage(old).reasons.includes('triage.possibleSSNHL'));
});

test('C6 ENT: pulsatile → ENT within 2 weeks; one-sided + hearing difficulty is not a "nerve" diagnosis without an audiogram', () => {
  const puls = consultPlan(asAssessment({ ...base, safety: ['pulsatile'] }));
  assert.equal(puls.referral?.when, 'w2');
  const uni = asAssessment({ ...base, side: ['right'], ear: ['hearingBoth'] });
  assert.notEqual(diagnose(uni).primary?.id, 'retrocochlear');
  assert.ok(diagnose(uni).differentials.some((x) => x.id === 'retrocochlear'));
});

test('C7 ENT: fullness + hearing difficulty without vertigo attacks is not Ménière; with attacks and no audiogram it is at most moderate', () => {
  const noAttacks = asAssessment({ ...base, ear: ['fullness', 'hearingBoth'] });
  assert.ok(!computeTriage(noAttacks).reasons.includes('triage.meniere'));
  const attacks = asAssessment({ ...base, sound: ['roaring'], side: ['left'], ear: ['fullness', 'hearingBoth'], body: ['vertigoAttacks'] });
  const d = diagnose(attacks);
  const m = [d.primary, ...d.differentials].find((x) => x?.id === 'meniere');
  assert.ok(m && m.certainty !== 'high');
});

test('C8 impact stands in for the THI band; jaw/neck clues add the somatic add-on; a THI always wins', () => {
  const a = asAssessment({ ...base, impact: ['3'], body: ['jawMoves', 'jawPain', 'sleep'] });
  const p = buildProfile(a);
  assert.equal(p.severityBand, 'severe');
  assert.ok(p.drivers.includes('distress') && p.drivers.includes('somatic') && p.drivers.includes('insomnia'));
  const plan = consultPlan(a);
  assert.equal(plan.causeId, 'somaticTmd');
  assert.ok(plan.items.some((i) => i.titleKey === 'consult.rx.somatic.title'));
  const withThi = buildProfile({ ...a, questionnaires: [{ id: 'THI', date: '2026-11-29', answers: Array(25).fill(0), total: 0 }] });
  assert.notEqual(withThi.severityBand, 'severe');
});

test('C9 an unbearable impact raises the referral to two weeks without blocking treatment', () => {
  const plan = consultPlan(asAssessment({ ...base, impact: ['4'] }));
  assert.ok(plan.profile.triageReasons.includes('triage.severeDistressQuick'));
  assert.equal(plan.blocked, false);
});

test('C10 audiologist r3: a frequency not heard in one ear is an asymmetry; reduced hearing at the pitch → no notch', () => {
  const screen = (rightNotHeard: boolean): Assessment['hearing'] => ({
    date: '2026-11-29', ambientOk: true, calibrated: false, mode: 'separate', reliability: 'ok',
    thresholds: [500, 1000, 2000, 4000, 6000, 8000].flatMap((f) => [
      { ear: 'left' as const, freq: f, levelDb: -60 },
      rightNotHeard && f >= 4000 ? { ear: 'right' as const, freq: f, levelDb: -5, notHeard: true } : { ear: 'right' as const, freq: f, levelDb: -60 },
    ]),
  });
  const asym = asAssessment({ ...base, side: ['right'] }, { hearing: screen(true) });
  assert.ok(computeTriage(asym).reasons.includes('triage.asymmetry'));
  const tonal = asAssessment({ ...base, side: ['right'] }, { hearing: screen(true), ...pitch(6000) });
  assert.equal(soundRx(tonal, buildProfile(tonal)).whyKey, 'consult.sound.why.hearingAtPitch');
  const ok = asAssessment(base, { hearing: screen(false), ...pitch(6000) });
  assert.equal(soundRx(ok, buildProfile(ok)).preset, 'notched');
});

test('C11 ENT r3: "one ear hears less" → asymmetry referral; re-consultation text never reassures after an ear clue', () => {
  const a = asAssessment({ ...base, ear: ['hearingOneSide'] });
  assert.ok(computeTriage(a).reasons.includes('triage.asymmetry'));
  const blocked = consultPlan(asAssessment({ ...base, ear: ['fullness', 'blockedAfterCold'] }));
  assert.ok(!blocked.items.some((i) => i.bodyKey === 'consult.rx.cause.central'));
});

test('C12 ENT r4: "examined" unblocks only the flags it covered; a new flag re-blocks; flags are written false on re-consultation', () => {
  const ssnhl = asAssessment({ safety: ['suddenHL'] });
  assert.ok(consultPlan(ssnhl).blocked);
  const seen = { ...ssnhl, quick: { ...ssnhl.quick!, clinicianSeenAt: '2026-11-29T12:00:00Z', clinicianSeenFor: ['triage.suddenHL'] } };
  assert.equal(consultPlan(seen).blocked, false);
  const neuro = { ...seen, redFlags: { ...seen.redFlags!, neuroSigns: true } };
  assert.ok(consultPlan(neuro).blocked, 'a new emergency flag is not covered by the earlier examination');
  const r = consultToRecord({ ...base, safety: ['none'] });
  assert.equal(r.redFlags.recentTrauma, false);
  assert.equal(r.redFlags.earInfection, false);
});

test('C13 ENT r4: a discharging ear gets speaker sound only (no pitch test, no headphone screen); new bilateral hearing drop is not self-care', () => {
  const ear = consultPlan(asAssessment({ ...base, safety: ['chronicDischarge'] }));
  assert.equal(ear.sound.needsPitch, false);
  assert.ok(!ear.items.some((i) => i.action === 'pitch' || i.action === 'hearing'));
  assert.equal(ear.causeId, 'conductive');
  const drop = asAssessment({ ...base, onset: ['lt1m'], ear: ['hearingBoth'] });
  assert.ok(computeTriage(drop).reasons.includes('triage.recentHearingDrop'));
});

test('C14 ENT r6: an ear infection pauses the programme until "examined" or 30 days; self-harm never pauses coping tools', () => {
  const now = new Date().toISOString();
  const inf = asAssessment({ ...base, safety: ['earInfection'] }, {});
  const fresh = { ...inf, redFlags: { ...inf.redFlags!, earInfectionAt: now }, quick: { ...inf.quick!, date: now } };
  assert.ok(programPaused(fresh));
  assert.ok(!programPaused({ ...fresh, quick: { ...fresh.quick!, clinicianSeenAt: now, clinicianSeenFor: ['triage.earInfection'] } }));
  const forty = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const old = { ...inf, redFlags: { ...inf.redFlags!, earInfectionAt: forty }, quick: { ...inf.quick!, date: forty } };
  assert.ok(!programPaused(old), 'the infection flag expires after 30 days');
  const harm = asAssessment({ ...base, mood: ['selfHarm'] });
  assert.ok(!programPaused({ ...harm, quick: { ...harm.quick!, date: now } }));
});

test('C15 ENT r7: a recent loud event → ENT + audiology 2 weeks, no headphone pitch test, no notch', () => {
  const now = new Date().toISOString();
  const a0 = asAssessment({ ...base, onset: ['lt1m'], ear: ['noise'] });
  const a = { ...a0, quick: { ...a0.quick!, date: now } };
  assert.ok(computeTriage(a).reasons.includes('triage.acousticTrauma'));
  const plan = consultPlan(a);
  assert.equal(plan.sound.needsPitch, false);
  assert.notEqual(plan.sound.preset, 'notched');
});

test('C16 ENT r8: loud event + hearing drop in both ears → possible sudden loss (24 h, blocked); emergency headline; ear infection blocks the report', () => {
  const now = new Date().toISOString();
  const fresh = (x: Assessment) => ({ ...x, quick: { ...x.quick!, date: now } });
  const a = fresh(asAssessment({ ...base, onset: ['lt1m'], ear: ['noise', 'hearingBoth'] }));
  assert.ok(computeTriage(a).reasons.includes('triage.possibleSSNHL'));
  assert.ok(consultPlan(a).blocked);
  assert.equal(consultPlan(asAssessment({ safety: ['neuro'] })).layKey, 'consult.lay.emergency');
  const inf = asAssessment({ ...base, safety: ['earInfection'] });
  const infNow = { ...fresh(inf), redFlags: { ...inf.redFlags!, earInfectionAt: now } };
  const plan = consultPlan(infNow);
  assert.ok(plan.blocked);
  assert.ok(plan.items.some((i) => i.bodyKey === 'consult.rx.cause.earInfection'));
});

test('C17 audiologist r10: no headphone tests scheduled when they are not allowed', () => {
  const a = asAssessment({ ...base, safety: ['chronicDischarge'] });
  const prog = generateProgram(buildProfile(a), { minutesPerDay: 15, style: 'cbt', headphonesOk: false });
  const ids = prog.weeks[0].days.flatMap((d) => d.tasks.map((x) => x.id));
  assert.ok(!ids.includes('assess.pitch') && !ids.includes('assess.hearing') && !ids.includes('sound.ri'));
});
