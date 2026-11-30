import React, { useEffect, useMemo } from 'react';
import { Linking, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { ArrowRight, AudioWaveform, CalendarCheck, MoonStar, CheckCircle2, Share2, Stethoscope, Trophy } from 'lucide-react-native';
import { Banner, Button, Card, Screen, Text } from '@/components';
import { BackgroundSoundRow, QuickCheckIn, primaryBackground, JourneyCard, TabHeader, WeeklyGoalRing, activeMinutes, activeTasks, backgroundTasks, coreTask, isBackground, isMaintenance, maintenanceWeek, openTask, planForToday, programFinished, refresherActive, structuredWeeks, taskIcon, taskMeta, taskTitle, totalActiveDays, weekActiveDays, weeklyGoalOf } from '@/components/home';
import { useTheme } from '@/theme';
import { formatDate, useLocale, useT } from '@/i18n';
import { useSettings } from '@/store/settings';
import { selectActiveProfile, useProfiles } from '@/store/profiles';
import { today, useClinical } from '@/store/clinical';
import { useProfile } from '@/hooks/useProfile';
import { programPosition, taskKey } from '@/clinical/program';
import { topReferral } from '@/clinical/journey';
import { programPaused, residualReasons } from '@/clinical/consult';

function greetingKey(h: number) {
  if (h < 6) return 'home.greeting.night';
  if (h < 12) return 'home.greeting.morning';
  if (h < 18) return 'home.greeting.day';
  if (h < 23) return 'home.greeting.evening';
  return 'home.greeting.night';
}

export default function HomeScreen() {
  const { colors, space, radius, shadow } = useTheme();
  const t = useT();
  const locale = useLocale();
  const settingsName = useSettings((s) => s.displayName);
  const personName = useProfiles(selectActiveProfile).name;
  const displayName = personName || settingsName;
  const { profile, assessment: merged } = useProfile();
  // Separate selectors (sprint 3 E11): a diary change re-renders Home but does not recompute the programme-dependent plan.
  const program = useClinical((s) => s.program);
  const redFlagAcknowledgedAt = useClinical((s) => s.redFlagAcknowledgedAt);
  const acknowledgeRedFlag = useClinical((s) => s.acknowledgeRedFlag);
  const date = today();
  const now = new Date();

  const ensureMaintenance = useClinical((s) => s.ensureMaintenance);
  const enterMaintenance = useClinical((s) => s.enterMaintenance);
  // Programme end → maintenance block bookkeeping (A1): extends the block when its last week is reached.
  useEffect(() => { ensureMaintenance(); }, [ensureMaintenance, program?.id, program?.phase, date]);

  const greeting = `${t(greetingKey(now.getHours()))}${displayName ? `, ${displayName}` : ''}`;
  const dateLabel = formatDate(now.toISOString(), locale, { weekday: 'long', day: 'numeric', month: 'long' });

  // Round 4 (ENT): hidden once the user confirmed an examination for every hard red flag now present.
  const openReasons = profile ? residualReasons(merged, profile.triageReasons) : [];
  const openRef = topReferral(openReasons);
  const showUrgent = !!profile && !!openRef && ['now', 'h24', 'w2'].includes(openRef.when) && !(redFlagAcknowledgedAt && openRef.when === 'w2');
  const selfHarm = !!profile?.triageReasons.includes('triage.selfHarm');
  const urgentRef = openRef;
  const paused = programPaused(merged);

  // Today's plan: budgeted, at most 3 numbered steps (or the short split after missed days). Background sound is a
  // separate row, never the "next" step, and does not count as active minutes. Memoised on the programme and the day.
  const pos = useMemo(() => (program ? programPosition(program, new Date()) : null), [program, date]); // eslint-disable-line react-hooks/exhaustive-deps
  const plan = useMemo(() => (program && pos ? planForToday(program, pos) : null), [program, pos]);
  const core = useMemo(() => (plan ? coreTask(plan.tasks) : null), [plan]);
  const finished = useMemo(() => (program ? programFinished(program, new Date()) : false), [program, date]); // eslint-disable-line react-hooks/exhaustive-deps
  const maintenance = isMaintenance(program);
  const refresher = !!program && refresherActive(program);
  const goal = weeklyGoalOf(program);
  const shown = plan?.shown ?? [];
  const numbered = activeTasks(shown);
  const background = primaryBackground(backgroundTasks(shown));
  const pendingShown = plan ? numbered.filter((x) => !plan.isDone(x)) : [];
  const nextTask = pendingShown[0] ?? (plan ? plan.more.find((x) => !plan.isDone(x) && !isBackground(x)) : undefined);
  const minutesLeft = activeMinutes(pendingShown);
  const completion = plan ? { done: numbered.filter((x) => plan.isDone(x)).length, total: numbered.length } : { done: 0, total: 0 };
  const reentry = !!plan?.reentry;
  const weekDone = program && pos ? weekActiveDays(program, pos) : null;

  const tile = (icon: React.ReactNode, title: string, body: string, onPress: () => void, bg: string) => (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress} style={({ pressed }) => [{ flex: 1, backgroundColor: colors.card, borderRadius: radius.lg, padding: space[4], gap: space[2], opacity: pressed ? 0.9 : 1, borderWidth: 1, borderColor: colors.border }, shadow.e1]}>
      <View style={{ width: 44, height: 44, borderRadius: radius.md, backgroundColor: bg, alignItems: 'center', justifyContent: 'center' }}>{icon}</View>
      <Text variant="bodyStrong">{title}</Text>
      <Text variant="caption" tone="secondary">{body}</Text>
    </Pressable>
  );

  // Hero line (PM sprint 2 §B1): "Bugünün tek şeyi: {core} · {dk} dk"; once the core is done, the remaining optional count.
  const coreDone = !!core && !!plan?.isDone(core);
  const optionalLeft = core ? pendingShown.filter((x) => x.id !== core.id && x.type !== 'diary').length : pendingShown.length;
  const heroBody = reentry
    ? t('home.reentry.body', { min: minutesLeft })
    : core && !coreDone
      ? t(isBackground(core) ? 'home.today.coreBackground' : 'home.today.core', { core: taskTitle(t, core), min: core.minutes })
      : core && coreDone
        ? (optionalLeft > 0 ? t('home.today.coreDone', { n: optionalLeft }) : t('home.today.coreDoneNone'))
        : t(plan && background.some((x) => !plan.isDone(x)) ? 'session.hero.bodySound' : 'session.hero.body', { n: pendingShown.length, min: minutesLeft });
  const heroOverline = program && pos
    ? maintenance
      ? t('home.maintenance.sub', { week: maintenanceWeek(program, pos), done: weekDone ?? 0, goal })
      : t('home.today.sub', { week: pos.week, day: pos.day })
    : '';

  // Programme end (sprint 3 E1): "Programı tamamladınız" with the user's own numbers, one tap into maintenance, share.
  const finishedWeeks = program ? structuredWeeks(program) : 0;
  const finishedDays = program ? totalActiveDays(program) : 0;
  const finishedHeadline = t('growth.moment.programDone.card', { weeks: finishedWeeks, days: finishedDays });

  return (
    <Screen tab>
      <TabHeader
        title={greeting}
        subtitle={dateLabel}
        right={program ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('home.program')}
            accessibilityHint={t('home.program.sub')}
            onPress={() => router.push('/program')}
            style={({ pressed }) => ({ width: 44, height: 44, borderRadius: radius.full, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.7 : 1 })}
          >
            <CalendarCheck size={22} color={colors.primary} />
          </Pressable>
        ) : undefined}
      />

      {showUrgent ? (
        <Banner
          tone="danger"
          title={t('home.redflag.title')}
          // Round 3 (ENT): the text follows the most urgent referral; "now" and "24 h" banners cannot be dismissed with one tap.
          body={selfHarm ? t('home.redflag.selfHarm') : urgentRef ? t(`home.redflag.${urgentRef.when}`, { who: t(urgentRef.who) }) : t('home.redflag.body')}
          primary={selfHarm || urgentRef?.when === 'now' ? { title: t('home.redflag.call'), onPress: () => { void Linking.openURL('tel:112'); } } : { title: t('common.whatToDo'), onPress: () => router.push('/consult?report=1') }}
          secondary={urgentRef?.when === 'now' || urgentRef?.when === 'h24' ? undefined : { title: t('common.understood'), onPress: acknowledgeRedFlag }}
        />
      ) : null}

      {program && finished ? (
        <View style={[{ borderRadius: radius.xl, overflow: 'hidden' }, shadow.e2]}>
          <LinearGradient colors={colors.gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={{ padding: space[5], gap: space[3] }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
              <Trophy size={24} color="#FFFFFF" />
              <Text variant="h1" style={{ color: '#FFFFFF', flex: 1 }} accessibilityRole="header">{t('home.finished.title')}</Text>
            </View>
            <Text variant="body" style={{ color: 'rgba(255,255,255,0.9)' }}>{t('home.finished.body', { n: finishedWeeks, k: finishedDays })}</Text>
            <Text variant="bodySmall" style={{ color: 'rgba(255,255,255,0.85)' }}>{t('home.finished.maintenanceHint')}</Text>
            <Button variant="inverse" title={t('home.finished.maintenance')} icon={<ArrowRight size={18} color={colors.primary} />} onPress={enterMaintenance} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('home.finished.share')}
              onPress={() => router.push({ pathname: '/share', params: { moment: 'programDone', headline: finishedHeadline } })}
              style={({ pressed }) => ({ minHeight: 44, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: space[2], paddingHorizontal: space[3], opacity: pressed ? 0.7 : 1 })}
            >
              <Share2 size={16} color="#FFFFFF" />
              <Text variant="bodySmall" style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>{t('home.finished.share')}</Text>
            </Pressable>
          </LinearGradient>
        </View>
      ) : program && pos ? (
        <View style={[{ borderRadius: radius.xl, overflow: 'hidden' }, shadow.e2]}>
          <LinearGradient colors={colors.gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={{ padding: space[5], gap: space[3] }}>
            <Text variant="overline" style={{ color: 'rgba(255,255,255,0.85)' }}>{heroOverline}</Text>
            {nextTask ? (
              <>
                <Text variant="h1" style={{ color: '#FFFFFF' }}>{paused ? t('home.paused.title') : reentry ? t('home.reentry.title') : maintenance ? t('home.maintenance.title') : t('session.hero.title')}</Text>
                {paused ? null : <Text variant="body" style={{ color: 'rgba(255,255,255,0.9)' }}>{heroBody}</Text>}
                {/* The "Sıradaki" box only when it adds something: the hero line already names the core step. */}
                {!paused && (!core || coreDone || nextTask.id !== core.id) ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3], backgroundColor: 'rgba(255,255,255,0.14)', borderRadius: radius.md, padding: space[3] }}>
                  <View style={{ width: 36, height: 36, borderRadius: radius.sm, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center' }}>{taskIcon(nextTask.type, '#FFFFFF')}</View>
                  <View style={{ flex: 1 }}>
                    <Text variant="caption" style={{ color: 'rgba(255,255,255,0.85)' }}>{t('session.next')}</Text>
                    <Text variant="bodyStrong" style={{ color: '#FFFFFF' }} numberOfLines={3}>{taskTitle(t, nextTask)}</Text>
                  </View>
                  <Text variant="caption" style={{ color: 'rgba(255,255,255,0.85)' }}>{taskMeta(t, nextTask)}</Text>
                </View>
                ) : null}
                {/* Patient round 2: one tap from Home into the step itself (the session list stays behind "Programı gör"). */}
                {/* Round 5 (ENT): a new urgent red flag pauses the programme until a doctor has seen the user. */}
                {paused ? (
                  <>
                    <Text variant="bodyStrong" style={{ color: '#FFFFFF' }}>{t('home.blockedHero')}</Text>
                    <Button title={t('consult.home.row')} variant="inverse" onPress={() => router.push('/consult?report=1')} />
                    <Pressable accessibilityRole="button" onPress={() => useClinical.getState().markClinicianSeen()} style={{ minHeight: 48, alignItems: 'center', justifyContent: 'center' }}>
                      <Text variant="bodySmall" style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>{t('consult.cta.clinicianSeen')}</Text>
                    </Pressable>
                  </>
                ) : (
                  <Button title={t('home.startStep', { min: nextTask.minutes })} icon={<ArrowRight size={18} color={colors.primary} />} variant="inverse" onPress={() => openTask(nextTask, taskKey(pos.week, pos.day, nextTask.id))} />
                )}
                {!reentry && !paused ? (
                  <Pressable accessibilityRole="button" accessibilityLabel={t('home.short')} accessibilityHint={t('session.short.hint')} onPress={() => router.push('/session?short=1')} style={({ pressed }) => ({ minHeight: 44, alignSelf: 'center', justifyContent: 'center', paddingHorizontal: space[3], opacity: pressed ? 0.7 : 1 })}>
                    <Text variant="bodySmall" style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>{t('home.short')}</Text>
                  </Pressable>
                ) : null}
              </>
            ) : (
              <>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
                  <CheckCircle2 size={24} color="#FFFFFF" />
                  <Text variant="h2" style={{ color: '#FFFFFF' }}>{t('session.allDone.title')}</Text>
                </View>
                <Text variant="body" style={{ color: 'rgba(255,255,255,0.9)' }}>{t(maintenance ? 'home.maintenance.allDone' : 'home.today.allDone')}</Text>
                <Button variant="inverse" title={t('home.sleep')} icon={<MoonStar size={18} color={colors.primary} />} onPress={() => router.push('/sleep')} />
              </>
            )}
          </LinearGradient>
          <View style={{ backgroundColor: colors.card, paddingHorizontal: space[4], paddingVertical: space[2] }}>
            {paused ? null : background.map((task) => (
              <BackgroundSoundRow key={task.id} task={task} state={plan?.isDone(task) ? 'done' : 'idle'} onOpen={() => openTask(task, taskKey(pos.week, pos.day, task.id))} />
            ))}
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <Text variant="caption" tone="secondary">{t('home.today.tasks', { done: completion.done, total: completion.total })}</Text>
              <Pressable accessibilityRole="button" onPress={() => router.push('/program')} style={{ minHeight: 44, justifyContent: 'center' }}><Text variant="caption" tone="primary">{t('home.today.viewProgram')}</Text></Pressable>
            </View>
          </View>
        </View>
      ) : (
        <>
          <JourneyCard />
        </>
      )}

      {/* Patient round 2: the 10-second daily check-in is what shows on day 7 whether it helps. */}
      {program && pos && !finished && !paused ? <QuickCheckIn /> : null}

      {refresher && program?.refresherUntil ? (
        <Banner tone="info" title={t('home.refresher.title')} body={t('home.refresher.body', { date: formatDate(`${program.refresherUntil}T12:00:00`, locale) })} />
      ) : null}


      {/* Patient round 2: fewer equal choices in the first days — quick sound / sleep tiles and the weekly card from day 3. */}
      {!program || (pos && pos.dayIndex >= 2) ? (
      <View style={{ flexDirection: 'row', gap: space[3] }}>
        {tile(<AudioWaveform size={22} color={colors.primary} />, t('home.quickSound'), t('home.quickSound.short'), () => router.push('/sound/player?preset=enrichment'), colors.primarySoft)}
        {tile(<MoonStar size={22} color={colors.secondaryText} />, t('home.sleep'), t('home.sleep.short'), () => router.push('/sleep'), colors.secondarySoft)}
      </View>
      ) : null}

      {program && pos && pos.dayIndex >= 2 && weekDone != null && !finished ? (
        <Card title={t('home.weekly')} right={<Pressable accessibilityRole="button" onPress={() => router.push('/week-review')} style={{ minHeight: 44, justifyContent: 'center' }}><Text variant="caption" tone="primary">{t('week.open')}</Text></Pressable>}>
          <WeeklyGoalRing done={weekDone} goal={goal} />
        </Card>
      ) : null}

      {program ? (
        <Card onPress={() => router.push('/consult?report=1')} accessibilityLabel={t('consult.home.row')}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
            <View style={{ width: 44, height: 44, borderRadius: radius.md, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' }}><Stethoscope size={22} color={colors.primary} /></View>
            <View style={{ flex: 1 }}>
              <Text variant="bodyStrong">{t('consult.home.row')}</Text>
              <Text variant="caption" tone="secondary">{t('consult.home.rowSub')}</Text>
            </View>
            <ArrowRight size={18} color={colors.textMuted} />
          </View>
        </Card>
      ) : null}

      <Pressable accessibilityRole="button" accessibilityLabel={t('growth.crisis.link')} onPress={() => router.push('/crisis')} style={({ pressed }) => ({ alignSelf: 'center', minHeight: 44, justifyContent: 'center', paddingHorizontal: space[4], opacity: pressed ? 0.7 : 1 })}>
        <Text variant="bodySmall" tone="secondary" style={{ textDecorationLine: 'underline' }}>{t('growth.crisis.link')}</Text>
      </Pressable>
    </Screen>
  );
}
