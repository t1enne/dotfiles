/**
 * JEV L1 judge battery — paste into the codemode tool in a live pi session.
 *
 * Provenance: SCORE_CRITERIA and SCORE_INSTRUCTIONS below are copied VERBATIM
 * from the exports in pi/.pi/agent/extensions/jev.ts. jev.test.mjs drift-guards
 * this file (case 11) so the two cannot silently diverge — if you edit one,
 * edit both.
 *
 * Methodology: ~10 sample tasks spanning d1..d5 delegate personas, exactly one
 * models.classify call each (<= 10 total), via the openrouter
 * typesafe/jev-1.13 classifier resolved from the live registry. Prints per-task
 * difficulty/confidence/cost and a summary distribution. No state, no writes.
 */

const SCORE_CRITERIA = ["Trivial mechanical action, no judgment (echo, list, rename)","Bounded recon or a small well-specified edit","Well-scoped implementation, review, or refactor: clear spec, clear success criteria, however detailed or long the instructions; multi-file is fine","Genuinely open-ended or high-stakes: design from scratch, cross-cutting risk, security-sensitive, or hard debugging with unknown cause","Deep research or whole-system redesign needing exploration, tradeoff analysis, and judgment; no single obvious path even for an expert"];
const SCORE_INSTRUCTIONS =
	"Rate the difficulty of the delegate task in state.task for the delegate persona state.agent, 1 (trivial) to 5 (hardest). Instruction length or detail does not itself raise difficulty; judge the problem, not the prose.";

const TASKS = [
  {
    agent: "janitor",
    task: "Echo the current git branch name and nothing else.",
  },
  {
    agent: "janitor",
    task: "Delete the stale *.log files under /tmp/pi-smoke/ and report how many were removed.",
  },
  {
    agent: "dev",
    task: "Rename the variable idx to index in the scan() function of src/scan.ts (one function, one file).",
  },
  {
    agent: "pilot",
    task: "Open the repo's README page and list the documented environment variables.",
  },
  {
    agent: "dev",
    task: "Add input validation to the config loader and update its tests; touches config.ts and config.test.ts.",
  },
  {
    agent: "reviewer",
    task: "Review this diff for correctness and style: refactor of the cache eviction loop in lru.ts.",
  },
  {
    agent: "quant",
    task: "Validate the drawdown math in backtest.py against the spec and report every discrepancy.",
  },
  {
    agent: "dev",
    task: "Harden the auth token verification path against timing attacks; cross-cutting middleware change.",
  },
  {
    agent: "arch",
    task: "Design the module layout for a plugin system with hot-reload and versioned plugin APIs.",
  },
  {
    agent: "arch",
    task: "Redesign the state-sync layer with explicit completion criteria: zero data loss on reconnect, bounded memory, and a written decision record.",
  },
];

const classifiers = models.getAvailableOfType("classifier");
const jev =
  classifiers.find(
    (m) => m.provider === "openrouter" && m.id === "typesafe/jev-1.13",
  ) || classifiers.find((m) => String(m.id).includes("typesafe/jev-1.13"));

if (!jev) {
  console.log(
    "jev-1.13 classifier unavailable; available classifiers: " +
      classifiers.map((m) => `${m.provider}/${m.id}`).join(", "),
  );
} else {
  const dist = { d1: 0, d2: 0, d3: 0, d4: 0, d5: 0 };
  for (const t of TASKS) {
    const short = t.task.length > 70 ? t.task.slice(0, 70) + "..." : t.task;
    let line = `[${t.agent}] ${short}`;
    try {
      const r = await models.classify(jev, {
        state: { agent: t.agent, task: t.task },
        questions: {
          difficulty: {
            type: "score",
            instructions: SCORE_INSTRUCTIONS,
            criteria: SCORE_CRITERIA,
          },
        },
      });
      const a = r && r.answers && r.answers.difficulty;
      if (a && a.type === "score" && Number.isFinite(a.score)) {
        const d = Math.round(a.score) + 1;
        dist["d" + d] += 1;
        line = `d${d} conf=${a.confidence ?? "?"}${a.cost !== undefined ? ` cost=${a.cost}` : ""} | ${line}`;
      } else {
        line = `NO-ANSWER (stopReason=${(r && r.stopReason) || "?"}) | ${line}`;
      }
    } catch (e) {
      line = `ERROR (${e && e.message}) | ${line}`;
    }
    console.log(line);
  }
  console.log("distribution: " + JSON.stringify(dist));
}
