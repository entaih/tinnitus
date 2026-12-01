import React, { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { CheckCircle2 } from 'lucide-react-native';
import { Screen, Text, Button, Card } from '@/components';
import { VolumeSlider, mixer, useSoundEngine } from '@/components/sound';
import { useTheme } from '@/theme';
import { useT } from '@/i18n';
import { useSettings } from '@/store/settings';
import { useMixingPoint } from '@/audio/mixingPoint';
import { useClinical } from '@/store/clinical';
import { programPosition, taskKey as keyOf, tasksForDay } from '@/clinical/program';
import { openTask } from '@/components/home/openTask';

/** Round 2 (audiologist): start clearly quiet; save −1.5 dB below the blend point (×0.84), never 0. */
const START = 0.04;
const SAVE_FACTOR = 0.84;
const MIN_LEVEL = 0.01;

type Step = 'intro' | 'calibrate' | 'done';

export default function MixingPointScreen() {
  const { colors, space } = useTheme();
  const t = useT();
  const router = useRouter();
  const maxVolume = useSettings((s) => s.maxVolume);
  const mp = useMixingPoint();
  const eng = useSoundEngine();
  const { taskKey } = useLocalSearchParams<{ taskKey?: string }>();
  const completeTask = useClinical((s) => s.completeTask);
  const [step, setStep] = useState<Step>('intro');
  const [saved, setSaved] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const keepPlaying = useRef(false);

  useEffect(() => () => { if (!keepPlaying.current) void mixer.stopAll(); }, []);

  const begin = async () => {
    setLoading(true);
    try {
      await mixer.load([{ id: 'noise.pink', spec: { kind: 'noise', color: 'pink' }, level: 1 }], Math.min(START, maxVolume), null, 'player.preset.enrichment', 'noise.pink');
      setStep('calibrate');
    } finally { setLoading(false); }
  };
  // Round 10 (patients): opened as today's task, the quiet sound starts at once (the steps are on the next screen).
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || typeof taskKey !== 'string' || !taskKey) return;
    autoStarted.current = true;
    void begin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskKey]);

  const blends = async () => {
    const level = Math.max(MIN_LEVEL, Math.round(eng.master * SAVE_FACTOR * 100) / 100);
    mixer.setMaster(level);
    await mp.set(level);
    // Patient round 2: the day-1 step counts as done the moment the level is saved (Home stops asking for it again).
    if (typeof taskKey === 'string' && taskKey) completeTask(taskKey);
    setSaved(level);
    setStep('done');
  };
  /** Continue into today's background sound task (so its minutes count), else the plain player. */
  const goPlayer = () => {
    keepPlaying.current = true;
    const p = useClinical.getState().program;
    if (p) {
      const pos = programPosition(p);
      const bg = tasksForDay(p, pos.week, pos.day).find((x) => x.type === 'sound' && x.route.startsWith('/sound/player'));
      if (bg) { router.back(); openTask(bg, keyOf(pos.week, pos.day, bg.id)); return; }
    }
    router.replace({ pathname: '/sound/player', params: { preset: 'enrichment' } });
  };
  const finish = () => { void mixer.stopAll(); router.back(); };

  return (
    <>
      <Stack.Screen options={{ title: t('mixing.title') }} />
      <Screen>
        {step === 'intro' ? (
          <>
            <Text variant="h1">{t('mixing.title')}</Text>
            <Text variant="body">{t('mixing.intro1')}</Text>
            <Text variant="body">{t('mixing.intro2')}</Text>
            {mp.value != null ? <Text variant="bodySmall" tone="secondary">{t('mixing.current', { pct: Math.round(mp.value * 100) })}</Text> : null}
            <Text variant="bodySmall" tone="secondary">{t('mixing.headphones')}</Text>
            <Button title={t('mixing.startSound')} onPress={() => void begin()} loading={loading} />
          </>
        ) : null}

        {step === 'calibrate' ? (
          <>
            <Text variant="overline" tone="secondary">{t('mixing.stepLabel', { n: 1 })}</Text>
            <Text variant="h2">{t('mixing.raiseTitle')}</Text>
            <Text variant="body">{t('mixing.raiseBody')}</Text>
            <Card>
              <VolumeSlider label={t('player.volume')} value={eng.master} onChange={(v) => mixer.setMaster(v)} cap={maxVolume} />
            </Card>
            <Text variant="bodySmall" tone="secondary">{t('mixing.neverLoud')}</Text>
            <Button title={t('mixing.blendsNow')} onPress={() => void blends()} disabled={!eng.hasLayers} />
            <Button variant="ghost" title={t('common.cancel')} onPress={finish} />
          </>
        ) : null}

        {step === 'done' ? (
          <>
            <View style={{ alignItems: 'center', gap: space[3], paddingVertical: space[4] }}>
              <CheckCircle2 size={56} color={colors.success} />
              <Text variant="h2" center>{t('mixing.savedTitle')}</Text>
              <Text variant="numeric">{Math.round((saved ?? 0) * 100)} %</Text>
              <Text variant="body" center>{t('mixing.savedBody')}</Text>
            </View>
            <Button title={t('mixing.goPlayer')} onPress={goPlayer} />
            <Button variant="ghost" title={t('common.done')} onPress={finish} />
          </>
        ) : null}
      </Screen>
    </>
  );
}
