#!/usr/bin/env bun
/**
 * JEV L0 unit harness — deterministic, no network, no LLM.
 *
 * Goal: prove the launch-tier router in jev.ts end-to-end at the unit level by
 * driving the REAL module (loaded via jiti, the same loader pi uses) through a
 * stubbed ExtensionAPI/ExtensionContext, with the model catalog parsed at
 * runtime from the REAL pi-ai catalog file (verbatim thinkingLevelMap bytes).
 *
 * Methodology: every case runs the actual "tool_call" handler with a scripted
 * classify() queue; assertions check the injected model field, the captured
 * console output, and the classify call count. Judge failures use distinct
 * (agent, task) keys so the module-global cache never leaks between cases.
 * Run: bun run pi/.pi/agent/extensions/jev.test.mjs  (node works too).
 * Exit code 1 on any failure; final line "PASS n/n" or "FAIL".
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PI_INSTALL = "/home/nasrt/.pi/agent/install/releases/1.6.0/node_modules";
const CATALOG_PATH = `${PI_INSTALL}/@earendil-works/pi-ai/dist/providers/data/opencode-go.json`;
const BATTERY_PATH = `${HERE}jev-battery.codemode.js`;

// ---------------------------------------------------------------- catalog

// Parse the real pi-ai catalog: { "<api>": { "chat:<id>": Model, ... }, ... }.
// Entries are used verbatim (thinkingLevelMap bytes included, no guesses), so
// the test tracks catalog updates automatically.
function loadCatalog() {
  let raw;
  try {
    raw = readFileSync(CATALOG_PATH, "utf8");
  } catch (e) {
    console.error(
      `FATAL: cannot read the real model catalog at ${CATALOG_PATH}: ${e.message}`,
    );
    process.exit(1);
  }
  const models = [];
  for (const spec of Object.values(JSON.parse(raw))) {
    for (const [key, model] of Object.entries(spec)) {
      const colon = key.indexOf(":");
      if (colon <= 0) continue;
      models.push({ type: key.slice(0, colon), ...model });
    }
  }
  if (models.length === 0) {
    console.error("FATAL: catalog parsed to zero models — schema changed?");
    process.exit(1);
  }
  return models;
}

const catalog = loadCatalog();

// ------------------------------------------------------------ jiti + jev

const requirePi = createRequire(`${PI_INSTALL}/package.json`);
const { createJiti } = requirePi("jiti");
const jiti = createJiti(import.meta.url);
const mod = jiti("./jev.ts");
const jev = mod.default ?? mod;

// The REAL exported constants/helpers — tests never duplicate their text.
const {
  CONFIG,
  TIERS,
  SCORE_CRITERIA,
  SCORE_INSTRUCTIONS,
  parseTier,
  supportedLevels,
  clampToCatalog,
  withFloor,
} = mod;

// ------------------------------------------------------------ stubs

const logLines = [];
const realLog = console.log.bind(console);
console.log = (...a) => logLines.push(a.join(" "));

// Scripted classify queue: each test pushes expected results; an empty queue
// means an unexpected call, which fails loudly instead of silently passing.
const classifyQueue = [];
const classifyCalls = [];
const ctx = {
  signal: undefined,
  modelRegistry: {
    getAll: () => catalog,
    getModelOfType: (type, provider, id) =>
      catalog.find(
        (m) => m.type === type && m.provider === provider && m.id === id,
      ),
    findOfType: (type, provider, id) =>
      type === "classifier" &&
      provider === CONFIG.judgeProvider &&
      id === CONFIG.judgeId
        ? { provider, id }
        : undefined,
    // Synchronous throw stays synchronous on purpose (case 9); the happy
    // path returns a resolved promise.
    classify: (model, request, opts) => {
      classifyCalls.push(request);
      const scripted = classifyQueue.shift();
      if (scripted === undefined)
        throw new Error("unexpected classify call (queue empty)");
      if (scripted.throw) throw new Error("scripted synchronous throw");
      return Promise.resolve(scripted.result);
    },
  },
};

const piStub = {
  handlers: {},
  on(name, fn) {
    this.handlers[name] = fn;
  },
};
jev(piStub);
const handler = piStub.handlers["tool_call"];

// Run one subagent tool_call; returns the log lines produced during it.
async function run(input) {
  const n0 = logLines.length;
  await handler({ toolName: "subagent", input }, ctx);
  return logLines.slice(n0);
}

// ---------------------------------------------------------------- asserts

let pass = 0,
  fail = 0;
function check(name, cond) {
  if (cond) {
    pass++;
    realLog(`PASS ${name}`);
  } else {
    fail++;
    realLog(`FAIL ${name}`);
  }
}

// Expected injected model strings: tier table validated against the REAL
// catalog bytes — tier 1 "off" and tier 3 "medium" are unsupported by these
// models (null map entries) and clamp upward (prefer higher).
const EXPECT = {
  d1: "opencode-go/deepseek-v4.1-flash:low", // off clamped to low
  d2: "opencode-go/deepseek-v4.1-flash:low",
  d3: "opencode-go/glm-5.3-flash:high", // medium clamped to high
  d4: "opencode-go/glm-5.3:high",
  d5: "opencode-go/glm-5.3:max",
  fallback: "opencode-go/glm-5.3-flash:high", // fallbackTier 3 row, clamped
};

function scoreResult(score, confidence) {
  return {
    stopReason: "stop",
    answers: { difficulty: { type: "score", score, confidence } },
  };
}

// Cases 1..10 use one unique agent+task key each so the module-global cache
// never carries a judged score across cases.

// Case 0 — exported pure helpers (the REAL ones, against real catalog bytes).
{
  check(
    "0 parseTier valid",
    JSON.stringify(parseTier("a/b:high")) ===
      JSON.stringify({ provider: "a", id: "b", level: "high" }),
  );
  check("0 parseTier rejects no-slash", parseTier("nolevel:high") === null);
  check("0 parseTier rejects bad level", parseTier("a/b:weird") === null);
  const flash = catalog.find(
    (m) => m.id === "glm-5.3-flash" && m.provider === "opencode-go",
  );
  check(
    "0 supportedLevels non-reasoning -> off only",
    JSON.stringify(supportedLevels({ reasoning: false })) === '["off"]',
  );
  check(
    "0 clampToCatalog medium->high (real bytes)",
    clampToCatalog("medium", flash) === "high",
  );
  check(
    "0 withFloor reviewer raises to max",
    withFloor("reviewer", {
      provider: "opencode-go",
      id: "deepseek-v4.1-flash",
      level: "low",
    }).entry.level === "max",
  );
  check(
    "0 withFloor agent without floor is a no-op",
    withFloor("dev", {
      provider: "opencode-go",
      id: "deepseek-v4.1-flash",
      level: "low",
    }).floored === false,
  );
}

// Case 1 — d1..d5 each map to the correct tier, clamps included.
{
  const scores = [0, 1, 2, 3, 4];
  for (let i = 0; i < scores.length; i++) {
    classifyQueue.push({ result: scoreResult(scores[i], 0.9) });
    const input = { agent: "dev", task: `case1-d${i + 1}-task` };
    const logs = await run(input);
    check(
      `1 d${i + 1} -> ${EXPECT[`d${i + 1}`]}`,
      input.model === EXPECT[`d${i + 1}`] &&
        logs.some((l) =>
          l.includes(`[jev] dev -> ${EXPECT[`d${i + 1}`]} (judged d=${i + 1}`),
        ),
    );
  }
  check(
    "1 clamp logs mention low and high (catalog-validated)",
    logLines.some((l) => l.includes("level off unsupported, clamped to low")) &&
      logLines.some((l) =>
        l.includes("level medium unsupported, clamped to high"),
      ),
  );
}

// Case 2 — floors: reviewer raised to max, worker stays at low.
{
  classifyQueue.push(
    { result: scoreResult(0, 0.9) },
    { result: scoreResult(0, 0.9) },
  );
  const rev = { agent: "reviewer", task: "case2-reviewer-task" };
  const revLogs = await run(rev);
  check(
    "2 reviewer d1 -> deepseek-v4.1-flash:max (floor)",
    rev.model === "opencode-go/deepseek-v4.1-flash:max" &&
      revLogs.some((l) => l.includes("| floor")),
  );
  const worker = { agent: "worker", task: "case2-worker-task" };
  await run(worker);
  check(
    "2 worker d1 -> deepseek-v4.1-flash:low (already at floor)",
    worker.model === "opencode-go/deepseek-v4.1-flash:low",
  );
}

// Case 3 — explicit caller model (suffixed or bare): never touched, no classify.
{
  const before = classifyCalls.length;
  const suffixed = {
    agent: "dev",
    task: "case3-task",
    model: "opencode-go/glm-5.3:high",
  };
  const bare = {
    agent: "dev",
    task: "case3-task",
    model: "opencode-go/glm-5.3",
  };
  await run(suffixed);
  await run(bare);
  check(
    "3 caller model suffixed: unchanged, no classify",
    suffixed.model === "opencode-go/glm-5.3:high" &&
      classifyCalls.length === before,
  );
  check(
    "3 caller model bare: unchanged, no classify",
    bare.model === "opencode-go/glm-5.3" && classifyCalls.length === before,
  );
}

// Case 4 — workflow:"parallel": skip log, no field added to any tasks item.
{
  const input = {
    workflow: "parallel",
    args: {
      tasks: [
        { agent: "dev", task: "parallel-a" },
        { agent: "reviewer", task: "parallel-b" },
      ],
    },
  };
  const snapshot = JSON.stringify(input.args.tasks);
  const before = classifyCalls.length;
  const logs = await run(input);
  check(
    "4 parallel skip log",
    logs.some(
      (l) => l === "[jev] parallel: skip (no per-child model mechanism)",
    ),
  );
  check(
    "4 parallel tasks deep-unchanged, no classify",
    JSON.stringify(input.args.tasks) === snapshot &&
      classifyCalls.length === before,
  );
}

// Case 5 — "action" and string-workflow inputs: silent no-op.
{
  for (const input of [{ action: "list" }, { workflow: "scripts/thing.js" }]) {
    const before = classifyCalls.length;
    const n0 = logLines.length;
    await run(input);
    check(
      `5 silent no-op for ${JSON.stringify(input)}`,
      classifyCalls.length === before &&
        logLines.length === n0 &&
        !("model" in input),
    );
  }
}

// Case 6 — judge failures -> fallback tier 3, outcome NOT cached (re-classifies).
{
  const variants = {
    "stopReason error": { stopReason: "error" },
    "score out of range": scoreResult(9, 0.9),
    "low confidence 0.4": scoreResult(2, 0.4),
    "malformed answer": {
      stopReason: "stop",
      answers: { difficulty: { type: "text", text: "d3" } },
    },
  };
  for (const [name, result] of Object.entries(variants)) {
    classifyQueue.push({ result }, { result });
    const input = { agent: "dev", task: `case6-${name}` };
    const logs = await run(input);
    check(
      `6 ${name} -> fallback ${EXPECT.fallback}`,
      input.model === EXPECT.fallback &&
        logs.some((l) => l.includes("(fallback")),
    );
    await run({ agent: "dev", task: `case6-${name}` });
    check(
      `6 ${name} not cached (re-classified)`,
      classifyCalls.filter((c) => c.state.task === `case6-${name}`).length ===
        2,
    );
  }
}

// Case 7 — judged outcome cached: identical (agent, task) classifies exactly once.
{
  classifyQueue.push({ result: scoreResult(3, 0.9) });
  const mk = () => ({ agent: "cacheagent", task: "case7-identical-task" });
  await run(mk());
  const logs2 = await run(mk());
  check(
    "7 cached: exactly one classify call",
    classifyCalls.filter((c) => c.state.task === "case7-identical-task")
      .length === 1,
  );
  check(
    "7 second run logs source cache",
    logs2.some((l) =>
      l.includes("[jev] cacheagent -> opencode-go/glm-5.3:high (cache)"),
    ),
  );
}

// Case 8 — kill switches: handler no-op, no classify.
{
  const before = classifyCalls.length;
  process.env.PI_JEV_DISABLE = "1";
  let input = { agent: "dev", task: "case8-disable-env" };
  await run(input);
  delete process.env.PI_JEV_DISABLE;
  check(
    "8 PI_JEV_DISABLE=1: no-op",
    !("model" in input) && classifyCalls.length === before,
  );
  CONFIG.enabled = false;
  input = { agent: "dev", task: "case8-disabled-config" };
  await run(input);
  CONFIG.enabled = true;
  check(
    "8 enabled:false: no-op",
    !("model" in input) && classifyCalls.length === before,
  );
}

// Case 9 — classify throws synchronously: no crash; router fails open onto the
// fallback tier (the throw path in judgeAll composes a fallback outcome, so the
// model field IS set — that is jev.ts's actual fail-open behavior).
{
  classifyQueue.push({ throw: true });
  const input = { agent: "dev", task: "case9-throw-task" };
  await run(input);
  check(
    "9 sync throw: no crash, fail-open fallback",
    input.model === EXPECT.fallback,
  );
}

// Case 10 — task sliced to 16000 chars in the state passed to classify.
{
  classifyQueue.push({ result: scoreResult(2, 0.9) });
  const task = "c".repeat(20_000);
  await run({ agent: "dev", task });
  const state = classifyCalls.at(-1).state;
  check(
    "10 classify state.task sliced to 16000",
    state.task.length === 16000 &&
      state.task === task.slice(0, 16000) &&
      state.agent === "dev",
  );
}

// Case 11 (drift guard) — the L1 battery file inlines the EXACT exported
// criteria/instructions text, so the two files cannot silently diverge.
{
  let battery = "";
  try {
    battery = readFileSync(BATTERY_PATH, "utf8");
  } catch (e) {
    console.error(
      `FATAL: cannot read the battery file at ${BATTERY_PATH}: ${e.message}`,
    );
    fail++;
  }
  check(
    "11 battery inlines SCORE_CRITERIA verbatim",
    battery.includes(JSON.stringify([...SCORE_CRITERIA])),
  );
  check(
    "11 battery inlines SCORE_INSTRUCTIONS verbatim",
    battery.includes(JSON.stringify(SCORE_INSTRUCTIONS)),
  );
}

realLog(fail === 0 ? `PASS ${pass}/${pass + fail}` : "FAIL");
process.exit(fail === 0 ? 0 : 1);
