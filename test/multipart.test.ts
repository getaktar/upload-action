import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DestinationConfig } from '../src/core/types.ts';
import { PART_SIZE, PARTS_AT_ONCE, S3Client, type HttpClient, type HttpRequest } from '../src/s3/client.ts';

const destination: DestinationConfig = {
  id: 'D1',
  name: 'Test',
  preset: 'customS3',
  endpoint: 'http://127.0.0.1:9',
  region: 'us-east-1',
  bucket: 'b',
  publicBaseURL: 'https://files.example.com',
  objectPathTemplate: '{filename}.{ext}',
  forcePathStyle: true,
};
const keys = { accessKeyId: 'a', secretAccessKey: 's' };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const answer = (status: number, text = '', headers: Record<string, string> = {}) => ({ status, headers, text, arrayBuffer: new ArrayBuffer(0) });

/** A bucket that takes parts: `part` decides what happens to each. */
function bucket(part: (partNumber: number, attempt: number) => Promise<number>) {
  const seen = { running: 0, most: 0, started: [] as number[], sizes: new Map<number, number>(), complete: '', aborted: null as { running: number } | null };
  const http: HttpClient = async (request: HttpRequest) => {
    const query = new URL(request.url).searchParams;
    if (query.has('uploads')) return answer(200, '<UploadId>U1</UploadId>');
    if (request.method === 'DELETE') {
      seen.aborted = { running: seen.running };
      return answer(204);
    }
    if (request.method === 'POST') {
      seen.complete = String(request.body);
      return answer(200, '<Result/>');
    }
    const partNumber = Number(query.get('partNumber'));
    seen.started.push(partNumber);
    seen.sizes.set(partNumber, (request.body as ArrayBuffer).byteLength);
    seen.most = Math.max(seen.most, ++seen.running);
    try {
      const status = await part(partNumber, seen.started.filter((n) => n === partNumber).length);
      return answer(status, status === 200 ? '' : '<Error><Code>X</Code></Error>', { ETag: `"e${partNumber}"` });
    } finally {
      seen.running--;
    }
  };
  return { http, seen };
}

const data = new ArrayBuffer(PART_SIZE * 6 + 10);

test('parts go up a few at once and are completed in order', async () => {
  // Later parts finish first.
  const { http, seen } = bucket(async (n) => (await pause(5 * (8 - n)), 200));
  const progress: number[] = [];
  await new S3Client(destination, keys, http).upload('big.bin', data, { contentType: 'application/octet-stream', onProgress: (f) => progress.push(f) });
  assert.equal(seen.most, PARTS_AT_ONCE);
  assert.deepEqual([...seen.complete.matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"?(?:&quot;)?e(\d+)/g)].map((m) => [m[1], m[2]]), ['1', '2', '3', '4', '5', '6', '7'].map((n) => [n, n]));
  assert.equal(seen.sizes.get(7), 10);
  assert.equal([...seen.sizes.values()].reduce((a, b) => a + b, 0), data.byteLength);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.equal(progress.length, 7);
  assert.equal(progress.at(-1), 1);
  assert.equal(seen.aborted, null);
});

test('fewer parts at once when asked', async () => {
  const { http, seen } = bucket(async () => (await pause(2), 200));
  await new S3Client(destination, keys, http, 2).upload('big.bin', data, { contentType: 'application/octet-stream' });
  assert.equal(seen.most, 2);
});

test('a part that fails for good stops the rest, and the upload is given up once nothing is on its way', async () => {
  const { http, seen } = bucket(async (n) => {
    if (n === 2) return 403;
    await pause(40);
    return 200;
  });
  await assert.rejects(new S3Client(destination, keys, http).upload('big.bin', data, { contentType: 'application/octet-stream' }));
  assert.deepEqual(seen.started, [1, 2, 3]);
  assert.deepEqual(seen.aborted, { running: 0 });
  assert.equal(seen.complete, '');
});

test('a part is tried again after a server error, but not once another has failed', async () => {
  const again = bucket(async (n, attempt) => (n === 3 && attempt === 1 ? 503 : 200));
  await new S3Client(destination, keys, again.http).upload('big.bin', data, { contentType: 'application/octet-stream' });
  assert.equal(again.seen.started.filter((n) => n === 3).length, 2);

  const given = bucket(async (n) => {
    if (n === 1) return 503;
    await pause(20);
    return n === 2 ? 403 : 200;
  });
  await assert.rejects(new S3Client(destination, keys, given.http).upload('big.bin', data, { contentType: 'application/octet-stream' }));
  assert.equal(given.seen.started.filter((n) => n === 1).length, 1);
  assert.deepEqual(given.seen.aborted, { running: 0 });
});
