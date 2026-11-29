import { describe, expect, it } from 'vitest';
import { CLOUD_METADATA_CIDRS, isCloudMetadataHost } from '../cloud-metadata';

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
