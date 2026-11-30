import { useClinical } from '@/store/clinical';
import { localDateISO, tasksForDay } from '@/clinical/program';

/** Round 5: minutes of sound logged today (local calendar day) for one programme task. */
export function loggedMinutesToday(taskKey: string): number {
  const day = localDateISO(new Date());
  return useClinical.getState().sessions
    .filter((s) => s.type === 'sound' && localDateISO(new Date(s.date)) === day && (s.detail ?? '').includes(`"taskKey":"${taskKey}"`))
    .reduce((n, s) => n + s.minutes, 0);
}

/** Completes a sound task once today's logged minutes reach its target (used wherever sound minutes are logged). */
export function completeSoundTaskIfReached(taskKey: string | null): void {
  if (!taskKey) return;
  const st = useClinical.getState();
  const p = st.program;
  const m = /^(\d+)-(\d+)-(.+)$/.exec(taskKey);
  if (!p || !m || p.completed[taskKey]) return;
  const task = tasksForDay(p, Number(m[1]), Number(m[2])).find((x) => x.id === m[3]);
  if (task && loggedMinutesToday(taskKey) >= task.minutes) st.completeTask(taskKey);
}
