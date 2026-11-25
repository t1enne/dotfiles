/**
 * Jev pre-delegation launch-tier router.
 *
 * Before each single-child pi-subagents delegation that does not already pin
 * a model, rate the task's difficulty with TypeSafe's Jev 1.13 classifier via
 * OpenRouter (a 1-5 score question) and inject the mapped launch tier — a
 * provider-qualified `provider/id:level` entry from TIERS — into the child's
 * model field. Tier rows are validated once per process against the model
 * catalog: unsupported levels clamp to the nearest supported level (prefer
 * higher) and unknown models drop with a console.error, falling through to the
 * next tier. Scripted and `workflow: "parallel"` paths are out of scope.
 *
 * Fails open: any error leaves the tool input untouched and never blocks.
 * Kill switch: `PI_JEV_DISABLE=1`.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const CONFIG = {
  enabled: true,
  judgeProvider: "openrouter",
  judgeId: "typesafe/jev-1.13",
  /** Difficulty used when the judge fails; clamped by per-agent floors. */
  fallbackTier: 3 as Difficulty,
  confidenceFloor: 0.5,
  /** Thinking-level floors per agent: raise the mapped level if below. Model choice from the map stands. */
  floors: { reviewer: "max", worker: "low" } as Record<string, Level>,
  timeoutMs: 15_000,
  cacheMax: 64,
  concurrency: 4,
};

/** Difficulty (1-5) -> launch tier. Provider-qualified ids from settings.json enabledModels, `:level` suffix. */
export const TIERS: Record<1 | 2 | 3 | 4 | 5, string> = {
  1: "opencode-go/deepseek-v4.1-flash:off", // trivial mechanical: echo, list, rename
  2: "opencode-go/deepseek-v4.1-flash:low", // bounded recon, small well-specified edits
  3: "opencode-go/glm-5.3-flash:medium", // routine multi-file work, standard review/refactor
  4: "opencode-go/glm-5.3:high", // design, cross-cutting, hard debugging, security
  5: "opencode-go/glm-5.3:max", // deep research/redesign with explicit completion criteria
};

export const LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type Level = (typeof LEVELS)[number];
export type Difficulty = 1 | 2 | 3 | 4 | 5;

/** Score-question criteria, lowest difficulty first; the answer's `score` indexes this list (0-4). */
export const SCORE_CRITERIA = [
  "Trivial mechanical action, no judgment (echo, list, rename)",
  "Bounded recon or a small well-specified edit",
  "Well-scoped implementation, review, or refactor: clear spec, clear success criteria, however detailed or long the instructions; multi-file is fine",
  "Genuinely open-ended or high-stakes: design from scratch, cross-cutting risk, security-sensitive, or hard debugging with unknown cause",
  "Deep research or whole-system redesign needing exploration, tradeoff analysis, and judgment; no single obvious path even for an expert",
] as const;

export const SCORE_INSTRUCTIONS =
  "Rate the difficulty of the delegate task in state.task for the delegate persona state.agent, 1 (trivial) to 5 (hardest). Instruction length or detail does not itself raise difficulty; judge the problem, not the prose.";

/** One validated tier row. */
export type Entry = { provider: string; id: string; level: Level };
/** Final launch decision for one kid. */
type Outcome = { entry: Entry; why: string };
/** Judged difficulty, or the reason the judge failed. */
type Judgement =
  { cached: boolean; d: Difficulty; confidence: number } | { fail: string };

/** LRU keyed `${agent}\0${task}` storing judged scores (0-4) only; fallbacks never land here. */
const cache = new Map<string, number>();
/** Validated tier table, built on first use. loadTiers guarantees it non-empty. */
let tiers: ReadonlyMap<Difficulty, Entry> | undefined;

function remember(agent: string, task: string, score: number): void {
  const key = agent + "\u0000" + task;
  cache.delete(key);
  cache.set(key, score);
  if (cache.size > CONFIG.cacheMax) cache.delete(cache.keys().next().value!);
}

/** "provider/id:level" -> parts; provider is the segment before the first "/" (tier ids never contain "/"). */
export function parseTier(raw: string): Entry | null {
  const colon = raw.lastIndexOf(":");
  const slash = raw.indexOf("/");
  if (slash <= 0 || colon <= slash + 1) return null;
  const level = raw.slice(colon + 1);
  if (!(LEVELS as readonly string[]).includes(level)) return null;
  return {
    provider: raw.slice(0, slash),
    id: raw.slice(slash + 1, colon),
    level: level as Level,
  };
}

/** Supported levels per pi-ai semantics: a null map entry is unsupported, xhigh/max need an explicit
 * mapping, non-reasoning models only support "off". */
export function supportedLevels(m: {
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}): Level[] {
  if (!m.reasoning) return ["off"];
  const out: Level[] = [];
  for (const level of LEVELS) {
    const mapped = m.thinkingLevelMap?.[level];
    if (mapped === null) continue;
    if ((level === "xhigh" || level === "max") && mapped === undefined)
      continue;
    out.push(level);
  }
  return out;
}

/** Nearest supported level, preferring higher; null when the model exposes nothing. */
export function clampToCatalog(
  level: Level,
  m: { reasoning: boolean; thinkingLevelMap?: Record<string, string | null> },
): Level | null {
  const supported = supportedLevels(m);
  if (supported.length === 0) return null;
  if (supported.includes(level)) return level;
  const start = LEVELS.indexOf(level);
  for (let i = start; i < LEVELS.length; i++)
    if (supported.includes(LEVELS[i]!)) return LEVELS[i]!;
  for (let i = start - 1; i >= 0; i--)
    if (supported.includes(LEVELS[i]!)) return LEVELS[i]!;
  return supported[0]!;
}

/**
 * Validate TIERS against the catalog once per process, via ctx.modelRegistry
 * (Model.reasoning + Model.thinkingLevelMap are exposed in-process — no
 * `pi --list-models` parsing needed). Dropped rows fall through to the next
 * tier at resolution time. Always leaves at least one row in the table.
 */
function loadTiers(ctx: ExtensionContext): ReadonlyMap<Difficulty, Entry> {
  if (tiers !== undefined) return tiers;
  const table = new Map<Difficulty, Entry>();
  const canValidate = ctx.modelRegistry.getAll().length > 0;
  for (const d of [1, 2, 3, 4, 5] as const) {
    const entry = parseTier(TIERS[d]);
    if (entry === null) {
      console.error(`[jev] tier ${d}: malformed row "${TIERS[d]}", dropping`);
      continue;
    }
    if (!canValidate) {
      table.set(d, entry); // no catalog yet: fail open with the raw row
      continue;
    }
    const m = ctx.modelRegistry.getModelOfType(
      "chat",
      entry.provider,
      entry.id,
    );
    if (m === undefined) {
      console.error(
        `[jev] tier ${d}: ${entry.provider}/${entry.id} not in catalog, dropping (fall through to next tier)`,
      );
      continue;
    }
    const clamped = clampToCatalog(entry.level, m);
    if (clamped === null) {
      console.error(
        `[jev] tier ${d}: ${entry.provider}/${entry.id} exposes no thinking levels, dropping`,
      );
      continue;
    }
    if (clamped !== entry.level) {
      console.log(
        `[jev] tier ${d}: ${entry.provider}/${entry.id} level ${entry.level} unsupported, clamped to ${clamped}`,
      );
    }
    table.set(d, { ...entry, level: clamped });
  }
  if (table.size === 0) {
    // Catalog rejected every row: keep the raw fallback tier so decisions and floors still work.
    console.error(
      `[jev] no valid tier rows; using unvalidated ${TIERS[CONFIG.fallbackTier]}`,
    );
    const raw = parseTier(TIERS[CONFIG.fallbackTier]);
    if (raw !== null) table.set(CONFIG.fallbackTier, raw);
  }
  tiers = table;
  return table;
}

/** Difficulty -> validated entry; dropped rows fall through to the next (higher) tier, then the fallback tier. */
export function tierFor(
  table: ReadonlyMap<Difficulty, Entry>,
  d: Difficulty,
): Entry {
  for (let i = d; i <= 5; i++) {
    const e = table.get(i as Difficulty);
    if (e !== undefined) return e;
  }
  for (let i = d - 1; i >= 1; i--) {
    const e = table.get(i as Difficulty);
    if (e !== undefined) return e;
  }
  return [...table.values()][0]!; // loadTiers guarantees a non-empty table
}

/** Raise the mapped thinking level to the agent's floor; the model choice stands. */
export function withFloor(
  agent: string,
  entry: Entry,
): { entry: Entry; floored: boolean } {
  const floor = CONFIG.floors[agent];
  if (
    floor !== undefined &&
    LEVELS.indexOf(entry.level) < LEVELS.indexOf(floor)
  ) {
    return { entry: { ...entry, level: floor }, floored: true };
  }
  return { entry, floored: false };
}

/** Judged difficulty, or the reason the judge failed. Cache hits count as judged. */
async function judgeDifficulty(
  ctx: ExtensionContext,
  agent: string,
  task: string,
): Promise<Judgement> {
  const key = agent + "\u0000" + task;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return { cached: true, d: (hit + 1) as Difficulty, confidence: 0 };
  }

  const jev = ctx.modelRegistry.findOfType(
    "classifier",
    CONFIG.judgeProvider,
    CONFIG.judgeId,
  );
  if (!jev) return { fail: "judge unavailable" };

  // Bound every call: parent abort or 15s timer, whichever fires first.
  const timer = AbortSignal.timeout(CONFIG.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;
  const result = await ctx.modelRegistry.classify(
    jev,
    {
      state: { agent, task: task.slice(0, 16_000) },
      questions: {
        difficulty: {
          type: "score",
          instructions: SCORE_INSTRUCTIONS,
          criteria: [...SCORE_CRITERIA],
        },
      },
    },
    { signal },
  );

  if (result.stopReason !== "stop") return { fail: result.stopReason };
  const answer = result.answers.difficulty;
  if (answer === undefined || answer.type !== "score")
    return { fail: "malformed answer" };
  // The service returns the expected level index, a continuous value in [0, 4]; round to the nearest level.
  if (
    !Number.isFinite(answer.score) ||
    answer.score < 0 ||
    answer.score > SCORE_CRITERIA.length - 1
  ) {
    return { fail: `score out of range ${answer.score}` };
  }
  if (!(answer.confidence >= CONFIG.confidenceFloor))
    return { fail: "low confidence" };
  const score = Math.round(answer.score);
  remember(agent, task, score); // judged outcomes only; fallbacks never cached
  return {
    cached: false,
    d: (score + 1) as Difficulty,
    confidence: answer.confidence,
  };
}

/** Compose the launch outcome: tier entry (or fallback tier on judge failure) with the agent's floor. */
function outcomeFor(
  ctx: ExtensionContext,
  agent: string,
  j: Judgement,
): Outcome {
  const table = tiers ?? loadTiers(ctx);
  const { entry, floored } = withFloor(
    agent,
    "fail" in j ? tierFor(table, CONFIG.fallbackTier) : tierFor(table, j.d),
  );
  const base =
    "fail" in j
      ? `fallback ${j.fail}`
      : j.cached
        ? "cache"
        : `judged d=${j.d} c=${j.confidence.toFixed(2)}`;
  return { entry, why: floored ? `${base} | floor` : base };
}

type Kid = { holder: Record<string, unknown>; agent: string; task: string };

/** Eligible single-child holder: present agent/task, no explicit caller model (never touched). */
export function kidOf(input: Record<string, unknown>): Kid | null {
  if (typeof input.agent !== "string" || typeof input.task !== "string")
    return null;
  // Explicit caller model, suffixed or not: never touch (design item E).
  if (typeof input.model === "string" && input.model.length > 0) return null;
  return { holder: input, agent: input.agent, task: input.task };
}

/** Judge every kid; classify calls run concurrently, capped at CONFIG.concurrency. */
async function judgeAll(
  ctx: ExtensionContext,
  kids: readonly Kid[],
): Promise<(Outcome | undefined)[]> {
  const out = new Array<Outcome | undefined>(kids.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= kids.length) return;
      const kid = kids[i]!;
      try {
        out[i] = outcomeFor(
          ctx,
          kid.agent,
          await judgeDifficulty(ctx, kid.agent, kid.task),
        );
      } catch {
        // Throw-path fallback still clamps via the kid's agent, so floors apply on every path.
        try {
          out[i] = outcomeFor(ctx, kid.agent, { fail: "error" });
        } catch {
          // Registry itself is broken: leave this kid untouched, keep going.
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONFIG.concurrency, kids.length) }, worker),
  );
  return out;
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    // Fail open: any error leaves the input untouched, never blocks.
    try {
      if (!CONFIG.enabled || process.env.PI_JEV_DISABLE === "1") return;
      if (event.toolName !== "subagent") return;
      const input = (event.input ?? {}) as Record<string, unknown>;

      if ("action" in input) return; // management call
      if ("workflow" in input) {
        // Parallel has no per-child model mechanism; scripts are out of scope.
        if (input.workflow === "parallel")
          console.log("[jev] parallel: skip (no per-child model mechanism)");
        return;
      }
      const kid = kidOf(input);
      if (kid === null) return;

      // Classify first, mutate last: no partial patching on judge failure.
      const outcomes = await judgeAll(ctx, [kid]);
      const outcome = outcomes[0];
      if (outcome === undefined) return;
      const model = `${outcome.entry.provider}/${outcome.entry.id}:${outcome.entry.level}`;
      kid.holder.model = model;
      console.log(`[jev] ${kid.agent} -> ${model} (${outcome.why})`);
    } catch {
      // Router's own error: leave the delegation exactly as the caller wrote it.
    }
  });
}
