import { deletingPathExtension, pathExtension } from './core/contentType.ts';
import { generateObjectKey } from './core/objectKey.ts';

const AT_ONCE = 6;
/** Files are read into memory; this much of them at once, or one that is larger. */
const MAX_BYTES_AT_ONCE = 500_000_000;

/** Templates whose keys differ for every file, or only match for the same bytes. */
const UNIQUE = ['{short}', '{uuid}', '{random}', '{sha256}'];

/**
 * Files that may want the same key, or null for one that can't. `uploadFile`
 * looks for a free name in the bucket ("a 2.png"), which doesn't know about
 * a file still on its way, so files of one group go up one after another.
 */
export function keyGroup(template: string, filename: string, date: Date): string | null {
  if (UNIQUE.some((token) => template.includes(token))) return null;
  const key = generateObjectKey(template, filename, { date });
  const slash = key.lastIndexOf('/') + 1;
  let stem = deletingPathExtension(key.slice(slash));
  while (/ \d+$/.test(stem)) stem = stem.replace(/ \d+$/, '');
  return `${key.slice(0, slash)}${stem}.${pathExtension(key)}`;
}

/**
 * Runs `work` for every item, several at once; the results are in the items'
 * order. After a failure nothing new is started, and the first item's error
 * that failed is thrown once the running ones are done.
 */
export async function runSeveral<T, R>(
  items: T[],
  { group, size, work }: { group: (item: T) => string | null; size: (item: T) => number; work: (item: T) => Promise<R> },
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const groups = items.map(group);
  const waiting = items.map((_, index) => index);
  const running = new Map<number, Promise<void>>();
  const errors = new Map<number, unknown>();
  let bytes = 0;

  for (;;) {
    for (let at = 0; errors.size === 0 && at < waiting.length && running.size < AT_ONCE; ) {
      const index = waiting[at];
      const held = groups[index] !== null && [...running.keys(), ...waiting.slice(0, at)].some((other) => groups[other] === groups[index]);
      if (held) {
        at += 1;
        continue;
      }
      const weight = size(items[index]);
      if (running.size > 0 && bytes + weight > MAX_BYTES_AT_ONCE) break;
      waiting.splice(at, 1);
      bytes += weight;
      const job = work(items[index]).then(
        (result) => void (results[index] = result),
        (error: unknown) => void errors.set(index, error),
      );
      running.set(
        index,
        job.then(() => {
          running.delete(index);
          bytes -= weight;
        }),
      );
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  if (errors.size > 0) throw errors.get(Math.min(...errors.keys()));
  return results;
}
