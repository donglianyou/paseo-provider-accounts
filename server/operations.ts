import operations from "../shared/operations.json";

type TimerName = keyof typeof operations.timers;

// Background jobs are independent from the HTTP listener. An invalid override
// must not stop account management or silently create a busy loop.
export function accountTimer(key: TimerName, env: NodeJS.ProcessEnv = process.env) {
  const { env: name, min, initial, max } = operations.timers[key];
  const raw = env[name]?.trim();
  if (!raw) return initial;
  const value = Number(raw);
  if (Number.isSafeInteger(value) && value >= min && value <= max) return value;
  console.warn("Invalid " + name + ". Using the built-in interval.");
  return initial;
}
