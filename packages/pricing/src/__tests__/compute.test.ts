import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTE_PRICING,
  estimateComputeCost,
  findComputeRate,
  resetUnknownComputeReports,
  setUnknownComputeReporter,
} from '../index';

const shape = { vcpu: 2, memGiB: 4, seconds: 3600 };

afterEach(() => {
  setUnknownComputeReporter(undefined);
  resetUnknownComputeReports();
});

describe('estimateComputeCost (plan 07 D14, plan 08 Task 0.8)', () => {
  it('E2B 2 vCPU / 4 GiB / 3600 s = $0.1656', () => {
    const est = estimateComputeCost('e2b', shape);
    expect(est.basis).toBe('priced');
    expect(est.costUsd).toBeCloseTo(0.1656, 10);
  });

  it('Daytona, same shape: (2 × 0.0504 + 4 × 0.0162) per hour', () => {
    const est = estimateComputeCost('daytona', shape);
    expect(est.basis).toBe('priced');
    expect(est.costUsd).toBeCloseTo(2 * 0.0504 + 4 * 0.0162, 10);
  });

  it('Daytona flags storage while stopped or archived as unpriced; E2B and Modal do not (plan T11)', () => {
    const daytona = findComputeRate('daytona');
    expect(daytona?.storageGibHourUsd).toBe(0.000108);
    expect(daytona?.unpricedWhileHibernated).toMatch(
      /storage while stopped or archived is billed by Daytona and not counted/,
    );
    expect(daytona?.unpricedWhileHibernated).toContain('https://www.daytona.io/pricing');
    expect(findComputeRate('e2b')?.unpricedWhileHibernated).toBeUndefined();
    expect(findComputeRate('modal')?.unpricedWhileHibernated).toBeUndefined();
  });

  it('Modal is priced from a secondary source and says so', () => {
    const row = COMPUTE_PRICING.find((r) => r.provider === 'modal');
    expect(row?.source).toBe('secondary');
    expect(estimateComputeCost('modal', shape).costUsd).toBeCloseTo(
      (0.1419 / 2) * 2 + 0.024 * 4,
      10,
    );
  });

  it('every row carries asOf and a source', () => {
    for (const row of COMPUTE_PRICING) {
      expect(row.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(['vendor', 'secondary', 'local', 'unknown']).toContain(row.source);
    }
  });

  it('fake → $0, basis local', () => {
    expect(estimateComputeCost('fake', shape)).toEqual({ costUsd: 0, basis: 'local' });
  });

  it.each(['vercel', 'agentcore', 'fly-machines'])(
    '%s has a row whose rate is unknown → $0, basis unknown, reported once',
    (provider) => {
      expect(findComputeRate(provider)?.source).toBe('unknown');
      const seen = vi.fn();
      setUnknownComputeReporter(seen);
      expect(estimateComputeCost(provider, shape)).toEqual({ costUsd: 0, basis: 'unknown' });
      estimateComputeCost(provider, shape);
      expect(seen).toHaveBeenCalledTimes(1);
    },
  );

  it('an unknown provider → $0, basis unknown, reported once', () => {
    const seen = vi.fn();
    setUnknownComputeReporter(seen);
    expect(estimateComputeCost('acme/cloud', shape)).toEqual({ costUsd: 0, basis: 'unknown' });
    estimateComputeCost('acme/cloud', shape);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith('acme/cloud');
  });
});

describe('a plugin-declared rate (plan 08 Task 3.6)', () => {
  const declared = { vcpuSecondUsd: 0.00001, gibSecondUsd: 0.000002 };

  it('prices a provider the table does not list', () => {
    const est = estimateComputeCost('sandbox-example/local', shape, declared);
    expect(est.basis).toBe('priced');
    expect(est.costUsd).toBeCloseTo((2 * 0.00001 + 4 * 0.000002) * 3600, 10);
  });

  it('never overrides a first-party row', () => {
    expect(
      estimateComputeCost('e2b', shape, { vcpuSecondUsd: 1, gibSecondUsd: 1 }).costUsd,
    ).toBeCloseTo(0.1656, 10);
  });

  it('without one, a plugin provider stays unknown at $0', () => {
    expect(estimateComputeCost('sandbox-example/local', shape)).toEqual({
      costUsd: 0,
      basis: 'unknown',
    });
  });
});
