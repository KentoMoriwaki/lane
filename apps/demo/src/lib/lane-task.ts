import type { Lane, LaneKeyOf } from "use-lane";
import type { Task } from "@/server/api";

// The API stamps every task edit with a UTC ISO timestamp. Compare each
// cached copy independently, including copies still loading when a save lands.
function canReplaceTask(held: Task, saved: Task): boolean {
  return held.id === saved.id && held.updatedAt <= saved.updatedAt;
}

export function publishTaskDetail(lane: Lane, key: LaneKeyOf<Task>, task: Task) {
  // An edit from a row can be the first value for this detail key.
  return (
    lane.update(key, (held) => (canReplaceTask(held, task) ? task : held)) ??
    lane.set(key, task)
  );
}

export function replaceTaskInList(tasks: Task[], task: Task): Task[] {
  const matches = (row: Task) => canReplaceTask(row, task);
  if (!tasks.some(matches)) return tasks;
  return tasks.map((row) => (matches(row) ? task : row));
}
