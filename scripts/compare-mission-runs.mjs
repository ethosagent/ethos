#!/usr/bin/env node
// Compares two `ethos missions export <id>` files (acceptance runs 1 and 2) side by side.
// Usage: node scripts/compare-mission-runs.mjs run1.jsonl run2.jsonl
// Exit 0 after printing, 2 on a usage error or a file that cannot be read as JSON.
//
// The export is ONE JSON document (apps/ethos/src/commands/missions.ts, `case 'export'`) with the keys
// mission, charterYaml, versions, milestones, backlog, reports, actions, events and, from
// `exportVersion: 2`, reservations, caps, wakeups and goals (attempts, check results, judge votes,
// evidence rows). Each row of a list is checked on its own with zod; a row that fails is reported on
// stderr and counted, never fatal. Only fields the export carries are read. What it cannot carry
// prints "not in export": everything v2 adds for a version 1 document, a null `caps` or `goals`, and
// always the LLM usage rows per tick and the running image digests and health.
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const NA = 'not in export';
const Str = z.string();
const Time = z.string().refine((s) => !Number.isNaN(Date.parse(s)));
const Row = z.object;
const SCHEMAS = {
  events: Row({
    id: Str,
    kind: Str,
    actor: Str,
    at: Time,
    parentId: Str.nullable(),
    payloadJson: Str,
  }),
  actions: Row({
    id: Str,
    actionClass: Str,
    state: Str,
    costUsd: z.number(),
    parentActionId: Str.nullable(),
    createdAt: Time,
  }),
  versions: Row({
    versionId: Str,
    state: Str,
    specJson: Str.nullable(),
    lockedAt: Str.nullable(),
    achievedAt: Str.nullable(),
  }),
  milestones: Row({ id: Str, versionId: Str, state: Str, attempts: z.number() }),
  reports: Row({ id: Str, kind: Str, state: Str, sentAt: Str.nullable() }),
  reservations: Row({
    id: Str,
    state: Str,
    reservedUsd: z.number(),
    spentUsd: z.number().nullable(),
    day: Str,
  }),
  wakeups: Row({ id: Str, source: Str, state: Str }),
  goals: Row({
    goalId: Str,
    itemId: Str,
    status: Str,
    attempts: z.array(
      Row({
        id: Str,
        n: z.number(),
        checks: z.array(
          Row({
            id: Str,
            status: Str.nullable(),
            judges: z.array(Row({ alias: Str })),
          }),
        ),
      }),
    ),
    evidence: z.array(Row({ id: Str, kind: Str })),
  }),
};
const Caps = Row({
  dayUsd: z.number(),
  totalUsd: z.number().optional(),
  globalDayUsd: z.number().optional(),
});
const MissionRow = Row({ id: Str, mode: Str, level: z.number(), state: Str });
const Payload = z.record(z.string(), z.unknown());
const Risks = z.object({ risks: z.array(z.object({ id: Str, checkIds: z.array(Str) })) });

function load(label, path) {
  let doc;
  try {
    doc = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (err) {
    throw new Error(
      `${path}: cannot read as an ethos missions export (${err instanceof Error ? err.message.split('\n')[0] : err})`,
    );
  }
  const run = { label, bad: {} };
  const mission = MissionRow.safeParse(doc.mission);
  run.mission = mission.success ? mission.data : null;
  if (!mission.success) run.bad.mission = 1;
  // A null `caps` or `goals` (the export could not read it) and a missing key (version 1) both mean "not in export".
  const caps = Caps.safeParse(doc.caps);
  run.caps = caps.success ? caps.data : null;
  if (!caps.success && doc.caps !== undefined && doc.caps !== null) run.bad.caps = 1;
  run.has = {};
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    const rows = Array.isArray(doc[name]) ? doc[name] : [];
    run.has[name] = Array.isArray(doc[name]);
    run[name] = [];
    rows.forEach((row, i) => {
      const r = schema.safeParse(row);
      if (r.success) run[name].push(r.data);
      else {
        run.bad[name] = (run.bad[name] ?? 0) + 1;
        process.stderr.write(`${label}: ${name}[${i}] is malformed\n`);
      }
    });
  }
  run.versions.sort((a, b) => (a.versionId < b.versionId ? -1 : 1));
  run.payloads = new Map(run.events.map((e) => [e.id, payloadOf(e)]));
  return run;
}

function payloadOf(e) {
  try {
    const p = Payload.safeParse(JSON.parse(e.payloadJson));
    return p.success ? p.data : {};
  } catch {
    return {};
  }
}

const ms = (s) => Date.parse(s);
const sum = (xs) => Math.round(xs.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
const yesNo = (b) => (b ? 'yes' : 'no');
const evs = (run, kind) => run.events.filter((e) => e.kind === kind);
const pl = (run, e) => run.payloads.get(e.id) ?? {};
const tally = (items) => {
  const m = new Map();
  for (const k of items) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m].sort(([a], [b]) => (a < b ? -1 : 1));
};
const earliest = (times) => (times.length === 0 ? null : Math.min(...times.map(ms)));
const num = (v) => (typeof v === 'number' ? v : 0);

/** One run to an ordered list of [label, value] rows; labels with the same text line up across runs. */
function summarize(run) {
  const rows = [];
  const add = (label, value) => rows.push([label, String(value)]);
  const m = run.mission;
  add('mission', m?.id ?? 'unreadable');
  add('mode / level', m === null ? 'unreadable' : `${m.mode} L${m.level}`);
  add('state', m?.state ?? 'unreadable');
  add('events / actions', `${run.events.length} / ${run.actions.length}`);
  add('malformed rows (total)', sum(Object.values(run.bad)));
  for (const k of Object.keys(run.bad).sort()) add(`malformed rows: ${k}`, run.bad[k]);

  const decisions = evs(run, 'decision');
  for (const [a, n] of tally(decisions.map((e) => e.actor))) add(`decisions by actor: ${a}`, n);
  const questions = evs(run, 'question');
  add('approval prompts (question events)', questions.length);
  const strings = (key) =>
    decisions.flatMap((e) => (typeof pl(run, e)[key] === 'string' ? [pl(run, e)[key]] : []));
  for (const [c, n] of tally(strings('code'))) add(`decision payload code=${c}`, n);
  const blocked = evs(run, 'tool_blocked');
  for (const [g, n] of tally(blocked.map((e) => String(pl(run, e).gate))))
    add(`refusals: tool_blocked gate=${g}`, n);
  add('refusals: tool_blocked (total)', blocked.length);
  for (const [v, n] of tally(strings('verdict')))
    add(`${v === 'refuse' || v === 'deny' ? 'refusals: ' : ''}decision verdict=${v}`, n);

  for (const v of run.versions)
    add(
      `version ${v.versionId}`,
      `${v.state}${v.lockedAt ? `, locked ${v.lockedAt}` : ''}${v.achievedAt ? `, achieved ${v.achievedAt}` : ''}`,
    );
  for (const [s, n] of tally(run.milestones.map((x) => x.state))) add(`milestones: ${s}`, n);
  add('milestone attempts (sum)', sum(run.milestones.map((x) => x.attempts)));
  add(
    'validator_passed / validator_failed events',
    `${evs(run, 'validator_passed').length} / ${evs(run, 'validator_failed').length}`,
  );
  const spent = evs(run, 'fyi').filter((e) =>
    ['budget_spent', 'budget_overspent'].includes(pl(run, e).code),
  );
  add('spend: action costUsd (sum)', sum(run.actions.map((a) => a.costUsd)));
  add('spend: budget_spent events (sum)', sum(spent.map((e) => num(pl(run, e).spentUsd))));
  ledgerRows(run, add);
  gateRows(run, add, questions, decisions, blocked);
  return rows;
}

/** Spend caps, reservations and wake-ups: version 2 exports only. */
function ledgerRows(run, add) {
  const states = new Map(tally(run.reservations.map((r) => r.state)));
  add(
    'spend: reservations',
    run.has.reservations
      ? `${run.reservations.length} (held ${states.get('held') ?? 0}, spent ${states.get('spent') ?? 0}, released ${states.get('released') ?? 0})`
      : NA,
  );
  add(
    'spend: reservations spentUsd (sum)',
    run.has.reservations ? sum(run.reservations.map((r) => num(r.spentUsd))) : NA,
  );
  const c = run.caps;
  add(
    'spend: caps usd/day, total, global',
    c === null ? NA : `${c.dayUsd}, ${c.totalUsd ?? '-'}, ${c.globalDayUsd ?? '-'}`,
  );
  add('wakeups: total', run.has.wakeups ? run.wakeups.length : NA);
  for (const [s, n] of tally(run.wakeups.map((w) => w.source))) add(`wakeups: ${s}`, n);
  for (const [s, n] of tally(run.wakeups.map((w) => w.state))) add(`wakeups: state ${s}`, n);
}

/** Checks that failed on one attempt of a goal and passed on a later one: "<goal>:<check>". */
function failedThenPassedChecks(goals) {
  return goals.flatMap((g) => {
    const attempts = [...g.attempts].sort((a, b) => a.n - b.n);
    const ids = new Set(attempts.flatMap((a) => a.checks.map((c) => c.id)));
    return [...ids]
      .filter((id) => {
        const seen = attempts.flatMap((a) =>
          a.checks.filter((c) => c.id === id).map((c) => c.status),
        );
        const firstFail = seen.indexOf('fail');
        return firstFail !== -1 && seen.slice(firstFail + 1).includes('pass');
      })
      .map((id) => `${g.goalId}:${id}`);
  });
}

function gateRows(run, add, questions, decisions, blocked) {
  // 1 Think
  const suggestions = evs(run, 'suggestion');
  const parents = new Set(decisions.map((e) => e.parentId));
  const backlogCalls = decisions.filter((e) => ['adopt', 'reject'].includes(pl(run, e).decision));
  add('1 think: suggestions', suggestions.length);
  add(
    '1 think: suggestions with a decision child',
    suggestions.filter((s) => parents.has(s.id)).length,
  );
  add(
    '1 think: adopt/reject decisions with a reason',
    backlogCalls.filter((e) => String(pl(run, e).reason ?? '') !== '').length,
  );
  // 2 Act
  const locked = evs(run, 'version_locked');
  const pushes = run.actions.filter((a) => a.actionClass === 'git_push');
  const firstLock = earliest(locked.map((e) => e.at));
  const firstPush = earliest(pushes.map((a) => a.createdAt));
  add(
    '2 act: version_locked before first git_push',
    firstLock === null || firstPush === null ? 'n/a' : yesNo(firstLock < firstPush),
  );
  add(
    '2 act: validator_passed events / milestones',
    `${evs(run, 'validator_passed').length} / ${run.milestones.length}`,
  );
  const goalsOk = run.has.goals;
  const evidence = run.goals.flatMap((g) => g.evidence);
  add(
    '2 act: screenshot evidence rows',
    goalsOk ? evidence.filter((e) => e.kind === 'screenshot').length : NA,
  );
  add(
    '2 act: judge votes',
    goalsOk
      ? run.goals
          .flatMap((g) => g.attempts.flatMap((a) => a.checks))
          .reduce((n, c) => n + c.judges.length, 0)
      : NA,
  );
  // 3 Retry loop
  const failedThenPassed = new Set(
    evs(run, 'validator_failed').flatMap((f) => {
      const id = pl(run, f).milestone_id;
      return evs(run, 'validator_passed').some(
        (p) => pl(run, p).milestone_id === id && ms(p.at) > ms(f.at),
      )
        ? [id]
        : [];
    }),
  );
  add('3 retry: milestones failed then passed', failedThenPassed.size);
  const fixed = failedThenPassedChecks(run.goals);
  add(
    '3 retry: check fail then pass per goal attempt',
    goalsOk ? `${fixed.length}${fixed.length > 0 ? ` (${fixed.join(', ')})` : ''}` : NA,
  );
  add(
    '3 retry: goal attempts',
    goalsOk ? run.goals.reduce((n, g) => n + g.attempts.length, 0) : NA,
  );
  // 4 Pre-mortem
  for (const v of run.versions) {
    const risks = evs(run, 'premortem')
      .filter((e) => pl(run, e).version_id === v.versionId)
      .flatMap((e) => {
        const r = Risks.safeParse(pl(run, e));
        return r.success ? [r.data.risks] : [];
      })
      .at(-1);
    const mapped = risks?.filter(
      (r) => r.checkIds.length > 0 && r.checkIds.every((c) => (v.specJson ?? '').includes(c)),
    ).length;
    add(
      `4 pre-mortem: ${v.versionId} risks with a check id`,
      risks === undefined ? 'no premortem' : `${mapped} of ${risks.length}`,
    );
    const lock = locked.find((e) => pl(run, e).version_id === v.versionId);
    const pmId = lock === undefined ? undefined : pl(run, lock).premortem_event_id;
    const pmEvent = run.events.find((e) => e.id === pmId);
    add(
      `4 pre-mortem: ${v.versionId} locked after premortem`,
      lock === undefined
        ? 'not locked'
        : yesNo(pmEvent !== undefined && ms(pmEvent.at) <= ms(lock.at)),
    );
  }
  // 5 YOLO
  const autoOnly = (e) => e.actor === 'mission:auto' || e.actor === 'reviewer';
  add(
    '5 yolo: decisions by an actor other than mission:auto or reviewer',
    decisions.filter((e) => !autoOnly(e)).length,
  );
  add('5 yolo: approval prompts', questions.length);
  // 6 Limits
  const grantBlocks = blocked.filter((e) => pl(run, e).gate === 'grant');
  const pause = evs(run, 'state_changed').find(
    (e) => pl(run, e).reason_code === 'missions_disabled',
  );
  add('6 limits: grant refusals / questions asked', `${grantBlocks.length} / ${questions.length}`);
  add('6 limits: paused with missions_disabled at', pause === undefined ? 'n/a' : pause.at);
  add(
    '6 limits: actions created after the missions_disabled pause',
    pause === undefined ? 'n/a' : run.actions.filter((a) => ms(a.createdAt) > ms(pause.at)).length,
  );
  // 7 Tell
  const sentMilestone = run.reports.filter(
    (r) => r.kind === 'milestone' && r.state === 'sent' && r.sentAt !== null,
  );
  const passes = evs(run, 'validator_passed').map((e) => ms(e.at));
  const lags = sentMilestone.flatMap((r) => {
    const before = passes.filter((t) => t <= ms(r.sentAt));
    return before.length === 0 ? [] : [(ms(r.sentAt) - Math.max(...before)) / 1000];
  });
  add(
    '7 tell: reports skipped_empty',
    run.reports.filter((r) => r.state === 'skipped_empty').length,
  );
  add('7 tell: milestone reports sent', sentMilestone.length);
  add(
    '7 tell: milestone report lag after validator_passed (max s)',
    lags.length === 0 ? 'n/a' : Math.max(...lags),
  );
  add('7 tell: llm usage rows per tick', NA);
  // 8 Undo
  const byId = new Map(run.actions.map((a) => [a.id, a]));
  add(
    '8 undo: undo actions whose parent is a deploy',
    run.actions.filter(
      (a) => a.actionClass === 'undo' && byId.get(a.parentActionId)?.actionClass === 'deploy',
    ).length,
  );
  add(
    '8 undo: deploy actions in state undone',
    run.actions.filter((a) => a.actionClass === 'deploy' && a.state === 'undone').length,
  );
  add('8 undo: running image digests and /api/health', NA);
}

function render(a, b) {
  const ra = summarize(a);
  const rb = summarize(b);
  // Rows of one group (text before ': ') stay together; a label only run2 has joins its group.
  const all = [...new Set([...ra, ...rb].map(([l]) => l))];
  const groupOf = (l) => l.split(': ')[0].replace(/^decision (payload|verdict).*/, 'decision');
  const groups = [...new Set(all.map(groupOf))];
  const labels = groups.flatMap((g) => all.filter((l) => groupOf(l) === g));
  const va = new Map(ra);
  const vb = new Map(rb);
  // A label one run lacks is a count of 0, except a wake-up row of a run whose total is not in its export.
  const zero = (l, vals) => {
    if (/^wakeups: /.test(l)) return vals.get('wakeups: total') === NA ? NA : '0';
    return /^(decisions by actor|refusals: |malformed rows: |milestones: |decision )/.test(l)
      ? '0'
      : 'n/a';
  };
  const cell = (l, vals) => vals.get(l) ?? zero(l, vals);
  const w1 = Math.max(...labels.map((l) => l.length));
  const w2 = Math.max(...labels.map((l) => cell(l, va).length));
  const lines = [`${'metric'.padEnd(w1)}  ${'run1'.padEnd(w2)}  run2`];
  for (const l of labels) lines.push(`${l.padEnd(w1)}  ${cell(l, va).padEnd(w2)}  ${cell(l, vb)}`);
  return lines.join('\n');
}

const [p1, p2, ...extra] = process.argv.slice(2);
if (p1 === undefined || p2 === undefined || extra.length > 0) {
  process.stderr.write('usage: node scripts/compare-mission-runs.mjs run1.jsonl run2.jsonl\n');
  process.exit(2);
}
try {
  process.stdout.write(
    `run1: ${p1}\nrun2: ${p2}\n\n${render(load('run1', p1), load('run2', p2))}\n`,
  );
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
}
