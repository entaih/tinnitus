import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { DX_RETURN_ROUTE } from '@/hooks/useJourney';
import { useKeepAwake } from 'expo-keep-awake';
import * as Haptics from 'expo-haptics';
import { Play, RotateCcw } from 'lucide-react-native';
import { Banner, Button, Card, Chip, Disclaimer, EvidenceChip, OptionCard, Screen, Text, useCitation } from '@/components';
import { LogSlider } from '@/components/psycho';
import { useTheme } from '@/theme';
import { headphoneTestsAllowed } from '@/clinical/consult';
import { useT } from '@/i18n';
import { useSettings } from '@/store/settings';
import { mergedLatest, useClinical } from '@/store/clinical';
import { useAssessmentId } from '@/hooks/useProfile';
import type { Side } from '@/clinical/types';
import { soundEngine } from '@/audio/engine';
import { playSpecOnce, playToneOnce, sleep, stopAllOneShots } from '@/audio/psychoPlayer';
import type { SoundSpec } from '@/audio/sounds';
import {
  PITCH_START_PAIRS, applyLevelCap, capDbFor, choosePitch, dbToVolume, nbnLevelCompensationDb, notchedPresetEligible, octaveCandidates, octavesBetween,
  pitchBandwidthOctaves, pitchRunLength, resolveOctaveChoice, roundHz, shuffleCandidates, startPitchRun, summarisePitchRuns,
  type OctaveCandidate, type PitchPercept, type PitchRunState, type PitchSummary,
} from '@/audio/psychoacoustics';

type Phase = 'quick' | 'intro' | 'setup' | 'level' | 'afc' | 'octave' | 'adjust' | 'result';
type SoundType = PitchPercept;
const RUNS = 3;
const STIM_MS = 1500;
const INTER_MS = 400;
/** Comfortable presentation level for the NBN pair (dB re full scale, before the user cap). */
/** Ceiling of the presentation level (dB re full scale, before the user cap); −24 for sound-sensitive users. */
/**
 * Round 3 (audiologist): levels are RMS (dBFS). The narrow-band files are peak-normalised to 0.5 (RMS ≈ −18.7 dBFS), so
 * RMS_OFFSET_DB is added at presentation; before this the stimuli played ~19 dB below the nominal value.
 */
const RMS_OFFSET_DB = 18.7;
const AFC_LEVEL_DB = -25;
const AFC_LEVEL_DB_SENSITIVE = -35;
/** Round 2 (audiologist): the level step starts clearly quiet and moves in 3 dB steps. */
const LEVEL_START_DB = -40;
const LEVEL_STEP_DB = 4;
const LEVEL_PROBE_HZ = 1000;
type StartPair = readonly [number, number];

export default function PitchScreen() {
  useKeepAwake();
  const t = useT();
  /** `?from=dx`: opened from the diagnosis card; the result returns to the results screen (no chaining). */
  const from = useLocalSearchParams<{ from?: string }>().from;
  const fromDx = from === 'dx';
  /** `?from=consult` (v1.1): opened from the Tinnitus Doktoru report; the result returns to the report, which tunes the sound to it. */
  const fromConsult = from === 'consult';
  const { colors, space, radius } = useTheme();
  const maxVolume = useSettings((s) => s.maxVolume);
  const savePsycho = useClinical((s) => s.savePsycho);
  const assessmentId = useAssessmentId();
  const { open, sheet } = useCitation();

  // From the consultation (patient round 1): ear and sound type are already known — one short screen, then straight to the test.
  const consultHistory = fromConsult ? mergedLatest(useClinical.getState().assessments)?.history : undefined;
  const [phase, setPhase] = useState<Phase>(fromConsult ? 'quick' : 'intro');
  const [side, setSide] = useState<Side>(() => consultHistory?.side ?? 'both');
  const [soundType, setSoundType] = useState<SoundType>(() => (consultHistory?.character === 'hissing' ? 'hiss' : consultHistory?.character === 'buzzing' || consultHistory?.character === 'roaring' ? 'buzz' : 'tonal'));
  /** Round 3 (audiologist): one-sided tinnitus is matched in the other ear (contralateral matching). */
  const stimEar: 'left' | 'right' | undefined = side === 'left' ? 'right' : side === 'right' ? 'left' : undefined;
  /** Fine-tuned more than half an octave away from the test result: saved with low confidence (audiologist round 1). */
  const [adjustedFar, setAdjustedFar] = useState(false);
  /** Start pairs for the three runs, in random order (one pair per run: 1k/8k, 500/6k, 2k/10k). */
  const [pairs, setPairs] = useState<StartPair[]>(() => shuffleCandidates([...PITCH_START_PAIRS]));
  const [run, setRun] = useState<PitchRunState>(() => startPitchRun({ startPair: PITCH_START_PAIRS[0] }));
  const [runIndex, setRunIndex] = useState(0);
  const [runResults, setRunResults] = useState<number[]>([]);
  const [anchor, setAnchor] = useState<number | undefined>(undefined);
  const [octaveChecked, setOctaveChecked] = useState(false);
  const [playing, setPlaying] = useState<'a' | 'b' | number | null>(null);
  const [canChoose, setCanChoose] = useState(false);
  const [candidates, setCandidates] = useState<OctaveCandidate[]>([]);
  const [summary, setSummary] = useState<PitchSummary | null>(null);
  const [adjustHz, setAdjustHz] = useState(4000);
  const [method, setMethod] = useState<'afc' | 'adjust'>('afc');
  const [finalHz, setFinalHz] = useState<number | null>(null);
  const [capped, setCapped] = useState(false);
  const [saved, setSaved] = useState(false);

  const seq = useRef(0);
  // Round 2 (audiologist): the user sets the level first ("as loud as my tinnitus"), capped lower for sound-sensitive users.
  const sensitive = !!mergedLatest(useClinical.getState().assessments)?.history?.soundSensitivity;
  // Round 4 (audiologist): the ceiling also respects the user's volume cap (else the top steps all sounded the same).
  const ceilingDb = Math.min(sensitive ? AFC_LEVEL_DB_SENSITIVE : AFC_LEVEL_DB, capDbFor(maxVolume) - RMS_OFFSET_DB - 3);
  const [baseDb, setBaseDb] = useState(LEVEL_START_DB);
  const level = applyLevelCap(Math.min(baseDb, ceilingDb), maxVolume);
  useEffect(() => { if (level.capped) setCapped(true); }, [level.capped]);

  const stopAll = useCallback(() => { seq.current++; stopAllOneShots(); void soundEngine.stopAll(); }, []);
  useEffect(() => () => stopAll(), [stopAll]);

  const pairFor = (i: number): StartPair => pairs[i % pairs.length];
  // Round 4 (audiologist): a half-octave noise band cannot be resolved to a semitone — stop at ¼ octave for noise-like percepts.
  const octaves = pitchBandwidthOctaves(soundType);
  const minIntervalOctaves = octaves >= 0.5 ? 1 / 4 : 1 / 12;
  const runOptsFor = (i: number, anchorHz = anchor) => (anchorHz != null ? { anchorHz, minIntervalOctaves } : { startPair: pairFor(i), minIntervalOctaves });
  const runOpts = runOptsFor(runIndex);
  const stepsPerRun = pitchRunLength(anchor != null ? 1 : octavesBetween(...pairFor(runIndex)), minIntervalOctaves);

  /**
   * Narrowband burst at `hz`: bandwidth follows the percept (1/3 oct tonal, 1/2 oct noise-like) and the level
   * is RMS-compensated per centre frequency because the renderer normalises to peak, not RMS.
   */
  const playNbn = useCallback((hz: number) => {
    const spec: SoundSpec = { kind: 'narrowband', color: 'white', centerHz: Math.round(hz), octaves, seconds: Math.ceil(STIM_MS / 1000) + 0.5, ...(stimEar ? { ear: stimEar } : {}) };
    const presented = applyLevelCap(level.levelDb + RMS_OFFSET_DB + nbnLevelCompensationDb(hz), maxVolume).levelDb;
    return playSpecOnce(spec, STIM_MS, dbToVolume(presented));
  }, [level.levelDb, maxVolume, octaves, stimEar]);

  /** Play A then B; enable the buttons afterwards. */
  const playPair = useCallback(async (state: PitchRunState) => {
    const my = ++seq.current;
    stopAllOneShots();
    setCanChoose(false);
    try {
      setPlaying('a');
      const ha = await playNbn(state.a);
      await ha.finished;
      if (my !== seq.current) return;
      await sleep(INTER_MS);
      if (my !== seq.current) return;
      setPlaying('b');
      const hb = await playNbn(state.b);
      await hb.finished;
    } catch (e) { console.warn(e); }
    if (my !== seq.current) return;
    setPlaying(null);
    setCanChoose(true);
  }, [playNbn]);

  /** Plays the 1 kHz level probe (same narrow-band stimulus as the test) at `db`. */
  const probe = async (db: number) => {
    const my = ++seq.current;
    stopAllOneShots();
    try {
      const spec: SoundSpec = { kind: 'narrowband', color: 'white', centerHz: LEVEL_PROBE_HZ, octaves, seconds: Math.ceil(STIM_MS / 1000) + 0.5, ...(stimEar ? { ear: stimEar } : {}) };
      const presented = applyLevelCap(Math.min(db, ceilingDb) + RMS_OFFSET_DB + nbnLevelCompensationDb(LEVEL_PROBE_HZ), maxVolume).levelDb;
      const h = await playSpecOnce(spec, STIM_MS, dbToVolume(presented));
      await h.finished;
    } catch (e) { console.warn(e); }
    if (my !== seq.current) return;
  };
  const startLevel = () => { setPhase('level'); void probe(baseDb); };
  const stepLevel = (delta: number) => {
    const next = Math.max(LEVEL_START_DB - 20, Math.min(ceilingDb, baseDb + delta));
    setBaseDb(next);
    void probe(next);
  };

  const beginRuns = (anchorHz?: number) => {
    setAnchor(anchorHz);
    setRunIndex(0);
    setRunResults([]);
    const nextPairs = shuffleCandidates([...PITCH_START_PAIRS]);
    setPairs(nextPairs);
    const s = startPitchRun(anchorHz != null ? { anchorHz } : { startPair: nextPairs[0] });
    setRun(s);
    setPhase('afc');
    void playPair(s);
  };

  const choose = (choice: 'a' | 'b') => {
    if (!canChoose) return;
    void Haptics.selectionAsync();
    const next = choosePitch(run, choice, runOpts);
    if (!next.done) { setRun(next); void playPair(next); return; }
    const results = [...runResults, next.estimateHz!];
    setRunResults(results);
    if (runIndex + 1 < RUNS) {
      const s = startPitchRun(runOptsFor(runIndex + 1));
      setRunIndex(runIndex + 1);
      setRun(s);
      void playPair(s);
      return;
    }
    const raw = summarisePitchRuns(results);
    // Audiologist round 1: runs re-started from an anchor after the octave check converge artificially — never "high".
    const sum = anchor != null && raw.confidence === 'high' ? { ...raw, confidence: 'medium' as const } : raw;
    setSummary(sum);
    if (!octaveChecked) {
      setCandidates(shuffleCandidates(octaveCandidates(sum.estimateHz)));
      setCanChoose(false);
      setPhase('octave');
    } else {
      setAdjustHz(sum.estimateHz);
      setPhase('adjust');
    }
  };

  const playCandidates = useCallback(async (list: OctaveCandidate[]) => {
    const my = ++seq.current;
    stopAllOneShots();
    setCanChoose(false);
    try {
      for (let i = 0; i < list.length; i++) {
        setPlaying(i);
        const h = await playNbn(list[i].hz);
        await h.finished;
        if (my !== seq.current) return;
        await sleep(INTER_MS);
        if (my !== seq.current) return;
      }
    } catch (e) { console.warn(e); }
    if (my !== seq.current) return;
    setPlaying(null);
    setCanChoose(true);
  }, [playNbn]);

  useEffect(() => { if (phase === 'octave' && candidates.length) void playCandidates(candidates); }, [phase, candidates, playCandidates]);

  const chooseOctave = (c: OctaveCandidate) => {
    if (!canChoose || !summary) return;
    setOctaveChecked(true);
    const r = resolveOctaveChoice(summary.estimateHz, c);
    if (r.rerun) { beginRuns(r.anchorHz); return; }
    setAdjustHz(summary.estimateHz);
    setPhase('adjust');
  };

  const preview = async (hz: number) => {
    const my = ++seq.current;
    stopAllOneShots();
    setPlaying('a');
    try {
      const h = await playToneOnce(hz, { ms: 1000, levelDb: applyLevelCap(Math.min(baseDb, ceilingDb) + 3, maxVolume).levelDb, warble: true, ...(stimEar ? { channel: stimEar } : {}) });
      await h.finished;
    } catch (e) { console.warn(e); }
    if (my === seq.current) setPlaying(null);
  };

  const finishWith = (hz: number, m: 'afc' | 'adjust') => {
    stopAll(); setFinalHz(hz); setMethod(m); setPhase('result');
    setAdjustedFar(m === 'adjust' && !!summary && Math.abs(Math.log2(hz / summary.estimateHz)) > 0.5);
  };

  const save = () => {
    if (!finalHz || !summary || saved) return;
    savePsycho(assessmentId, { pitchHz: Math.round(finalHz), pitchConfidence: adjustedFar ? 'low' : summary.confidence });
    setSaved(true);
  };

  const restart = () => { stopAll(); setOctaveChecked(false); setSummary(null); setFinalHz(null); setSaved(false); setAdjustedFar(false); setPhase(fromConsult ? 'quick' : 'setup'); };

  const choiceBtn = (label: string, a11y: string, active: boolean, onPress: () => void) => (
    <Pressable
      accessibilityRole="button" accessibilityLabel={a11y} accessibilityState={{ disabled: !canChoose, selected: active }}
      disabled={!canChoose} onPress={onPress}
      style={({ pressed }) => ({ flex: 1, height: 120, borderRadius: radius.xl, alignItems: 'center', justifyContent: 'center', borderWidth: 2,
        borderColor: active ? colors.primary : colors.border, backgroundColor: canChoose ? (pressed ? colors.primaryPressed : colors.primary) : active ? colors.primarySoft : colors.card })}
    >
      <Text variant="display" style={{ color: canChoose ? colors.onPrimary : active ? colors.primary : colors.textMuted }}>{label}</Text>
    </Pressable>
  );

  // Round 10 (audiologist): headphone tests cannot be started while an audiogram/doctor must come first.
  if (!headphoneTestsAllowed(mergedLatest(useClinical.getState().assessments))) {
    return (
      <Screen>
        <Banner tone="warning" title={t('psy.audiogramFirst')} />
        <Button variant="ghost" title={t('common.back')} onPress={() => router.back()} />
      </Screen>
    );
  }
  return (
    <Screen>
      <Stack.Screen options={{ title: t('psy.pitch.title') }} />
      {headphoneTestsAllowed(mergedLatest(useClinical.getState().assessments)) ? null : <Banner tone="warning" title={t('psy.audiogramFirst')} />}

      {phase === 'quick' && (
        <>
          <Text variant="h1">{t('psy.pitch.quick.title')}</Text>
          <Text variant="body" style={{ fontSize: 19, lineHeight: 28 }}>{t('psy.pitch.quick.body')}</Text>
          {stimEar ? <Text variant="bodyStrong">{t('psy.pitch.otherEar', { ear: t(`psy.pitch.ear.${stimEar}`) })}</Text> : null}
          <Button title={t('common.start')} onPress={startLevel} />
        </>
      )}

      {phase === 'intro' && (
        <>
          <Text variant="h1">{t('psy.pitch.title')}</Text>
          <Banner tone="info" title={t('psy.headphones')} />
          <Text variant="body" tone="secondary">{t('psy.pitch.intro.body')}</Text>
          <Card><Text variant="body">{t('psy.pitch.intro.nbn')}</Text></Card>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
            <EvidenceChip level="rct" onPress={() => open('vielsmeier2020')} />
            <Text variant="caption" tone="secondary" style={{ flex: 1 }}>{t('psy.pitch.evidence')}</Text>
          </View>
          <Button title={t('common.continue')} onPress={() => setPhase('setup')} />
        </>
      )}

      {phase === 'setup' && (
        <>
          <Text variant="h2">{t('psy.pitch.side.title')}</Text>
          {(['left', 'right', 'both', 'head'] as Side[]).map((s) => (
            <OptionCard key={s} label={t(`psy.pitch.side.${s}`)} selected={side === s} onPress={() => setSide(s)} />
          ))}
          <Text variant="h2" style={{ marginTop: space[2] }}>{t('psy.pitch.type.title')}</Text>
          {(['tonal', 'hiss', 'buzz', 'multiple'] as SoundType[]).map((s) => (
            <OptionCard key={s} label={t(`psy.pitch.type.${s}`)} hint={s === 'multiple' ? t('psy.pitch.type.multiple.hint') : undefined} selected={soundType === s} onPress={() => setSoundType(s)} />
          ))}
          <Text variant="caption" tone="muted">{t(octaves < 0.4 ? 'psy.pitch.bw.third' : 'psy.pitch.bw.half')}</Text>
          <Button title={t('common.start')} onPress={startLevel} />
        </>
      )}

      {phase === 'level' && (
        <>
          <Text variant="h2">{t('psy.pitch.level.title')}</Text>
          {stimEar ? <Text variant="bodyStrong">{t('psy.pitch.otherEar', { ear: t(`psy.pitch.ear.${stimEar}`) })}</Text> : null}
          <Text variant="body" style={{ fontSize: 19, lineHeight: 28 }}>{t('psy.pitch.level.body')}</Text>
          <View style={{ flexDirection: 'row', gap: space[3] }}>
            <View style={{ flex: 1 }}><Button variant="secondary" title={t('psy.pitch.level.down')} disabled={baseDb <= LEVEL_START_DB - 20} onPress={() => stepLevel(-LEVEL_STEP_DB)} /></View>
            <View style={{ flex: 1 }}><Button variant="secondary" title={t('psy.pitch.level.up')} disabled={baseDb >= ceilingDb} onPress={() => stepLevel(LEVEL_STEP_DB)} /></View>
          </View>
          {baseDb >= ceilingDb ? <Text variant="bodySmall" tone="secondary">{t('psy.capped')}</Text> : null}
          <Button variant="ghost" title={t('psy.listenAgain')} icon={<RotateCcw size={18} color={colors.primary} />} onPress={() => void probe(baseDb)} />
          <Button title={t('psy.pitch.level.ok')} onPress={() => { stopAll(); beginRuns(undefined); }} />
        </>
      )}

      {phase === 'afc' && (
        <>
          <Text variant="overline" tone="secondary">{t('psy.pitch.afc.run', { run: runIndex + 1, step: Math.min(run.step + 1, stepsPerRun), n: stepsPerRun })}</Text>
          <View style={{ height: 4, borderRadius: radius.full, backgroundColor: colors.primaryTrack }}>
            <View style={{ width: `${Math.round(((runIndex * stepsPerRun + run.step) / (RUNS * stepsPerRun)) * 100)}%`, height: 4, borderRadius: radius.full, backgroundColor: colors.primary }} />
          </View>
          {capped ? <Banner tone="info" title={t('psy.capped')} /> : null}
          <Text variant="h2" center style={{ marginTop: space[4] }}>{t('psy.pitch.afc.question')}</Text>
          <Text variant="caption" tone="secondary" center>{t('psy.pitch.afc.hint')}</Text>
          {stimEar ? <Text variant="caption" tone="secondary" center>{t('psy.pitch.otherEarShort', { ear: t(`psy.pitch.ear.${stimEar}`) })}</Text> : null}
          <Text variant="bodySmall" tone="secondary" center accessibilityLiveRegion="polite">
            {playing === 'a' ? t('psy.pitch.afc.playingA') : playing === 'b' ? t('psy.pitch.afc.playingB') : canChoose ? t('psy.pitch.afc.choose') : ' '}
          </Text>
          <View style={{ flexDirection: 'row', gap: space[3] }}>
            {choiceBtn(t('psy.pitch.afc.a'), t('psy.pitch.afc.a11yA'), playing === 'a', () => choose('a'))}
            {choiceBtn(t('psy.pitch.afc.b'), t('psy.pitch.afc.a11yB'), playing === 'b', () => choose('b'))}
          </View>
          <Button variant="secondary" title={t('psy.listenAgain')} disabled={playing != null} icon={<RotateCcw size={18} color={colors.primary} />} onPress={() => void playPair(run)} />
          <Button variant="ghost" title={t('psy.stopTest')} onPress={restart} />
        </>
      )}

      {phase === 'octave' && summary && (
        <>
          <Text variant="h2">{t('psy.pitch.octave.title')}</Text>
          <Text variant="body" tone="secondary">{t('psy.pitch.octave.body')}</Text>
          {anchor != null ? <Banner tone="info" title={t('psy.pitch.octave.rerun')} /> : null}
          <Text variant="bodySmall" tone="secondary" center accessibilityLiveRegion="polite">{typeof playing === 'number' ? t('psy.pitch.octave.playing', { n: playing + 1 }) : ' '}</Text>
          {candidates.map((c, i) => (
            <OptionCard key={c.relation} label={t('psy.pitch.octave.opt', { n: i + 1 })} selected={playing === i} onPress={() => chooseOctave(c)} />
          ))}
          <Button variant="secondary" title={t('psy.listenAgain')} disabled={playing != null} icon={<RotateCcw size={18} color={colors.primary} />} onPress={() => void playCandidates(candidates)} />
        </>
      )}

      {phase === 'adjust' && summary && (
        <>
          <Text variant="h2">{t('psy.pitch.adjust.title')}</Text>
          <Text variant="body" tone="secondary">{t('psy.pitch.adjust.body')}</Text>
          <Card>
            <LogSlider value={adjustHz} onChange={setAdjustHz} onCommit={(hz) => void preview(hz)} accessibilityLabel={t('psy.pitch.adjust.a11y')} />
            <Button variant="secondary" title={t('psy.pitch.adjust.preview')} icon={<Play size={18} color={colors.primary} />} onPress={() => void preview(adjustHz)} />
          </Card>
          <Button title={t('psy.pitch.adjust.use')} onPress={() => finishWith(adjustHz, 'adjust')} />
          <Button variant="ghost" title={t('psy.pitch.adjust.skip')} onPress={() => finishWith(summary.estimateHz, 'afc')} />
        </>
      )}

      {phase === 'result' && summary && finalHz != null && (
        <>
          <Text variant="h1">{t('psy.pitch.result.title')}</Text>
          <Card>
            <Text variant="numeric">{roundHz(finalHz).toLocaleString('tr-TR')} Hz</Text>
            {fromConsult ? null : <Text variant="bodySmall" tone="secondary">{t('psy.pitch.result.band', { lo: roundHz(summary.lowHz), hi: roundHz(summary.highHz) })}</Text>}
            <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
              <Chip tone={summary.confidence === 'high' ? 'success' : summary.confidence === 'medium' ? 'primary' : 'warning'} label={t('psy.pitch.result.conf', { c: t(`psy.pitch.conf.${summary.confidence}`) })} />
              <Chip label={t('psy.pitch.result.method', { m: t(`psy.pitch.method.${method}`) })} />
              <Chip label={t(`psy.pitch.side.${side}`)} />
            </View>
            {summary.confidence === 'low' || adjustedFar ? <Text variant="bodySmall" tone="warning">{t('psy.pitch.result.lowHint')}</Text> : null}
            {fromConsult ? null : <Text variant="bodySmall" tone="secondary">{t('psy.pitch.result.protocol', { oct: octaves < 0.4 ? '1/3' : '1/2' })}</Text>}
          </Card>
          {fromConsult ? null : notchedPresetEligible(finalHz, summary.confidence)
            ? <Text variant="bodySmall" tone="secondary">{t('psy.pitch.result.use')}</Text>
            : <Banner tone="info" title={t('psy.pitch.result.notchedLocked')} body={t(finalHz > 8000 ? 'psy.pitch.result.notchedLocked.high' : 'psy.pitch.result.notchedLocked.low')} />}
          {fromConsult ? null : (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
              <EvidenceChip level="rct" onPress={() => open('wunderlich2015')} />
              <Text variant="caption" tone="secondary" style={{ flex: 1 }}>{t('psy.pitch.evidence')}</Text>
            </View>
          )}
          {/* Opened from the diagnosis card (?from=dx): back to the results with the "kesinlik arttı" banner instead of chaining the loudness match. */}
          <Button title={fromConsult ? t('consult.backToDoctor') : fromDx ? t('dx.backToResults') : saved ? t('psy.pitch.continueLoudness') : t('psy.saveContinue')} onPress={() => { save(); router.replace(fromConsult ? '/consult?report=1&pitched=1' : fromDx ? DX_RETURN_ROUTE : `/assess/loudness?hz=${Math.round(finalHz)}`); }} />
          {fromConsult ? null : <Button variant="secondary" title={t('common.save')} disabled={saved} onPress={save} />}
          <Button variant="ghost" title={t('psy.redo')} onPress={restart} />
          {fromConsult ? null : <Disclaimer />}
        </>
      )}
      {sheet}
    </Screen>
  );
}
