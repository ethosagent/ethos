import { OpError } from '../types';
import { type Args, type Ctx, decodeBase64, intArg, strArg } from './context';

export const MAX_CHUNK_BYTES = 1024 * 1024;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

function enoent(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'ENOENT';
}

export async function filePutOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const { fs, homeDir } = ctx.deps;
  const name = strArg(args, 'name', { min: 1, max: 200 });
  if (name.includes('/') || name.includes('\\') || name.startsWith('.')) {
    throw new OpError(
      'input_invalid',
      'name must be a plain file name that does not start with "."',
    );
  }
  const append = args.append === true;
  const chunk = decodeBase64(args.data, MAX_CHUNK_BYTES);
  const dir = `${homeDir}/Inbox`;
  const dest = `${dir}/${name}`;
  await fs.mkdir(dir);
  let existing = 0;
  try {
    const st = await fs.lstat(dest);
    if (!st.isFile()) throw new OpError('forbidden', `${name} exists and is not a regular file`);
    existing = st.size;
  } catch (e) {
    if (!enoent(e)) throw e;
  }
  const size = (append ? existing : 0) + chunk.length;
  if (size > MAX_FILE_BYTES) throw new OpError('too_large', `file exceeds ${MAX_FILE_BYTES} bytes`);
  await fs.writeFile(dest, chunk, { append });
  return { path: dest, size };
}

/**
 * Resolves `name` inside Outbox. Enforced here, and pinned by
 * src/daemon/__tests__/desktopd-files.test.ts: `..` segments are refused, absolute
 * paths must already sit under Outbox, and every component is lstat'ed so a
 * symlink anywhere on the path is refused. Hard links and a swap between the
 * lstat and the read (a race with an app running as the same user) are not
 * covered: the container, not this check, is the boundary.
 */
async function resolveOutbox(ctx: Ctx, name: string): Promise<string> {
  const { fs, homeDir } = ctx.deps;
  const outbox = `${homeDir}/Outbox`;
  let rel = name;
  if (name.startsWith('/')) {
    if (!name.startsWith(`${outbox}/`)) throw new OpError('forbidden', 'path is outside Outbox');
    rel = name.slice(outbox.length + 1);
  }
  const segments = rel.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..'))
    throw new OpError('input_invalid', 'path must not contain ..');
  if (segments.length === 0) throw new OpError('input_invalid', 'path is empty');
  let current = outbox;
  const root = await fs.lstat(current).catch((e: unknown) => {
    if (enoent(e)) throw new OpError('not_found', 'Outbox does not exist');
    throw e;
  });
  if (!root.isDirectory()) throw new OpError('forbidden', 'Outbox is not a directory');
  for (const [i, seg] of segments.entries()) {
    current = `${current}/${seg}`;
    const st = await fs.lstat(current).catch((e: unknown) => {
      if (enoent(e)) throw new OpError('not_found', `${seg} not found in Outbox`);
      throw e;
    });
    if (st.isSymbolicLink()) throw new OpError('forbidden', `${seg} is a symlink`);
    const last = i === segments.length - 1;
    if (last ? !st.isFile() : !st.isDirectory()) {
      throw new OpError('forbidden', `${seg} is not ${last ? 'a regular file' : 'a directory'}`);
    }
  }
  return current;
}

export async function fileGetOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const path = await resolveOutbox(ctx, strArg(args, 'name', { min: 1, max: 1024 }));
  const offset = intArg(args, 'offset', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
  const length = intArg(args, 'length', {
    min: 1,
    max: MAX_CHUNK_BYTES,
    fallback: MAX_CHUNK_BYTES,
  });
  const { size } = await ctx.deps.fs.lstat(path);
  const data = await ctx.deps.fs.read(path, offset, length);
  return {
    path,
    size,
    offset,
    data: data.toString('base64'),
    eof: offset + data.length >= size,
  };
}
