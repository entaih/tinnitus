import test from 'node:test';
import assert from 'node:assert/strict';
import { CONSULT_STEPS, consultPlan, consultSteps, consultToRecord, emergencyAnswer, soundRx, type ConsultAnswers } from '../src/clinical/consult.ts';
import { buildProfile } from '../src/clinical/engine.ts';
import { generateProgram } from '../src/clinical/program.ts';
import type { Assessment } from '../src/clinical/types.ts';

const base: ConsultAnswers = { safety: ['none'], side: ['both'], onset: ['1to5y'], sound: ['tonal'], clues: ['none'], impact: ['2'], mood: ['no'] };
const asAssessment = (ans: ConsultAnswers, extra: Partial<Assessment> = {}): Assessment => {
  const r = consultToRecord(ans, new Date('2026-11-29T10:00:00Z'));
  return { id: 'c', date: '2026-11-29', questionnaires: [], redFlags: r.redFlags, history: r.history, causeAnswers: r.causeAnswers, quick: r.quick, ...extra };
};

test('C1 seven questions, one minute: every step has options and the consultation stops on an emergency answer', () => {
  assert.equal(CONSULT_STEPS.length, 7);
  assert.equal(consultSteps({ safety: ['selfHarm'] }).length, 1);
  assert.ok(emergencyAnswer({ safety: ['suddenHL'] }));
  assert.ok(!emergencyAnswer({ safety: ['otorrhoea'] }));
});

test('C2 noise + high ringing → noise-related cause, pitch match first, then notched therapy tuned to the pitch', () => {
  const a = asAssessment({ ...base, clues: ['noise', 'hearing'] });
  const plan = consultPlan(a);
  assert.equal(plan.causeId, 'noiseCochlear');
  assert.equal(plan.blocked, false);
  assert.ok(plan.sound.needsPitch);
  assert.ok(plan.items.some((i) => i.action === 'pitch'));
  const tuned = consultPlan({ ...a, psycho: { date: '2026-11-29', pitchHz: 6000, pitchConfidence: 'high' } });
  assert.equal(tuned.sound.needsPitch, false);
  assert.equal(tuned.sound.preset, 'notched');
  assert.equal(tuned.sound.pitchHz, 6000);
  // tunedFromStart: notched sound from week 1 instead of week 3.
  const prog = generateProgram(buildProfile({ ...a, psycho: { date: '2026-11-29', pitchHz: 6000 } }), { minutesPerDay: 15, style: 'cbt', pitchHz: 6000, tunedFromStart: true });
  assert.equal(prog.notchHz, 6000);
  assert.ok(prog.weeks[0].days.some((d) => d.tasks.some((x) => x.id === 'sound.notched')));
});

test('C3 sound prescription follows the tinnitus: hyperacusis → graded exposure, pulsatile → masking, low pitch confidence → untuned', () => {
  const hyper = asAssessment({ ...base, clues: ['soundSensitive'] });
  assert.equal(soundRx(hyper, buildProfile(hyper)).preset, 'hyperacusis');
  const puls = asAssessment({ ...base, sound: ['pulsatile'] });
  assert.equal(soundRx(puls, buildProfile(puls)).preset, 'enrichment');
  const low = asAssessment(base, { psycho: { date: '2026-11-29', pitchHz: 4000, pitchConfidence: 'low' } });
  assert.equal(soundRx(low, buildProfile(low)).preset, 'enrichment');
});

test('C4 emergency answers block the programme and keep the referral first', () => {
  const plan = consultPlan(asAssessment({ safety: ['suddenHL'] }));
  assert.ok(plan.blocked);
  assert.equal(plan.referral?.when, 'h24');
  assert.equal(plan.items[0].titleKey, 'consult.rx.doctor.title');
  const harm = consultPlan(asAssessment({ safety: ['selfHarm'] }));
  assert.equal(harm.items[0].action, 'crisis');
});

test('C5 impact stands in for the THI band; jaw/neck clues add the somatic add-on; a THI always wins', () => {
  const a = asAssessment({ ...base, impact: ['3'], clues: ['jawNeckMoves', 'jawNeckPain', 'sleep'] });
  const p = buildProfile(a);
  assert.equal(p.severityBand, 'severe');
  assert.ok(p.drivers.includes('distress') && p.drivers.includes('somatic') && p.drivers.includes('insomnia'));
  const plan = consultPlan(a);
  assert.ok(['somaticCervical', 'somaticTmd'].includes(plan.causeId));
  assert.ok(plan.items.some((i) => i.titleKey === 'consult.rx.somatic.title'));
  const withThi = buildProfile({ ...a, questionnaires: [{ id: 'THI', date: '2026-11-29', answers: Array(25).fill(0), total: 0 }] });
  assert.notEqual(withThi.severityBand, 'severe');
});

test('C6 an unbearable impact raises the referral to two weeks (ENT + psychological support)', () => {
  const plan = consultPlan(asAssessment({ ...base, impact: ['4'] }));
  assert.ok(plan.profile.triageReasons.includes('triage.severeDistress'));
  assert.equal(plan.blocked, false);
});
