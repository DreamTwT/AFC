export function windowsFileVersion(version) {
  const numeric = String(version || '')
    .split('-')[0]
    .split('.')
    .slice(0, 4)
    .map((part) => Number.parseInt(part, 10));
  while (numeric.length < 4) numeric.push(0);
  return numeric.map((part) => (Number.isInteger(part) && part >= 0 ? part : 0)).join('.');
}

function parseVersion(version) {
  const value = String(version || '').trim();
  const match = value.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u);
  if (!match) throw new Error(`无法比较的发布版本：${value || '空'}`);
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4]?.split('.') || [],
  };
}

function compareIdentifier(left, right) {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left.localeCompare(right, 'en');
}

export function compareReleaseVersions(leftVersion, rightVersion) {
  const left = parseVersion(leftVersion);
  const right = parseVersion(rightVersion);
  for (let index = 0; index < left.core.length; index += 1) {
    if (left.core[index] !== right.core[index])
      return Math.sign(left.core[index] - right.core[index]);
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === right.prerelease.length ? 0 : left.prerelease.length ? -1 : 1;
  }
  const identifiers = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < identifiers; index += 1) {
    if (left.prerelease[index] === undefined) return -1;
    if (right.prerelease[index] === undefined) return 1;
    const compared = compareIdentifier(left.prerelease[index], right.prerelease[index]);
    if (compared !== 0) return Math.sign(compared);
  }
  return 0;
}
