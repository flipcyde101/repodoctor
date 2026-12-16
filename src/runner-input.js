import fs from 'node:fs';
import path from 'node:path';

export function requireInput(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { inputCode: code });
}

export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function checkKeys(value, allowed, context) {
  requireInput(object(value) && Object.keys(value).every((key) => allowed.includes(key)),
    'invalid_schema', `Check the fields in ${context}. Allowed fields are ${allowed.join(', ')}.`);
}

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
export const namePattern = /^[a-zA-Z0-9@][a-zA-Z0-9._+@:/-]{0,190}$/;
export const validId = (value) => typeof value === 'string' && idPattern.test(value);

export function localPath(file) {
  requireInput(typeof file === 'string' && file.length > 0 && !file.includes('\0') &&
    !/^[\\/]{2}/.test(file), 'invalid_path', 'Use a local file or directory path.');
  return path.resolve(file);
}

export function readText(file, label, optional = false) {
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stats && optional) return null;
  requireInput(stats?.isFile() && stats.size <= 2 * 1024 * 1024,
    'invalid_file', `Provide a regular ${label} file of at most 2 MiB.`);
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

// JSON.parse validates syntax but discards earlier duplicate members. Walk the
// validated text so escapes and punctuation inside strings stay inside strings.
function checkUniqueKeys(text, label) {
  const scopes = [];
  let cursor = 0;
  while (cursor < text.length) {
    const i = cursor++;
    if (text[i] === '{') scopes.push(new Set());
    else if (text[i] === '}') scopes.pop();
    else if (text[i] === '"') {
      const start = i;
      let end = start + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      cursor = end + 1;
      let next = cursor;
      while (next < text.length && ' \t\r\n'.includes(text[next])) next += 1;
      if (text[next] !== ':') continue;

      const key = JSON.parse(text.slice(start, cursor));
      const keys = scopes.at(-1);
      requireInput(!keys.has(key), 'duplicate_key', 'Use unique object keys in ' + label + '.');
      keys.add(key);
    }
  }
}

export function parseDocument(text, label) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    requireInput(false, 'invalid_json', `Correct the JSON in ${label}.`);
  }
  requireInput(object(value), 'invalid_schema', `Expected an object in ${label}.`);
  checkUniqueKeys(text, label);
  return value;
}

export function readDocument(file, label) {
  const value = parseDocument(readText(localPath(file), label), label);
  requireInput(value.schemaVersion === 1, 'unsupported_schema', `Use schemaVersion 1 for ${label}.`);
  return value;
}
