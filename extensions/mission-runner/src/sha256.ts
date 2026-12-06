import { createHash } from 'node:crypto';

/** Hex SHA-256 of a UTF-8 string: the charter file, grant and report-facts digests. */
export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
