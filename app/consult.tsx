import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Linking, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { ArrowRight, Check, Phone, RotateCcw, Stethoscope, Undo2 } from 'lucide-react-native';
import { Button, Chip, Text } from '@/components';
import { CheckRow } from '@/components/home';
import { useTheme } from '@/theme';
import { useT, type TFn } from '@/i18n';
import { mergedLatest, useClinical } from '@/store/clinical';
import { buildProfile } from '@/clinical/engine';
import { assessmentPrefs, generateProgram, regenerateProgram, programPosition, taskKey, tasksForDay, type ProgramPrefs } from '@/clinical/program';
import { openTask } from '@/components/home/openTask';
import { CONSULT_STEPS, headphoneTestsAllowed, programPaused, consultPlan, consultSteps, consultToRecord, programSoundOf, type ConsultAnswers, type ConsultPlan, type ConsultStep, type RxItem } from '@/clinical/consult';

const TYPING_MS = 350;
const PITCH_ROUTE = '/assess/pitch?from=consult';

/** Param values starting with "@" are i18n keys themselves (e.g. the clinician and the "how soon" line). */
const tx = (t: TFn, key: string, params?: Record<string, string | number>) =>
  t(key, params ? Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('@') ? t(v.slice(1)) : v])) : undefined);

/**
 * v1.1 "Tinnitus Doktoru": the consultation as a chat. The doctor asks seven short questions (one per bubble, a typing
 * pause between them), acknowledges each answer, and ends with the likely cause and a personal treatment plan whose
 * first step can be started right here: the pitch match when the tinnitus is tonal (then the sound is tuned to it),
 * otherwise the prescribed sound and the daily programme.
 * `?report=1` opens the last report directly (Home, after the pitch match `&pitched=1`).
 */
export default function ConsultScreen() {
  const t = useT();
  const { colors, space, radius } = useTheme();
  const insets = useSafeAreaInsets();
  const winHeight = useWindowDimensions().height;
  const params = useLocalSearchParams<{ report?: string; pitched?: string }>();
  const assessments = useClinical((s) => s.assessments);
  const program = useClinical((s) => s.program);
  const saveConsult = useClinical((s) => s.saveConsult);
  const merged = useMemo(() => mergedLatest(assessments), [assessments]);
  const hadConsult = !!merged?.quick;

  const [mode, setMode] = useState<'interview' | 'report'>(params.report === '1' && hadConsult ? 'report' : 'interview');
  const [answers, setAnswers] = useState<ConsultAnswers>({});
  const [pending, setPending] = useState<string[]>([]);
  const [typing, setTyping] = useState(true);
  const [ack, setAck] = useState(false);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);

  const steps = consultSteps(answers);
  const answered = steps.filter((s) => (answers[s.id]?.length ?? 0) > 0);
  const current: ConsultStep | null = steps.find((s) => !(answers[s.id]?.length)) ?? null;

  // A typing pause before every new doctor bubble makes the exchange read like a conversation (handlers set `typing`).
  useEffect(() => {
    if (!typing) return;
    const id = setTimeout(() => setTyping(false), TYPING_MS);
    return () => clearTimeout(id);
  }, [typing, answered.length, mode]);

  const paused = programPaused(merged);
  const plan = useMemo<ConsultPlan | null>(() => (mode === 'report' && merged?.quick ? consultPlan(merged) : null), [mode, merged]);

  const answer = (step: ConsultStep, values: string[]) => {
    void Haptics.selectionAsync();
    const next = { ...answers, [step.id]: values };
    setAnswers(next);
    setPending([]);
    setTyping(true);
    // Interview finished (or stopped on an emergency answer): save once, then show the report.
    if (!consultSteps(next).some((s) => !(next[s.id]?.length))) { saveConsult(consultToRecord(next)); setMode('report'); }
  };
  const toggle = (step: ConsultStep, v: string) => {
    void Haptics.selectionAsync();
    setPending((p) => (v === step.none ? (p.includes(v) ? [] : [v]) : p.includes(v) ? p.filter((x) => x !== v) : [...p.filter((x) => x !== step.none), v]));
  };
  const undo = () => {
    const last = answered[answered.length - 1];
    if (!last) return;
    setAnswers((a) => { const n = { ...a }; delete n[last.id]; return n; });
    setPending(answers[last.id] ?? []);
  };
  const doRestart = () => { setAnswers({}); setPending([]); setAck(false); setTyping(true); setMode('interview'); };
  // Round 7 (patients): one tap no longer wipes the report.
  const restart = () => Alert.alert(t('consult.restart.title'), t('consult.restart.body'), [{ text: t('common.cancel'), style: 'cancel' }, { text: t('common.yes'), onPress: doRestart }]);

  const startTreatment = () => {
    const st = useClinical.getState();
    const a = mergedLatest(st.assessments);
    if (!a || !plan) return;
    const prefs: ProgramPrefs = { minutesPerDay: 15, style: 'cbt', ...st.programPrefs, ...assessmentPrefs(a), tunedFromStart: true, soundPreset: programSoundOf(plan),
      hyperStartWeek: plan.sound.preset !== 'hyperacusis' || !st.program ? undefined
        : !st.program.weeks.some((w) => w.days.some((d) => d.tasks.some((x) => x.id === 'hyper.exposure'))) ? Math.min(programPosition(st.program).week, 12)
          : st.programPrefs?.hyperStartWeek,
      headphonesOk: headphoneTestsAllowed(a) };
    const hadProgram = !!st.program;
    const p = st.program ? regenerateProgram(st.program, buildProfile(a), prefs, { dose: st.program.dose ?? 'full', keepToday: true }) : generateProgram(buildProfile(a), prefs);
    st.setProgramPrefs(prefs);
    st.setProgram(p);
    router.replace('/(tabs)');
    // Patient round 1: the first sound opens straight away AS today's programme task, so its minutes count on Home.
    const pos = programPosition(p);
    const snd = tasksForDay(p, pos.week, pos.day).find((x) => x.type === 'sound');
    if (snd && !hadProgram) openTask(snd, taskKey(pos.week, pos.day, snd.id));
  };
  const runAction = (item: RxItem) => {
    if (!plan) return;
    if (item.action === 'pitch') router.push(PITCH_ROUTE);
    else if (item.action === 'sound' && plan.sound.preset) router.push(`/sound/player?preset=${plan.sound.preset}`);
    else if (item.action === 'crisis') router.push('/crisis');
    else if (item.action === 'hearing') router.push('/assess/hearing?from=consult');
    else if (item.action === 'mood') router.push('/assess/mood');
  };

  const answerText = (s: ConsultStep) => (answers[s.id] ?? []).map((v) => t(`consult.${s.id}.${v}`)).join(', ');
  const ackText = (s: ConsultStep) => (s.id === 'safety' && answers.safety?.[0] === 'none' ? t('consult.ack.safetyNone') : null);

  // --- footer --------------------------------------------------------------------------------------------------------
  const optionButton = (label: string, selected: boolean, onPress: () => void, key: string) => (
    <Pressable key={key} accessibilityRole={current?.multi ? 'checkbox' : 'button'} accessibilityState={current?.multi ? { checked: selected } : undefined} accessibilityLabel={label} onPress={onPress}
      style={({ pressed }) => ({ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: space[2], paddingHorizontal: space[4], paddingVertical: space[2], borderRadius: radius.md, borderWidth: 1.5, borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.primarySoft : colors.card, opacity: pressed ? 0.85 : 1 })}>
      {current?.multi ? <View style={{ width: 22, height: 22, borderRadius: 6, borderWidth: 2, borderColor: selected ? colors.primary : colors.borderStrong, backgroundColor: selected ? colors.primary : 'transparent', alignItems: 'center', justifyContent: 'center' }}>{selected ? <Check size={14} color={colors.onPrimary} strokeWidth={3} /> : null}</View> : null}
      <Text variant="bodyStrong" style={{ flexShrink: 1, color: selected ? colors.primaryPressed : colors.text }}>{label}</Text>
    </Pressable>
  );

  const interviewFooter = current && !typing ? (
    <View style={{ gap: space[2] }}>
      {current.multi ? <Text variant="bodySmall" tone="secondary" center>{t(current.id === 'safety' ? 'consult.safetyHint' : 'consult.multiHint')}</Text> : null}
      <ScrollView style={{ maxHeight: Math.round(winHeight * (current.id === 'safety' ? 0.38 : 0.55)) }} contentContainerStyle={{ gap: space[2] }} keyboardShouldPersistTaps="handled">
        {current.options.filter((v) => current.id !== 'safety' || v !== current.none).map((v) => optionButton(t(`consult.${current.id}.${v}`), pending.includes(v), () => (current.multi ? toggle(current, v) : answer(current, [v])), v))}
      </ScrollView>
      {current.none && current.id === 'safety' && !pending.length ? (
          <Pressable key="none" accessibilityRole="button" accessibilityLabel={t(`consult.${current.id}.none`)} onPress={() => answer(current, [current.none!])}
            style={({ pressed }) => ({ minHeight: 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space[2], borderRadius: radius.md, backgroundColor: colors.primary, opacity: pressed ? 0.85 : 1 })}>
            <Text variant="bodyStrong" style={{ color: colors.onPrimary }}>{t(`consult.${current.id}.none`)}</Text>
            <ArrowRight size={18} color={colors.onPrimary} />
          </Pressable>
        ) : null}
      {current.multi && pending.length ? <Button title={t('consult.continue')} disabled={!pending.length} icon={<ArrowRight size={18} color={pending.length ? colors.onPrimary : colors.textMuted} />} onPress={() => answer(current, pending)} /> : null}
      {answered.length ? (
        <Pressable accessibilityRole="button" onPress={undo} style={{ minHeight: 48, flexDirection: 'row', gap: space[1], alignItems: 'center', justifyContent: 'center' }}>
          <Undo2 size={16} color={colors.primary} /><Text variant="bodySmall" tone="primary">{t('consult.undo')}</Text>
        </Pressable>
      ) : null}
    </View>
  ) : null;

  const reportFooter = plan && !typing ? (() => {
    // Round 6 (audiologist): the programme is current only if it also plays the sound the report now prescribes.
    const programCurrent = !!program && !!merged?.quick && (program.prescribedAt ?? program.createdAt) >= merged.quick.date && programSoundOf(plan) === (program.notchHz ? 'notched' : 'enrichment');
    if (plan.blocked || paused) {
      const selfHarm = plan.profile.triageReasons.includes('triage.selfHarm');
      return (
        <View style={{ gap: space[2] }}>
          {plan.referral?.when === 'now' ? <Button variant={selfHarm ? 'secondary' : 'primary'} title={t('consult.cta.call112')} icon={<Phone size={18} color={selfHarm ? colors.primaryPressed : colors.onPrimary} />} onPress={() => { void Linking.openURL('tel:112'); }} /> : null}
          {selfHarm ? <Button title={t('consult.cta.crisis')} onPress={() => router.push('/crisis')} /> : null}
          <Button variant="ghost" title={t('consult.result.details')} onPress={() => router.push('/assess/results')} />
          {selfHarm ? null : <Button variant="ghost" title={t('consult.cta.clinicianSeen')} onPress={() => useClinical.getState().markClinicianSeen()} />}
        </View>
      );
    }
    const needsAck = plan.profile.triage === 'urgent' || plan.profile.triageReasons.some((r) => r.startsWith('triage.pulsatile'));
    const locked = needsAck && !ack && !programCurrent;
    return (
      <View style={{ gap: space[2] }}>
        {needsAck && !programCurrent ? <Text variant="bodySmall" tone="secondary">{t('consult.ack.why')}</Text> : null}
        {needsAck && !programCurrent ? <CheckRow checked={ack} label={t('consult.ack.appointment')} onToggle={() => setAck((v) => !v)} /> : null}
        {plan.sound.needsPitch ? (
          <>
            {!programCurrent ? <Text variant="bodySmall" tone="secondary">{t('consult.pitch.choice')}</Text> : null}
            <Button title={t('consult.cta.pitch')} disabled={locked} icon={<ArrowRight size={18} color={locked ? colors.textMuted : colors.onPrimary} />} onPress={() => router.push(PITCH_ROUTE)} />
            {!programCurrent ? <Button variant="ghost" title={t('consult.cta.skipPitch')} disabled={locked} onPress={startTreatment} /> : null}
          </>
        ) : programCurrent ? (
          <Button title={t('consult.cta.today')} icon={<ArrowRight size={18} color={colors.onPrimary} />} onPress={() => router.replace('/(tabs)')} />
        ) : (
          <Button title={t(program ? 'consult.cta.update' : 'consult.cta.start')} disabled={locked} icon={<ArrowRight size={18} color={locked ? colors.textMuted : colors.onPrimary} />} onPress={startTreatment} />
        )}
      </View>
    );
  })() : null;

  const footer = mode === 'interview' ? interviewFooter : reportFooter;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Stack.Screen options={{ title: t('consult.title') }} />
      <ScrollView ref={scroll} onContentSizeChange={mode === 'interview' ? () => scroll.current?.scrollToEnd({ animated: true }) : undefined} contentContainerStyle={{ padding: space[4], gap: space[3] }}>
        <Text variant="caption" tone="muted" center>{t('consult.subtitle')}</Text>
        {mode === 'interview' ? (
          <>
            <SayBubble text={t(hadConsult ? 'consult.hello.back' : 'consult.hello')} />
            {answered.map((s, i) => (
              <React.Fragment key={s.id}>
                <SayBubble text={t(`consult.q.${s.id}`)} />
                <MeBubble text={answerText(s)} />
                {(i < answered.length - 1 || current) && ackText(s) ? <SayBubble text={ackText(s)!} /> : null}
              </React.Fragment>
            ))}
            {current ? (typing ? <TypingBubble /> : (
              <>
                <Text variant="caption" tone="muted">{t('consult.step', { n: CONSULT_STEPS.indexOf(current) + 1, total: CONSULT_STEPS.length })}</Text>
                <SayBubble text={t(`consult.q.${current.id}`)} />
              </>
            )) : null}
          </>
        ) : plan ? (
          typing ? <TypingBubble /> : <Report plan={plan} t={t} pitchHz={params.pitched === '1' ? merged?.psycho?.pitchHz : undefined} onAction={runAction} onRestart={restart} />
        ) : null}
      </ScrollView>
      {footer ? (
        <View style={{ paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: insets.bottom + space[3], backgroundColor: colors.bg, borderTopWidth: 1, borderTopColor: colors.border }}>{footer}</View>
      ) : null}
    </View>
  );
}

function DoctorBubble({ children }: { children: React.ReactNode }) {
  const { colors, space, radius } = useTheme();
  return (
    <View style={{ flexDirection: 'row', gap: space[2], alignItems: 'flex-end', maxWidth: '92%' }}>
      <View style={{ width: 32, height: 32, borderRadius: radius.full, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' }}>
        <Stethoscope size={18} color={colors.onPrimary} />
      </View>
      <View style={{ flexShrink: 1, backgroundColor: colors.card, borderRadius: radius.lg, borderBottomLeftRadius: 4, padding: space[3], borderWidth: 1, borderColor: colors.border, gap: space[2] }}>{children}</View>
    </View>
  );
}

function SayBubble({ text }: { text: string }) {
  return <DoctorBubble><Text variant="body">{text}</Text></DoctorBubble>;
}

function MeBubble({ text }: { text: string }) {
  const { colors, space, radius } = useTheme();
  return (
    <View style={{ alignSelf: 'flex-end', maxWidth: '85%', backgroundColor: colors.primary, borderRadius: radius.lg, borderBottomRightRadius: 4, paddingVertical: space[2], paddingHorizontal: space[3] }}>
      <Text variant="body" style={{ color: colors.onPrimary }}>{text}</Text>
    </View>
  );
}

function TypingBubble() {
  const t = useT();
  return <DoctorBubble><Text variant="bodySmall" tone="muted">{t('consult.typing')}</Text></DoctorBubble>;
}

/** Splits a paragraph into its first sentence (always shown) and the rest (behind "Neden?"). Only . ? ! end a sentence. */
function firstSentence(text: string): [string, string] {
  const m = /^(.+?[.?!])\s+(\S.*)$/s.exec(text);
  return m ? [m[1], m[2]] : [text, ''];
}

/** One treatment step: number, title, a one-sentence instruction; the explanation opens on demand. */
function RxCard({ item, n, t, danger, actionLabel, onAction }: { item: RxItem; n: number; t: TFn; danger: boolean; actionLabel?: string; onAction: () => void }) {
  const { colors, space, radius } = useTheme();
  const [open, setOpen] = useState(false);
  const [lead, rest] = firstSentence(tx(t, item.bodyKey, item.params));
  return (
    <View style={{ marginLeft: 40, backgroundColor: colors.card, borderRadius: radius.lg, borderWidth: 1, borderColor: danger ? colors.danger : colors.border, padding: space[4], gap: space[2] }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: space[2] }}>
        <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' }}>
          <Text variant="caption" tone="primary">{n}</Text>
        </View>
        <View style={{ flex: 1, gap: space[1] }}>
          <Text variant="bodyStrong">{t(item.titleKey)}</Text>
          {item.minutes && item.minutes >= 10 ? <Chip small tone="primary" label={t('consult.perDay', { n: item.minutes })} /> : null}
        </View>
      </View>
      <Text variant="body">{lead}</Text>
      {open && rest ? <Text variant="bodySmall" tone="secondary">{rest}</Text> : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space[4] }}>
        {actionLabel ? (
          <Pressable accessibilityRole="button" onPress={onAction} style={({ pressed }) => ({ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: space[1], opacity: pressed ? 0.7 : 1 })}>
            <Text variant="bodySmall" tone="primary" style={{ fontWeight: '600' }}>{actionLabel}</Text>
            <ArrowRight size={16} color={colors.primary} />
          </Pressable>
        ) : null}
        {rest ? (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((v) => !v)} style={{ minHeight: 48, justifyContent: 'center' }}>
            <Text variant="bodySmall" tone="secondary" style={{ textDecorationLine: 'underline' }}>{t(open ? 'consult.less' : 'consult.more')}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function Report({ plan, t, pitchHz, onAction, onRestart }: { plan: ConsultPlan; t: TFn; pitchHz?: number; onAction: (i: RxItem) => void; onRestart: () => void }) {
  const [showAll, setShowAll] = useState(false);
  const { colors, space } = useTheme();
  const actionLabel: Record<NonNullable<RxItem['action']>, string> = {
    pitch: 'consult.action.pitch', sound: 'consult.action.sound', crisis: 'consult.action.crisis', hearing: 'consult.action.hearing', mood: 'consult.action.mood',
  };
  return (
    <>
      {pitchHz ? <SayBubble text={t(plan.sound.whyKey === 'consult.sound.why.tooHigh' ? 'consult.result.pitchTooHigh' : plan.sound.whyKey === 'consult.sound.why.enrichment' ? 'consult.result.pitchUnsure' : 'consult.result.pitchDone', { hz: Math.round(pitchHz).toLocaleString('tr-TR') })} /> : null}
      <SayBubble text={t('consult.result.intro')} />
      {plan.blocked ? null : (
      <DoctorBubble>
        <Text variant="overline" tone="primary">{t('consult.result.cause')}</Text>
        {/* Round 3 (patients): a plain headline; the medical name stays, small, for the doctor visit. */}
        <Text variant="h3">{t(plan.layKey)}</Text>
        <Chip small tone={plan.certainty === 'high' ? 'success' : plan.certainty === 'moderate' ? 'info' : 'neutral'} label={t(`consult.result.certainty.${plan.certainty}`)} />
        <Text variant="caption" tone="secondary">{t('consult.result.medicalName', { name: t(`cause.${plan.causeId}.name`) })}</Text>
      </DoctorBubble>
      )}
      {plan.seen ? <SayBubble text={t('consult.result.seen')} /> : null}
      <SayBubble text={t(plan.blocked ? 'consult.result.urgent' : 'consult.result.planIntro')} />
      {(showAll ? plan.items : plan.items.slice(0, 3)).map((item, i) => (
        <RxCard key={`${item.titleKey}-${i}`} item={item} n={i + 1} t={t} danger={i === 0 && plan.blocked}
          // pitch and sound are the footer's main button: no second copy inside the card
          actionLabel={item.action && item.action !== 'pitch' && item.action !== 'sound' ? t(actionLabel[item.action]) : undefined} onAction={() => onAction(item)} />
      ))}
      {plan.items.length > 3 && !showAll ? (
        <Pressable accessibilityRole="button" onPress={() => setShowAll(true)} style={{ minHeight: 48, marginLeft: 40, justifyContent: 'center' }}>
          <Text variant="bodyStrong" tone="primary">{t('consult.allSteps', { n: plan.items.length })}</Text>
        </Pressable>
      ) : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: space[4] }}>
        <Pressable accessibilityRole="button" onPress={() => router.push('/assess/results')} style={{ minHeight: 44, justifyContent: 'center' }}>
          <Text variant="bodySmall" tone="primary" style={{ textDecorationLine: 'underline' }}>{t('consult.result.details')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={onRestart} style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: space[1] }}>
          <RotateCcw size={14} color={colors.primary} /><Text variant="bodySmall" tone="primary" style={{ textDecorationLine: 'underline' }}>{t('consult.restart')}</Text>
        </Pressable>
      </View>
    </>
  );
}
