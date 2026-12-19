import assert from 'node:assert/strict'
import { isVulnerableNode } from '../scripts/node-version-guard.mjs'

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(error)
  }
}

console.log('\nBuild version guard')

test('Node 26.9.0 is vulnerable (numeric, not lexicographic, comparison)', () => {
  assert.equal(isVulnerableNode('v26.9.0'), true)
})

test('Node 26.15.0 is vulnerable and 26.15.1 is fixed', () => {
  assert.equal(isVulnerableNode('26.15.0'), true)
  assert.equal(isVulnerableNode('26.15.1'), false)
})

test('Node 27 alpha line is compared by prerelease identifier', () => {
  assert.equal(isVulnerableNode('27.0.0-alpha.0.3.0'), true)
  assert.equal(isVulnerableNode('27.0.0-alpha.0.4.0'), false)
  assert.equal(isVulnerableNode('27.0.0'), false)
})

test('Node 24 and other LTS lines are not affected', () => {
  assert.equal(isVulnerableNode('24.18.0'), false)
  assert.equal(isVulnerableNode('22.20.0'), false)
})

test('Unparseable versions fail open', () => {
  assert.equal(isVulnerableNode('not-a-version'), false)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
