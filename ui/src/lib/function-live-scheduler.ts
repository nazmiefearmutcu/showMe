/** Coalesce identical visible panels onto a single revalidation deadline. */
type Schedule = { timer?: ReturnType<typeof setTimeout>; dueAt: number; listeners: Set<() => void> };
const schedules = new Map<string, Schedule>();

function arm(key: string, schedule: Schedule) {
  schedule.timer = setTimeout(() => {
    if (schedules.get(key) !== schedule) return;
    schedules.delete(key);
    // React batches these ticks; runFunction shares the resulting request.
    for (const listener of schedule.listeners) listener();
  }, Math.max(0, schedule.dueAt - Date.now()));
}

export function scheduleFunctionUpdate(key: string, delay: number, update: () => void): () => void {
  let schedule = schedules.get(key);
  const dueAt = Date.now() + Math.max(0, delay);
  if (!schedule) {
    const listeners = new Set<() => void>();
    schedule = { dueAt, listeners };
    schedules.set(key, schedule);
    arm(key, schedule);
  } else if (dueAt < schedule.dueAt) {
    clearTimeout(schedule.timer);
    schedule.dueAt = dueAt;
    arm(key, schedule);
  }
  schedule.listeners.add(update);
  const current = schedule;
  return () => {
    current.listeners.delete(update);
    if (current.listeners.size === 0 && schedules.get(key) === current) {
      clearTimeout(current.timer);
      schedules.delete(key);
    }
  };
}
