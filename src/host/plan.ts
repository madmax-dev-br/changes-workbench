import { quote, type RunConfiguration } from "./runs";

/** One shell step of what a Run (or Debug, or Build) executes. */
export interface PlanStep {
  label: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
}
export interface Plan {
  steps: PlanStep[];
  /** Before-launch steps left out, with the reason (shown once in the terminal). */
  skipped: string[];
}

/**
 * The configuration's "Before launch" steps, expanded like IntelliJ does (a referenced
 * configuration brings its own steps), followed by `main`.
 */
export function plan(
  run: RunConfiguration,
  all: RunConfiguration[],
  main?: Omit<PlanStep, "label"> & { label?: string },
  seen = new Set<string>(),
): Plan {
  const result: Plan = { steps: [], skipped: [] };
  seen.add(run.name);
  for (const step of run.before ?? []) {
    if (step.skipped) {
      if (!step.skipped.startsWith("Included"))
        result.skipped.push(`${step.label}: ${step.skipped}`);
      continue;
    }
    if (step.config) {
      const other = all.find((r) => r.name === step.config);
      if (!other) {
        result.skipped.push(`${step.label}: no configuration with that name.`);
        continue;
      }
      if (seen.has(other.name)) {
        result.skipped.push(`${step.label}: it would run itself again.`);
        continue;
      }
      if (!other.command) {
        result.skipped.push(`${step.label}: ${other.reason ?? "it cannot run here."}`);
        continue;
      }
      const inner = plan(other, all, undefined, seen);
      result.steps.push(...inner.steps, {
        label: other.name,
        command: other.command,
        cwd: other.cwd,
        env: other.env,
      });
      result.skipped.push(...inner.skipped);
      continue;
    }
    if (step.command)
      result.steps.push({
        label: step.label,
        command: step.command,
        cwd: step.cwd ?? run.cwd,
        env: step.env ?? {},
      });
  }
  if (main)
    result.steps.push({ label: main.label ?? run.name, ...main });
  return result;
}

/** A POSIX `sh -c` script that runs the steps in order and stops at the first failure. */
export function script(p: Plan) {
  const lines: string[] = [];
  for (const note of p.skipped)
    lines.push(`printf '\\033[33m⚠ Skipped %s\\033[0m\\n' ${quote(note)}`);
  const many = p.steps.length > 1;
  for (const step of p.steps) {
    const env = Object.entries(step.env)
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `export ${k}=${quote(v)}`);
    const banner = many
      ? `printf '\\n\\033[1;36m▶ %s\\033[0m\\n' ${quote(step.label)} && `
      : "";
    lines.push(`${banner}(cd ${quote(step.cwd)} && ${[...env, step.command].join(" && ")})`);
  }
  return lines.join(" && \\\n");
}

/** The same for Windows `cmd /c`. */
export function windowsScript(p: Plan) {
  return p.steps
    .map((step) => {
      const env = Object.entries(step.env).map(([k, v]) => `set "${k}=${v}"`);
      return [`cd /d "${step.cwd}"`, ...env, step.command].join(" && ");
    })
    .join(" && ");
}
