import { describe, expect, it } from 'vitest';
import { EvalTaskSchema, parseEvalTaskDocument, parseSuiteManifestDocument } from '../suite/schema';

const DIGEST =
  'ghcr.io/ethos/eval@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const validYaml = `schemaVersion: 1
id: engineer/bugfix/date-parser
personality: engineer
category: bugfix
difficulty: medium
input:
  prompt: Fix the parser.
env:
  image: ${DIGEST}
  network: none
  memoryMb: 2048
  cpu: 2
  timeoutSec: 600
checker:
  kind: command
  run: bash checker/run.sh
budget:
  maxCostUsd: 0.6
  maxToolCalls: 60
source:
  kind: authored
`;

describe('EvalTaskSchema', () => {
  it('parses a valid task.yaml', () => {
    const parsed = parseEvalTaskDocument(validYaml);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.id).toBe('engineer/bugfix/date-parser');
    expect(parsed.data.schemaVersion).toBe(1);
  });

  it('rejects an unknown top-level key (strict)', () => {
    const parsed = parseEvalTaskDocument(`${validYaml}\nextraKey: true\n`);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((i) => i.code === 'unrecognized_keys')).toBe(true);
  });

  it('rejects an id that does not match personality/category/slug', () => {
    const bad = validYaml.replace('engineer/bugfix/date-parser', 'engineer/bugfix');
    const parsed = parseEvalTaskDocument(bad);
    expect(parsed.success).toBe(false);
  });

  it('rejects category when it does not match the second id segment', () => {
    const bad = validYaml.replace('category: bugfix', 'category: planning');
    const parsed = parseEvalTaskDocument(bad);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((i) => i.path.some((p) => String(p) === 'category'))).toBe(
      true,
    );
  });

  it('rejects an unknown key under checker (strict)', () => {
    const parsed = parseEvalTaskDocument(
      validYaml.replace(
        '  run: bash checker/run.sh',
        '  run: bash checker/run.sh\n  typoKey: true',
      ),
    );
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((i) => i.code === 'unrecognized_keys')).toBe(true);
  });

  it('rejects a non-digest env.image', () => {
    const bad = validYaml.replace(DIGEST, 'node:24');
    const parsed = parseEvalTaskDocument(bad);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((i) => i.path.some((p) => String(p) === 'image'))).toBe(true);
  });

  it('parses checker.all arrays via safeParse', () => {
    const task = {
      schemaVersion: 1,
      id: 'engineer/bugfix/multi-check',
      personality: 'engineer',
      category: 'bugfix',
      difficulty: 'medium',
      input: { prompt: 'go' },
      env: {
        image: DIGEST,
        network: 'none',
        memoryMb: 512,
        cpu: 1,
        timeoutSec: 120,
      },
      checker: {
        all: [
          { kind: 'command', run: 'bash checker/run.sh' },
          { kind: 'answer', run: '{"match":"exact","expected":"ok"}' },
        ],
      },
      budget: { maxCostUsd: 0.1, maxToolCalls: 5 },
      source: { kind: 'authored' },
    };
    const parsed = EvalTaskSchema.safeParse(task);
    expect(parsed.success).toBe(true);
  });
});

const suiteDigest =
  'ghcr.io/ethos/eval@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const validSuiteYaml = `id: engineer
personality: engineer
version: "1"
categories:
  - bugfix
defaults:
  timeoutSec: 300
  image: ${suiteDigest}
  budget:
    maxCostUsd: 0.5
    maxToolCalls: 30
`;

describe('SuiteManifestSchema', () => {
  it('rejects executableFloor below 0.8 without executableFloorReason', () => {
    const parsed = parseSuiteManifestDocument(`${validSuiteYaml}executableFloor: 0.3\n`);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((i) => i.message.includes('executableFloorReason'))).toBe(true);
  });

  it('accepts executableFloor below 0.8 with executableFloorReason', () => {
    const parsed = parseSuiteManifestDocument(
      `${validSuiteYaml}executableFloor: 0.3\nexecutableFloorReason: rubric-heavy coach suite\n`,
    );
    expect(parsed.success).toBe(true);
  });
});

describe('YAML syntax errors', () => {
  const SENTINEL = 'HELDOUT-PROMPT-sentinel-do-not-echo';
  const malformed = `id: engineer/bugfix/x\ninput:\n  prompt: [${SENTINEL}\n  other: {a: ${SENTINEL}\n`;

  it('a YAML syntax error names its position, never its source', () => {
    for (const parse of [parseEvalTaskDocument, parseSuiteManifestDocument]) {
      const result = parse(malformed);
      expect(result.success).toBe(false);
      if (result.success) continue;
      const message = result.error.issues.map((i) => i.message).join('\n');
      expect(message).toMatch(/^invalid YAML \([A-Z_]+\) at line \d+, column \d+$/);
      expect(message).not.toContain(SENTINEL);
    }
  });
});
