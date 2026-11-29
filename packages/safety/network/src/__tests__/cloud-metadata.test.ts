import { describe, expect, it } from 'vitest';
import { CLOUD_METADATA_CIDRS, cidrOverlapsMetadata, isCloudMetadataHost } from '../cloud-metadata';

describe('isCloudMetadataHost', () => {
  it.each([
    ['169.254.169.254'],
    ['metadata.google.internal'],
    ['metadata'],
    ['metadata.azure.com'],
    ['metadata.aws.amazon.com'],
    ['fd00:ec2::254'],
    ['100.100.100.200'],
    ['169.254.0.23'],
  ])('flags %s', (host) => {
    expect(isCloudMetadataHost(host)).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isCloudMetadataHost('METADATA.GOOGLE.INTERNAL')).toBe(true);
  });

  it('strips IPv6 brackets', () => {
    expect(isCloudMetadataHost('[fd00:ec2::254]')).toBe(true);
  });

  it('does not flag normal hosts', () => {
    expect(isCloudMetadataHost('example.com')).toBe(false);
    expect(isCloudMetadataHost('169.253.169.254')).toBe(false);
    expect(isCloudMetadataHost('::ffff:8.8.8.8')).toBe(false);
    expect(isCloudMetadataHost('::1')).toBe(false);
    expect(isCloudMetadataHost('64:ff9b::808:808')).toBe(false);
  });

  it('treats all of link-local 169.254.0.0/16 as metadata', () => {
    expect(isCloudMetadataHost('169.254.169.255')).toBe(true);
    expect(isCloudMetadataHost('169.254.0.1')).toBe(true);
  });

  it.each([
    '::ffff:169.254.169.254',
    '[::ffff:169.254.169.254]',
    '::ffff:a9fe:a9fe',
    '::FFFF:A9FE:A9FE',
    '0:0:0:0:0:ffff:a9fe:a9fe',
    '::ffff:100.100.100.200',
    '::ffff:6464:64c8',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::169.254.169.254',
    '::a9fe:a9fe',
  ])('flags the IPv6-embedded metadata address %s (DSK-004)', (host) => {
    expect(isCloudMetadataHost(host)).toBe(true);
  });
});

describe('CLOUD_METADATA_CIDRS', () => {
  it('is link-local plus every metadata IP literal, and no hostname', () => {
    expect(CLOUD_METADATA_CIDRS).toEqual([
      '169.254.0.0/16',
      '169.254.169.254/32',
      'fd00:ec2::254/128',
      '100.100.100.200/32',
      '169.254.0.23/32',
    ]);
  });
});

// Moved from extensions/execution-sandbox/src/__tests__/egress.test.ts with the function: the
// sandbox egress plan refuses an allow entry this answers true for (`floorBreach`, egress.ts).
describe('cidrOverlapsMetadata', () => {
  it.each([
    '169.254.0.0/16',
    '169.254.169.254',
    '169.254.7.0/24',
    '0.0.0.0/0',
    '::/0',
    '100.64.0.0/10', // contains Alibaba's 100.100.100.200
    '100.100.100.200/32',
    '::ffff:169.254.169.254', // IPv4-mapped
    '::ffff:a9fe:a9fe',
    '::169.254.169.254', // IPv4-compatible
    '64:ff9b::169.254.169.254', // NAT64
    '64:ff9b::/96',
    'fd00:ec2::/32',
    'fd00:ec2::254',
  ])('%s overlaps the floor', (cidr) => {
    expect(cidrOverlapsMetadata(cidr)).toBe(true);
  });

  it.each([
    '10.0.0.0/8',
    '100.0.0.0/10',
    '100.128.0.0/10',
    '169.255.0.0/16',
    '2001:db8::/32',
    '140.82.112.0/20',
  ])('%s does not', (cidr) => {
    expect(cidrOverlapsMetadata(cidr)).toBe(false);
  });

  it('an unparsable entry is treated as overlapping (fail safe)', () => {
    expect(cidrOverlapsMetadata('not-a-cidr')).toBe(true);
    expect(cidrOverlapsMetadata('10.0.0.0/33')).toBe(true);
  });
});
