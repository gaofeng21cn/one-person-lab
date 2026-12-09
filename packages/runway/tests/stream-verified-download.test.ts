import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { streamVerifiedDownload } from '../src/index.ts';

const TEST_URL = ['https:', '', 'mirror.example.test', 'runtime-deps', 'codex', 'codex-1.0.0.tgz'].join('/');

function computeDigests(buf: Buffer): { sha256: string; sha512Integrity: string } {
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const sha512Integrity = `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
  return { sha256, sha512Integrity };
}

function getHeader(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  const h = new Headers(init.headers);
  return h.get(name);
}

test('streamVerifiedDownload resumes across socket reset and premature EOF via HTTP 206 Range with If-Range', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stream-resume-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const payload = crypto.randomBytes(96 * 1024);
  const { sha256, sha512Integrity } = computeDigests(payload);
  const dest = path.join(tmpDir, 'codex-1.0.0.tgz');

  const observedRanges: Array<{ range: string | null; ifRange: string | null }> = [];
  let callIndex = 0;

  const mockFetch: typeof fetch = async (_url, init) => {
    const step = callIndex;
    callIndex += 1;
    observedRanges.push({
      range: getHeader(init, 'range'),
      ifRange: getHeader(init, 'if-range'),
    });

    if (step === 0) {
      // Attempt 0: stream first 30 KiB then throw network reset error.
      const firstSlice = payload.subarray(0, 30 * 1024);
      let emitted = false;
      const body = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (!emitted) {
            emitted = true;
            ctrl.enqueue(firstSlice);
            return;
          }
          ctrl.error(new TypeError('terminated'));
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Length': String(payload.byteLength),
          ETag: '"codex-etag-v1"',
        },
      });
    }

    if (step === 1) {
      // Attempt 1: server honors Range 30720-, sends 34 KiB (to 64 KiB), then closes prematurely before 96 KiB!
      const partialSlice = payload.subarray(30 * 1024, 64 * 1024);
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(partialSlice.subarray(0, 16 * 1024));
          ctrl.enqueue(partialSlice.subarray(16 * 1024));
          ctrl.close();
        },
      });
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${30 * 1024}-${payload.byteLength - 1}/${payload.byteLength}`,
        },
      });
    }

    // Attempt 2: server honors Range 65536- and delivers remaining 32 KiB cleanly.
    const tailSlice = payload.subarray(64 * 1024);
    return new Response(tailSlice, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${64 * 1024}-${payload.byteLength - 1}/${payload.byteLength}`,
        'Content-Length': String(tailSlice.byteLength),
      },
    });
  };

  await streamVerifiedDownload({
    url: TEST_URL,
    destination: dest,
    expectedSha256: sha256,
    expectedSha512Integrity: sha512Integrity,
    retryDelayMs: 5,
    fetchImpl: mockFetch,
  });

  assert.equal(callIndex, 3);
  assert.deepEqual(observedRanges, [
    { range: null, ifRange: null },
    { range: `bytes=${30 * 1024}-`, ifRange: '"codex-etag-v1"' },
    { range: `bytes=${64 * 1024}-`, ifRange: '"codex-etag-v1"' },
  ]);
  assert.equal(fs.existsSync(`${dest}.part`), false);
  assert.equal(Buffer.compare(fs.readFileSync(dest), payload), 0);
});

test('streamVerifiedDownload detects low-speed trickle stalls and resumes from last flushed byte', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stream-lowspeed-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const payload = crypto.randomBytes(48 * 1024);
  const { sha256, sha512Integrity } = computeDigests(payload);
  const dest = path.join(tmpDir, 'agy.tar.gz');

  let calls = 0;
  let resumedFromOffset = -1;

  const mockFetch: typeof fetch = async (_url, init) => {
    const attempt = calls;
    calls += 1;

    if (attempt === 0) {
      // Burst 12 KiB immediately, then trickle 8 bytes every 25ms (~320 B/s << 16 KiB/s) so idle timer never expires!
      let cursor = 12 * 1024;
      let timer: NodeJS.Timeout | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(payload.subarray(0, cursor));
          timer = setInterval(() => {
            if (cursor >= payload.byteLength) {
              if (timer) clearInterval(timer);
              ctrl.close();
              return;
            }
            const next = Math.min(cursor + 8, payload.byteLength);
            try {
              ctrl.enqueue(payload.subarray(cursor, next));
              cursor = next;
            } catch {
              if (timer) clearInterval(timer);
            }
          }, 25);
          timer.unref?.();
        },
        cancel() {
          if (timer) clearInterval(timer);
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Length': String(payload.byteLength),
          ETag: '"agy-etag"',
        },
      });
    }

    const rangeHdr = getHeader(init, 'range') ?? '';
    const m = rangeHdr.match(/^bytes=(\d+)-$/);
    assert.ok(m, `Expected Range header on low-speed resume, got '${rangeHdr}'`);
    resumedFromOffset = Number(m[1]);
    assert.ok(resumedFromOffset >= 12 * 1024 && resumedFromOffset < payload.byteLength);

    const rest = payload.subarray(resumedFromOffset);
    return new Response(rest, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${resumedFromOffset}-${payload.byteLength - 1}/${payload.byteLength}`,
        'Content-Length': String(rest.byteLength),
      },
    });
  };

  const startedAt = performance.now();
  await streamVerifiedDownload({
    url: TEST_URL,
    destination: dest,
    expectedSha256: sha256,
    expectedSha512Integrity: sha512Integrity,
    idleTimeoutMs: 10_000,
    minSpeedBytesPerSec: 16 * 1024,
    lowSpeedDurationMs: 160,
    retryDelayMs: 5,
    fetchImpl: mockFetch,
  });
  const elapsedMs = performance.now() - startedAt;

  assert.equal(calls, 2);
  assert.ok(elapsedMs < 2_500, `Low-speed detector should abort quickly without waiting for idleTimeoutMs (took ${elapsedMs}ms)`);
  assert.equal(Buffer.compare(fs.readFileSync(dest), payload), 0);
  assert.equal(fs.existsSync(`${dest}.part`), false);
});

test('streamVerifiedDownload truncates staging file and resets digests when server responds HTTP 200 instead of 206', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stream-200-reset-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const payload = crypto.randomBytes(40 * 1024);
  const { sha256, sha512Integrity } = computeDigests(payload);
  const dest = path.join(tmpDir, 'full-200.tgz');

  let calls = 0;
  const mockFetch: typeof fetch = async (_url, init) => {
    const step = calls;
    calls += 1;
    if (step === 0) {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (!sent) {
            sent = true;
            ctrl.enqueue(payload.subarray(0, 16 * 1024));
            return;
          }
          ctrl.error(new TypeError('socket hang up'));
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Length': String(payload.byteLength) },
      });
    }

    assert.equal(getHeader(init, 'range'), `bytes=${16 * 1024}-`);
    // Server ignores Range and returns full 200 payload from byte 0.
    return new Response(payload, {
      status: 200,
      headers: { 'Content-Length': String(payload.byteLength) },
    });
  };

  await streamVerifiedDownload({
    url: TEST_URL,
    destination: dest,
    expectedSha256: sha256,
    expectedSha512Integrity: sha512Integrity,
    retryDelayMs: 5,
    fetchImpl: mockFetch,
  });

  assert.equal(calls, 2);
  assert.equal(Buffer.compare(fs.readFileSync(dest), payload), 0);
  assert.equal(fs.existsSync(`${dest}.part`), false);
});

test('streamVerifiedDownload fails closed without wasted retries on HTTP 404 or mismatched 206 Content-Range and cleans .part', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stream-failclosed-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. HTTP 404 must not retry.
  let calls404 = 0;
  const dest404 = path.join(tmpDir, 'missing.tgz');
  await assert.rejects(
    streamVerifiedDownload({
      url: TEST_URL,
      destination: dest404,
      retryDelayMs: 5,
      fetchImpl: async () => {
        calls404 += 1;
        return new Response('not found', { status: 404 });
      },
    }),
    /HTTP 404/,
  );
  assert.equal(calls404, 1);
  assert.equal(fs.existsSync(dest404), false);
  assert.equal(fs.existsSync(`${dest404}.part`), false);

  // 2. Mismatched Content-Range start offset on 206 must fail closed immediately and clean up .part.
  let callsBadRange = 0;
  const destBadRange = path.join(tmpDir, 'bad-range.tgz');
  await assert.rejects(
    streamVerifiedDownload({
      url: TEST_URL,
      destination: destBadRange,
      retryDelayMs: 5,
      fetchImpl: async () => {
        const step = callsBadRange;
        callsBadRange += 1;
        if (step === 0) {
          let emitted = false;
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(ctrl) {
                if (!emitted) {
                  emitted = true;
                  ctrl.enqueue(Buffer.alloc(1024, 0x41));
                  return;
                }
                ctrl.error(new TypeError('reset'));
              },
            }),
            { status: 200, headers: { 'Content-Length': '4096' } },
          );
        }
        // Buggy server returns 206 starting at byte 0 instead of requested byte 1024!
        return new Response(Buffer.alloc(4096, 0x41), {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-4095/4096' },
        });
      },
    }),
    /Invalid HTTP 206 Content-Range/,
  );
  assert.equal(callsBadRange, 2);
  assert.equal(fs.existsSync(destBadRange), false);
  assert.equal(fs.existsSync(`${destBadRange}.part`), false);
});
