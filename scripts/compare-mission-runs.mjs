#!/usr/bin/env node
// Compares two `ethos missions export <id>` files (acceptance runs 1 and 2) side by side.
// Usage: node scripts/compare-mission-runs.mjs run1.jsonl run2.jsonl
// Exit 0 after printing, 2 on a usage error or a file that cannot be read as JSON.
//
// The export is ONE JSON document (apps/ethos/src/commands/missions.ts, `case 'export'`) with the keys
// mission, charterYaml, versions, milestones, backlog, reports, actions, events. Each row of a list is
// checked on its own with zod; a row that fails is reported on stderr and counted, never fatal.
// Only fields the export carries are read. What it cannot carry prints "not in export".
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const NA = 'not in export';
const Str = z.string();
const Time = z.string().refine((s) => !Number.isNaN(Date.parse(s)));
const Row = (shape) => z.object(shape);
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
};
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
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    const rows = Array.isArray(doc[name]) ? doc[name] : [];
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
  for (const [c, n] of tally(
    decisions.flatMap((e) => (typeof pl(run, e).code === 'string' ? [pl(run, e).code] : [])),
  ))
    add(`decision payload code=${c}`, n);
  const blocked = evs(run, 'tool_blocked');
  for (const [g, n] of tally(blocked.map((e) => String(pl(run, e).gate))))
    add(`refusals: tool_blocked gate=${g}`, n);
  add('refusals: tool_blocked (total)', blocked.length);
  for (const [v, n] of tally(
    decisions.flatMap((e) => (typeof pl(run, e).verdict === 'string' ? [pl(run, e).verdict] : [])),
  ))
    add(`${v === 'refuse' || v === 'deny' ? 'refusals: ' : ''}decision verdict=${v}`, n);

  for (const v of [...run.versions].sort((a, b) => (a.versionId < b.versionId ? -1 : 1)))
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
  add('spend: reservations', NA);

  gateRows(run, add, questions, decisions, blocked);
  return rows;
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
  add('2 act: screenshot evidence and judge votes', NA);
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
  add('3 retry: check fail then pass per goal attempt', NA);
  // 4 Pre-mortem
  for (const v of [...run.versions].sort((a, b) => (a.versionId < b.versionId ? -1 : 1))) {
    const pm = evs(run, 'premortem').filter((e) => pl(run, e).version_id === v.versionId);
    const parsed = pm.flatMap((e) => {
      const r = Risks.safeParse(pl(run, e));
      return r.success ? [{ e, risks: r.data.risks }] : [];
    });
    const last = parsed.at(-1);
    const mapped = last?.risks.filter(
      (r) => r.checkIds.length > 0 && r.checkIds.every((c) => (v.specJson ?? '').includes(c)),
    ).length;
    add(
      `4 pre-mortem: ${v.versionId} risks with a check id`,
      last === undefined ? 'no premortem' : `${mapped} of ${last.risks.length}`,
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
  const zero = (l) =>
    /^(decisions by actor|refusals: |malformed rows: |milestones: |decision )/.test(l)
      ? '0'
      : 'n/a';
  const w1 = Math.max(...labels.map((l) => l.length));
  const w2 = Math.max(...labels.map((l) => (va.get(l) ?? zero(l)).length));
  const lines = [`${'metric'.padEnd(w1)}  ${'run1'.padEnd(w2)}  run2`];
  for (const l of labels)
    lines.push(`${l.padEnd(w1)}  ${(va.get(l) ?? zero(l)).padEnd(w2)}  ${vb.get(l) ?? zero(l)}`);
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
