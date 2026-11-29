import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import type { Storage, Tool, ToolContext, ToolResult } from '@ethosagent/types';
import { DESKTOP_DESCRIPTIONS } from '../descriptions';
import { DesktopError } from '../errors';
import {
  type Args,
  asArgs,
  DESKTOP_CAPABILITIES,
  type DesktopToolDeps,
  guarded,
  replyNumber,
  replyString,
  strArg,
} from './common';

/** Per-frame chunk and total caps (plan 08 D16; the daemon enforces the same, src/daemon/ops/files.ts). */
const CHUNK_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Where `desktop_get_file` lands files, relative to the turn's working directory. */
const DOWNLOAD_DIR = 'desktop-files';
const PREVIEW_BYTES = 2000;

function storageOf(deps: DesktopToolDeps, ctx: ToolContext): Storage {
  const s = ctx.storage ?? deps.storage;
  if (!s) throw new DesktopError('not_available', 'no Storage is wired for this turn');
  return s;
}

function plainName(a: Args, key = 'name'): string {
  const name = strArg(a, key, 1, 200);
  if (name.includes('/') || name.includes('\\') || name.startsWith('.') || name.includes('\0')) {
    throw new DesktopError(
      'input_invalid',
      `${key} must be a plain file name that does not start with "."`,
    );
  }
  return name;
}

/** Text preview only for content with no NUL byte; the decode replaces a multi-byte char cut at the boundary. */
function isText(bytes: Uint8Array): boolean {
  return !bytes.includes(0);
}

export function createFileTools(deps: DesktopToolDeps): Tool[] {
  const put: Tool = {
    name: 'desktop_put_file',
    description: DESKTOP_DESCRIPTIONS.desktop_put_file,
    toolset: 'desktop',
    maxResultChars: 2_000,
    outputIsUntrusted: true,
    capabilities: DESKTOP_CAPABILITIES,
    isAvailable: () => deps.availability?.().ok ?? true,
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace file to copy in.' },
        ref: {
          type: 'string',
          description: 'Attachment reference to copy in. Use path or ref, not both.',
        },
        name: {
          type: 'string',
          description: 'File name inside ~/Inbox. Defaults to the source name.',
        },
      },
    },
    execute: guarded(deps, async (raw, ctx): Promise<ToolResult> => {
      const a = asArgs(raw);
      if ((a.path === undefined) === (a.ref === undefined)) {
        throw new DesktopError('input_invalid', 'give exactly one of path or ref');
      }
      let sourcePath: string;
      let bytes: Uint8Array | null;
      if (a.ref !== undefined) {
        const att = ctx.attachments;
        if (!att)
          throw new DesktopError('not_available', 'attachments are not available this turn');
        sourcePath = (await att.openByRef(strArg(a, 'ref', 1, 500))).path;
        bytes = await (deps.storage ?? storageOf(deps, ctx)).readBytes(sourcePath);
      } else {
        sourcePath = strArg(a, 'path', 1, 4096);
        bytes = await storageOf(deps, ctx).readBytes(sourcePath);
      }
      if (!bytes) throw new DesktopError('not_found', `no such file: ${sourcePath}`);
      if (bytes.length > MAX_FILE_BYTES) {
        throw new DesktopError(
          'too_large',
          `file is ${bytes.length} bytes; the limit is ${MAX_FILE_BYTES}`,
        );
      }
      const name = a.name !== undefined ? plainName(a) : plainName({ name: basename(sourcePath) });
      const data = bytes;
      let size = 0;
      await deps.manager.runAgentOp(
        ctx.sessionId,
        async (ops) => {
          deps.manager.nextStep(ctx.sessionId);
          let offset = 0;
          do {
            const chunk = data.subarray(offset, offset + CHUNK_BYTES);
            const reply = await ops.request({
              op: 'file_put',
              name,
              data: Buffer.from(chunk).toString('base64'),
              append: offset > 0,
              timeoutMs: 30_000,
            });
            size = replyNumber(reply, 'size');
            offset += CHUNK_BYTES;
          } while (offset < data.length);
        },
        ctx.abortSignal,
      );
      return {
        ok: true,
        value: `desktop_put_file ok · ~/Inbox/${name} · ${size} bytes · sha256 ${createHash('sha256').update(data).digest('hex')}`,
      };
    }),
  };

  const get: Tool = {
    name: 'desktop_get_file',
    description: DESKTOP_DESCRIPTIONS.desktop_get_file,
    toolset: 'desktop',
    maxResultChars: 4_000,
    outputIsUntrusted: true,
    capabilities: DESKTOP_CAPABILITIES,
    isAvailable: () => deps.availability?.().ok ?? true,
    schema: {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string', description: 'File name inside ~/Outbox.' } },
    },
    execute: guarded(deps, async (raw, ctx): Promise<ToolResult> => {
      const a = asArgs(raw);
      const name = plainName(a);
      const storage = storageOf(deps, ctx);
      const chunks: Buffer[] = [];
      await deps.manager.runAgentOp(
        ctx.sessionId,
        async (ops) => {
          deps.manager.nextStep(ctx.sessionId);
          let offset = 0;
          for (;;) {
            const reply = await ops.request({
              op: 'file_get',
              name,
              offset,
              length: CHUNK_BYTES,
              timeoutMs: 30_000,
            });
            const chunk = Buffer.from(replyString(reply, 'data'), 'base64');
            chunks.push(chunk);
            offset += chunk.length;
            if (offset > MAX_FILE_BYTES) throw new DesktopError('too_large', 'file is over 25 MB');
            const eof =
              typeof reply === 'object' && reply !== null && Reflect.get(reply, 'eof') === true;
            if (eof || chunk.length === 0) break;
          }
        },
        ctx.abortSignal,
      );
      const bytes = Buffer.concat(chunks);
      const dir = join(ctx.workingDir, DOWNLOAD_DIR);
      const dest = join(dir, name);
      await storage.mkdir(dir);
      await storage.write(dest, bytes);
      const lines = [
        `desktop_get_file ok · ${dest} · ${bytes.length} bytes · sha256 ${createHash('sha256').update(bytes).digest('hex')}`,
      ];
      if (isText(bytes.subarray(0, PREVIEW_BYTES))) {
        const preview = bytes.subarray(0, PREVIEW_BYTES).toString('utf8');
        lines.push(
          `[file content${bytes.length > PREVIEW_BYTES ? ' (first 2000 bytes)' : ''}]`,
          preview,
        );
      }
      return { ok: true, value: lines.join('\n') };
    }),
  };

  return [put, get];
}
