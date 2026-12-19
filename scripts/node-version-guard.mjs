/**
 * Shared Node.js version gate for build scripts.
 *
 * CVE-2026-143945: Node 26.x < 26.15.1 and 27 alpha < 27.0.0-alpha.0.4.0 have a
 * critical JSON.parse memory corruption vulnerability. Compare parsed numeric
 * components instead of strings so versions such as 26.9.0 are handled
 * correctly (a lexicographic comparison would consider 26.9.0 > 26.15.1).
 */

function parseVersion(input) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(input.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.').filter(Boolean) : [],
  }
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      const difference = Number(a) - Number(b)
      if (difference !== 0) return difference > 0 ? 1 : -1
      continue
    }
    if (aNumeric) return -1
    if (bNumeric) return 1
    return a.localeCompare(b) > 0 ? 1 : -1
  }
  return 0
}

function compareParsed(left, right) {
  if (left.major !== right.major) return left.major > right.major ? 1 : -1
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1
  return comparePrerelease(left.prerelease, right.prerelease)
}

export function isVulnerableNode(version) {
  const parsed = parseVersion(version)
  if (!parsed) return false
  if (parsed.major === 26) {
    return compareParsed(parsed, { major: 26, minor: 15, patch: 1, prerelease: [] }) < 0
  }
  if (parsed.major === 27) {
    // Only the 27.0.0 alpha line before alpha.0.4.0 is affected.
    return (
      compareParsed(parsed, {
        major: 27,
        minor: 0,
        patch: 0,
        prerelease: ['alpha', '0', '4', '0'],
      }) < 0
    )
  }
  return false
}

export function assertSafeNode(label, version = process.version) {
  if (!isVulnerableNode(version)) return
  console.error(
    `[${label}] FATAL: Node ${version} is affected by CVE-2026-143945 (JSON.parse memory corruption). ` +
      'Upgrade to Node 26.15.1+ / 27.0.0-alpha.0.4.0+ or switch to Node 24.x (recommended).',
  )
  process.exit(1)
}
