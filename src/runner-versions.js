// Deliberately small numeric range dialect. Unknown syntax never means "any".
function parts(text) {
  if (typeof text !== 'string' || !/^v?(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,2}$/.test(text)) return null;
  const values = text.replace(/^v/, '').split('.').map(Number);
  return values.every(Number.isSafeInteger) ? values : null;
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

function comparator(token) {
  if (/^[xX*]$/.test(token)) return () => true;
  const [, op, raw] = /^(>=|<=|==|~=|>|<|=|\^|~)?(.+)$/.exec(token);
  const prefix = raw.replace(/\.[xX*]$/, '');
  const target = parts(prefix);
  if (!target || (raw !== prefix && (target.length === 3 || (op && op !== '==' && op !== '=')))) {
    return null;
  }
  // A partial bare pin specifies a family, e.g. 20.2 permits 20.2.9.
  const same = (actual, n) => compare(actual.slice(0, n), target.slice(0, n)) === 0;
  switch (op) {
    case '>=': return (v) => compare(v, target) >= 0;
    case '<': return (v) => compare(v, target) < 0;
    case '<=': return (v) => compare(v.slice(0, target.length), target) <= 0;
    case '>': return (v) => compare(v.slice(0, target.length), target) > 0;
    case '^': {
      const first = target.findIndex((n) => n !== 0);
      const count = first < 0 ? target.length : first + 1;
      return (v) => compare(v, target) >= 0 && same(v, count);
    }
    case '~': return (v) => compare(v, target) >= 0 && same(v, Math.min(2, target.length));
    case '~=': return target.length < 2 ? null : (v) => compare(v, target) >= 0 && same(v, target.length - 1);
    case '==': if (prefix === raw) return (v) => compare(v, target) === 0;
  }
  return (v) => same(v, target.length);
}

export function parseRange(range) {
  if (typeof range !== 'string' || !range.trim() || range.length > 256) return null;
  const groups = [];
  for (const clause of range.split('||')) {
    if (!clause.trim() || /(^|,)\s*(,|$)/.test(clause)) return null;
    const tokens = clause.trim().replace(/([<>=~^])\s+(?=v?\d)/g, '$1').split(/\s*,\s*|\s+/);
    const checks = tokens.map(comparator);
    if (checks.includes(null)) return null;
    groups.push(checks);
  }
  return (version) => {
    const actual = parts(version);
    return actual !== null && groups.some((checks) => checks.every((check) => check(actual)));
  };
}
