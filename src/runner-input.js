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

export function parseDocument(text, label) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    requireInput(false, 'invalid_json', `Correct the JSON in ${label}.`);
  }
  requireInput(object(value), 'invalid_schema', `Expected an object in ${label}.`);
  return value;
}

export function readDocument(file, label) {
  const value = parseDocument(readText(localPath(file), label), label);
  requireInput(value.schemaVersion === 1, 'unsupported_schema', `Use schemaVersion 1 for ${label}.`);
  return value;
}
