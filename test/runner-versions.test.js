import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRange } from '../src/runner-versions.js';

test('numeric versions respect boundaries, conjunctions and alternatives', () => {
  for (const [range, yes, no] of [
    ['>= 22.0.0 < 25', '24.10.2', '25.0.0'],
    ['>=3.10, <3.13', '3.10.0', '3.9.9'],
    ['20.x || 22.2.*', 'v22.2.1', '22.3.0'],
    ['18.12', '18.12.9', '18.13.0'],
    ['=22.1.2', '22.1.2', '22.1.3'],
    ['==3.12', '3.12.0', '3.12.1'],
    ['==3.12.*', '3.12.4', '3.13.0'],
    ['>20 <=22', '22.10.1', '20.9.4'],
    ['^1.2.3', '1.9.2', '2.0.0'],
    ['^0.2.3', '0.2.8', '0.3.0'],
    ['^0.0.3', '0.0.3', '0.0.4'],
    ['^0.0', '0.0.9', '0.1.0'],
    ['~1.2.3', '1.2.4', '1.3.0'],
    ['~=3.11', '3.12.2', '4.0.0']
  ]) {
    const satisfies = parseRange(range);
    assert.equal(satisfies(yes), true, range);
    assert.equal(satisfies(no), false, range);
  }
});

test('a wildcard still requires a known release and unsupported expressions fail closed', () => {
  const present = parseRange('*');
  assert.equal(present('0.0.0'), true);
  for (const value of [null, '', 'unknown', '1.0.0-beta', 'latest', 1, true, '01', '1.2.3.4', '>=1']) {
    assert.equal(present(value), false);
  }
  for (const spec of [null, 4, '', '>=22 ||', '22 || latest', '<=1.*', '1.0,', 'workspace:*', '1.0-beta']) {
    assert.equal(parseRange(spec), null);
  }
});
