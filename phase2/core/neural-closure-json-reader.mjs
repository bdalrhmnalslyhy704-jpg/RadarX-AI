import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';

/**
 * Read the large object/array format emitted by writeJsonObjectWithArrayStreaming.
 *
 * Metadata is parsed as a small JSON object and each array item is parsed from
 * its own physical line. This avoids Buffer.toString()/JSON.parse() on a
 * multi-hundred-megabyte or multi-gigabyte string while retaining a SHA-256
 * digest of the exact original file bytes.
 */
export async function readJsonObjectWithArrayStreaming(
  inputPath,
  arrayKey = 'rows'
) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new TypeError('NEURAL_STREAM_INPUT_PATH_REQUIRED');
  }
  if (typeof arrayKey !== 'string' || !/^[A-Za-z_$][\\w$]*$/.test(arrayKey)) {
    throw new TypeError('NEURAL_STREAM_ARRAY_KEY_INVALID');
  }

  const input = createReadStream(inputPath);
  const digest = createHash('sha256');
  input.on('data', chunk => digest.update(chunk));
  const lines = createInterface({input, crlfDelay: Infinity});

  const headerLines = [];
  const rows = [];
  let metadata = null;
  let readingRows = false;
  let endedRows = false;
  let endedObject = false;

  for await (const line of lines) {
    const trimmed = line.trim();

    if (!readingRows) {
      if (trimmed === JSON.stringify(arrayKey) + ': [') {
        let last = headerLines.length - 1;
        while (last >= 0 && !headerLines[last].trim()) last--;
        if (last < 0 || !/,$/.test(headerLines[last].trim())) {
          throw new Error('NEURAL_STREAM_ARRAY_HEADER_SEPARATOR_INVALID');
        }
        headerLines[last] = headerLines[last].replace(/,\\s*$/, '');
        metadata = JSON.parse(headerLines.join('\\n').trimEnd() + '\\n}');
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
          throw new Error('NEURAL_STREAM_METADATA_NOT_OBJECT');
        }
        if (Object.prototype.hasOwnProperty.call(metadata, arrayKey)) {
          throw new Error('NEURAL_STREAM_ARRAY_KEY_ALREADY_IN_METADATA');
        }
        readingRows = true;
        continue;
      }
      headerLines.push(line);
      continue;
    }

    if (!endedRows) {
      if (!trimmed) continue;
      if (trimmed === ']') {
        endedRows = true;
        continue;
      }
      // The paired writer emits each JSON.stringify(arrayItem) on one line.
      // Newlines inside strings are escaped by JSON.stringify, not literal.
      const rowText = trimmed.endsWith(',')
        ? trimmed.slice(0, -1)
        : trimmed;
      if (!rowText) continue;
      rows.push(JSON.parse(rowText));
      continue;
    }

    if (!trimmed) continue;
    if (trimmed === '}' && !endedObject) {
      endedObject = true;
      continue;
    }
    throw new Error('NEURAL_STREAM_TRAILING_CONTENT_INVALID');
  }

  if (!readingRows) throw new Error('NEURAL_STREAM_ARRAY_FIELD_NOT_FOUND');
  if (!endedRows) throw new Error('NEURAL_STREAM_ARRAY_TERMINATOR_MISSING');
  if (!endedObject) throw new Error('NEURAL_STREAM_OBJECT_TERMINATOR_MISSING');

  return {
    document: {...metadata, [arrayKey]: rows},
    sha256: digest.digest('hex'),
    row_count: rows.length
  };
}
