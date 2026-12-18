import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

import {writeJsonObjectWithArrayStreaming} from '../core/neural-closure-json-writer.mjs';
import {readJsonObjectWithArrayStreaming} from '../core/neural-closure-json-reader.mjs';

test('streaming JSON array reader preserves metadata, rows, Unicode and exact file hash', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'radarx-neural-json-reader-'));
  const path = join(directory, 'dataset.json');
  try {
    const source = {
      schema: 'RADARX_STREAMING_TEST_V1',
      source_commit_sha: 'a'.repeat(40),
      universe: {
        symbols: ['BTCUSDT', '币安人生USDT'],
        details: {eligible: 2, notes: 'first line\\nsecond line'}
      },
      rows: Array.from({length: 250}, (_, index) => ({
        id: 'PAIR' + index + ':' + (index * 900000),
        target: index % 2,
        features: {momentum: index / 100, liquidity: [index, index + 1]},
        temporal_sequence: Array.from({length: 24}, (__, step) =>
          Array.from({length: 29}, (___, channel) => index + step + channel)
        ),
        note: index === 0 ? 'علامة\\nUnicode ✓' : 'row-' + index
      }))
    };

    await writeJsonObjectWithArrayStreaming(path, source, 'rows');
    const parsed = await readJsonObjectWithArrayStreaming(path, 'rows');
    const bytes = await readFile(path);
    const expectedHash = createHash('sha256').update(bytes).digest('hex');

    assert.deepEqual(parsed.document, source);
    assert.equal(parsed.row_count, source.rows.length);
    assert.equal(parsed.sha256, expectedHash);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('streaming JSON array reader fails closed on malformed array items', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'radarx-neural-json-reader-invalid-'));
  const path = join(directory, 'dataset.json');
  try {
    await writeFile(path, '{"schema":"broken",\n  "rows": [\n    {not-json}\n  ]\n}\n');
    await assert.rejects(
      readJsonObjectWithArrayStreaming(path, 'rows'),
      /Unexpected token|Expected property name|JSON/
    );
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});
