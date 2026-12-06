import { describe, expect, it } from 'vitest';
import { checkCharterAgainstConstitution, MissionCharterSchema, parseCharter } from '../charter';
import { acceptanceWith, acceptanceYaml, charterDoc, OPEN_CONSTITUTION, yamlOf } from './fixtures';

const codes = (yaml: string) => {
  const r = parseCharter(yaml);
  return r.ok ? [] : r.issues.map((i) => i.code);
};

/** P1 caps charters at level 0; these cases exercise the other ceilings at higher levels. */
const SEAM = { maxAvailableLevel: 4 } as const;

describe('charter schema', () => {
  it('a minimal charter parses and coding_agent defaults to claude', () => {
    const r = parseCharter(yamlOf(charterDoc()));
    expect(r.ok).toBe(true);
    expect(r.ok && r.charter.workspace?.coding_agent).toBe('claude');
  });

  it('unknown key fails at root, grant, spend, cadence and self_schedule', () => {
    const cases: Array<Record<string, unknown>> = [
      { allowWrites: true },
      { grant: { skipChecks: true } },
      { grant: { spend: { usd_per_day: 1, autoApproveAll: true } } },
      { cadence: { report: '08:30', skipChecks: true } },
      { self_schedule: { max_pending: 2, unlimited: true } },
    ];
    for (const over of cases) {
      const r = parseCharter(yamlOf(charterDoc(over)));
      expect(r.ok, JSON.stringify(over)).toBe(false);
    }
  });

  it('a `model:` key is refused as an unknown key', () => {
    const r = parseCharter(yamlOf(charterDoc({ model: 'opus' })));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.issues.some((i) => i.message.includes('model'))).toBe(true);
    expect(MissionCharterSchema.safeParse({ ...charterDoc(), provider: 'x' }).success).toBe(false);
  });

  it('ends_on is required', () => {
    const doc = charterDoc();
    delete doc.stop;
    expect(parseCharter(yamlOf(doc)).ok).toBe(false);
    expect(parseCharter(yamlOf(charterDoc({ stop: { plateau_days: 3 } }))).ok).toBe(false);
  });

  it('personality is required; an empty one is personality_required', () => {
    const doc = charterDoc();
    delete doc.personality;
    expect(codes(yamlOf(doc))).toContain('personality_required');
    expect(codes(yamlOf(charterDoc({ personality: '' })))).toContain('personality_required');
  });

  it('network.allow with a non-local host fails', () => {
    expect(
      codes(yamlOf(charterDoc({ grant: { network: { allow: ['example.com:443'] } } }))),
    ).toContain('network_allow_not_local');
    expect(
      parseCharter(yamlOf(charterDoc({ grant: { network: { allow: ['127.0.0.1:8080'] } } }))).ok,
    ).toBe(true);
  });

  it('a local deploy port missing from network.allow fails', () => {
    const local = { deploy: [{ local: { compose: 'docker-compose.yml', port: 3000 } }] };
    expect(codes(yamlOf(charterDoc({ grant: local })))).toContain(
      'deploy_port_not_in_network_allow',
    );
    expect(
      parseCharter(
        yamlOf(charterDoc({ grant: { ...local, network: { allow: ['localhost:3000'] } } })),
      ).ok,
    ).toBe(true);
  });

  it("owner_channel 'local' is accepted, 'telegram' alone is refused", () => {
    expect(parseCharter(yamlOf(charterDoc({ delivery: { owner_channel: 'local' } }))).ok).toBe(
      true,
    );
    expect(
      parseCharter(yamlOf(charterDoc({ delivery: { owner_channel: 'telegram:12345' } }))).ok,
    ).toBe(true);
    expect(parseCharter(yamlOf(charterDoc({ delivery: { owner_channel: 'telegram' } }))).ok).toBe(
      false,
    );
  });

  it('cadence.report, triggers and hardline_allowed are shape-checked', () => {
    expect(parseCharter(yamlOf(charterDoc({ cadence: { report: 'on_change' } }))).ok).toBe(true);
    expect(parseCharter(yamlOf(charterDoc({ cadence: { report: '25:99' } }))).ok).toBe(false);
    expect(
      parseCharter(
        yamlOf(charterDoc({ triggers: [{ watch: { url: 'http://x', after: 'later' } }] })),
      ).ok,
    ).toBe(false);
    expect(parseCharter(yamlOf(charterDoc({ triggers: [{ git: ['merged'] }] }))).ok).toBe(false);
    for (const hl of [
      { class: 'pr_open', max_usd: 5 },
      { class: 'payment', max_usd: 0 },
      { class: 'payment' },
    ]) {
      expect(
        parseCharter(yamlOf(charterDoc({ grant: { hardline_allowed: [hl] } }))).ok,
        JSON.stringify(hl),
      ).toBe(false);
    }
    expect(
      parseCharter(
        yamlOf(
          charterDoc({ grant: { hardline_allowed: [{ class: 'domain_purchase', max_usd: 15 }] } }),
        ),
      ).ok,
    ).toBe(true);
  });

  it('self_schedule.max_pending is 1..20', () => {
    for (const n of [0, 21, 1.5]) {
      expect(
        parseCharter(yamlOf(charterDoc({ self_schedule: { max_pending: n } }))).ok,
        `${n}`,
      ).toBe(false);
    }
    expect(parseCharter(yamlOf(charterDoc({ self_schedule: { max_pending: 20 } }))).ok).toBe(true);
  });

  it('unparseable YAML is charter_unparseable', () => {
    expect(codes('id: [unclosed')).toEqual(['charter_unparseable']);
  });

  it('plan/phases/missions-acceptance.yaml validates', () => {
    const r = parseCharter(acceptanceYaml());
    expect(r.ok, JSON.stringify(!r.ok && r.issues)).toBe(true);
    expect(r.ok && checkCharterAgainstConstitution(r.charter, OPEN_CONSTITUTION, SEAM)).toEqual([]);
  });

  it('level >= 1 without workspace.provider fails unless a default exists', () => {
    const yaml = acceptanceWith((d) => {
      d.workspace = { coding_agent: 'claude' };
    });
    const r = parseCharter(yaml);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const noDefault = checkCharterAgainstConstitution(r.charter, OPEN_CONSTITUTION, SEAM);
    expect(noDefault.map((i) => i.code)).toContain('workspace_provider_required');
    expect(
      checkCharterAgainstConstitution(r.charter, OPEN_CONSTITUTION, {
        ...SEAM,
        defaultSandboxProvider: 'e2b',
      }),
    ).toEqual([]);
    const l0 = parseCharter(yamlOf(charterDoc({ level: 0 })));
    expect(l0.ok && checkCharterAgainstConstitution(l0.charter, OPEN_CONSTITUTION)).toEqual([]);
  });

  it('constitution ceilings: disabled, yolo, level, spend', () => {
    const r = parseCharter(
      yamlOf(
        charterDoc({
          level: 2,
          mode: 'yolo',
          workspace: { provider: 'e2b' },
          grant: { spend: { usd_per_day: 50 } },
        }),
      ),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const c = r.charter;
    const check = (m: object) =>
      checkCharterAgainstConstitution(c, { missions: m }, SEAM).map((i) => i.code);
    expect(check({})).toContain('missions_disabled');
    expect(check({ enabled: true })).toContain('yolo_not_allowed');
    expect(check({ enabled: true, allowYolo: true, maxLevel: 1 })).toContain('level_above_ceiling');
    expect(check({ enabled: true, allowYolo: true, maxUsdPerDay: 10 })).toContain(
      'spend_above_ceiling',
    );
    expect(check({ enabled: true, allowYolo: true, maxLevel: 2, maxUsdPerDay: 50 })).toEqual([]);
  });
});

describe('charter cadence.timezone (review N8)', () => {
  it('refuses an unknown IANA zone as charter_invalid and accepts a real one', () => {
    expect(
      codes(yamlOf(charterDoc({ cadence: { report: '08:30', timezone: 'Mars/Olympus' } }))),
    ).toContain('charter_invalid');
    expect(
      parseCharter(yamlOf(charterDoc({ cadence: { report: '08:30', timezone: 'Asia/Kolkata' } })))
        .ok,
    ).toBe(true);
  });
});
