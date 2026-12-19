import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(root, '.tmp', 'update.mjs')

await build({
  entryPoints: [path.join(root, 'server/update.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'silent',
})

const { fetchLatestRelease, parseChangelogSection } = await import(pathToFileURL(outfile).href)

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}`)
    console.error(error)
  }
}

const sampleChangelog = `# 版本记录 / Changelog

## [0.2.0]

### 新增

- **显示更新日志**：检查更新发现新版本时展示 \`CHANGELOG.md\` 内容。
  - 嵌套说明
- 支持 [项目主页](https://github.com/rabbitwit/hares-panel)

## [0.1.0]

### 初始版本

- 旧版本内容
`

await test('extracts the matching changelog section', () => {
  const section = parseChangelogSection(sampleChangelog, '0.2.0')
  assert.match(section, /显示更新日志/)
  assert.match(section, /嵌套说明/)
  assert.doesNotMatch(section, /旧版本内容/)
})

await test('accepts a leading v and ignores unknown versions', () => {
  assert.equal(parseChangelogSection(sampleChangelog, 'v0.2.0'), parseChangelogSection(sampleChangelog, '0.2.0'))
  assert.equal(parseChangelogSection(sampleChangelog, '9.9.9'), null)
  assert.equal(parseChangelogSection(sampleChangelog, 'not-a-version'), null)
})

await test('stops a section before a horizontal rule', () => {
  const markdown = `## [0.3.0]\n\n- 新内容\n\n---\n\n## [0.2.0]\n\n- 旧内容\n`
  const section = parseChangelogSection(markdown, '0.3.0')
  assert.equal(section, '- 新内容')
})

await test('fetchLatestRelease attaches changelog for the newest version', async () => {
  const originalFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (input) => {
    const url = String(input)
    urls.push(url)
    if (url.includes('hub.docker.com')) {
      return new Response(
        JSON.stringify({
          results: [{ name: '0.2.0', last_updated: '2026-12-01T00:00:00Z', digest: 'sha256:abc' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('package.json')) {
      return new Response(JSON.stringify({ version: '0.2.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('CHANGELOG.md')) {
      return new Response(sampleChangelog, { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }
  try {
    const release = await fetchLatestRelease()
    assert.equal(release.latestVersion, '0.2.0')
    assert.match(release.changelog, /显示更新日志/)
    assert.equal(urls.filter((url) => url.endsWith('CHANGELOG.md')).length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exitCode = 1
