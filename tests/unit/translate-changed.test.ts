import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  changelogHashKeyFor,
  createDeps,
  formatSummary,
  isIncomplete,
  jaPathFor,
  parseFileList,
  runTranslations,
  runWithTimeout,
  type Deps,
  type Manifest,
  type TranslateResult,
} from '../../scripts/translate-changed.js'

const MIN = 60_000

/** In-memory Deps: `files` is the disk, `base` the checked out commit. */
function fakeDeps(init: {
  files: Record<string, string>
  base?: Record<string, string>
  manifest?: Manifest
  /** .changelog-hashes.json as the sync step left it, and in the base commit. */
  changelogHashes?: Record<string, string>
  baseChangelogHashes?: Record<string, string>
  /** Result and duration of each translation; default: success in 1 minute. */
  outcomes?: Record<string, { ok: boolean; reason?: string; minutes?: number; throws?: boolean }>
}) {
  const files = new Map(Object.entries(init.files))
  const base = new Map(Object.entries(init.base ?? {}))
  let manifest: Manifest = { ...(init.manifest ?? {}) }
  const changelogHashes: Record<string, string> = { ...(init.changelogHashes ?? {}) }
  const baseChangelogHashes = init.baseChangelogHashes ?? {}
  let clock = 0
  const started: string[] = []
  const timeouts: number[] = []
  const manifestWrites: Manifest[] = []
  const deps: Deps = {
    now: () => clock,
    exists: path => files.has(path),
    size: path => files.get(path)!.length,
    sha256: path => `hash(${files.get(path)})`,
    async translate(enFile, outFile, timeoutMs): Promise<TranslateResult> {
      started.push(enFile)
      timeouts.push(timeoutMs)
      const outcome = init.outcomes?.[enFile] ?? { ok: true }
      clock += (outcome.minutes ?? 1) * MIN
      if (outcome.throws) throw new Error('spawn failed')
      if (outcome.ok) files.set(outFile, `ja(${files.get(enFile)})`)
      return { ok: outcome.ok, reason: outcome.reason }
    },
    install(outFile, jaFile) {
      files.set(jaFile, files.get(outFile)!)
    },
    restoreToBase(path) {
      if (base.has(path)) files.set(path, base.get(path)!)
      else files.delete(path)
    },
    restoreChangelogHash(key) {
      if (key in baseChangelogHashes) changelogHashes[key] = baseChangelogHashes[key]
      else delete changelogHashes[key]
    },
    readManifest: () => ({ ...manifest }),
    writeManifest(next) {
      manifest = { ...next }
      manifestWrites.push({ ...next })
    },
    makeTmpDir: () => '/scratch',
    removeTmpDir(dir) {
      for (const path of [...files.keys()]) if (path.startsWith(`${dir}/`)) files.delete(path)
    },
    log: () => {},
  }
  return { deps, files, started, timeouts, manifestWrites, changelogHashes, manifest: () => manifest }
}

const OPTIONS = { budgetMs: 40 * MIN, fileTimeoutMs: 30 * MIN }

describe('jaPathFor / parseFileList', () => {
  it('maps docs/en/ to docs/ja/', () => {
    expect(jaPathFor('docs/en/features/a.md')).toBe('docs/ja/features/a.md')
  })

  it('rejects a path outside docs/en/', () => {
    expect(() => jaPathFor('docs/ja/a.md')).toThrow()
  })

  it('drops blank lines and duplicates', () => {
    expect(parseFileList('docs/en/a.md\n\n docs/en/b.md \ndocs/en/a.md\n')).toEqual(['docs/en/a.md', 'docs/en/b.md'])
  })
})

describe('changelogHashKeyFor', () => {
  it('gives the key that sync-geonicdb-docs.ts uses for a changelog page', () => {
    expect(changelogHashKeyFor('docs/en/changelog/0.8.x.md')).toBe('0.8.x')
    expect(changelogHashKeyFor('docs/en/changelog/unreleased.md')).toBe('unreleased')
    expect(changelogHashKeyFor('docs/en/changelog/index.md')).toBe('_index')
  })

  it('gives nothing for a file that is not a changelog page', () => {
    expect(changelogHashKeyFor('docs/en/features/a.md')).toBeUndefined()
    expect(changelogHashKeyFor('docs/en/changelog.md')).toBeUndefined()
    expect(changelogHashKeyFor('docs/en/changelog/sub/a.md')).toBeUndefined()
    expect(changelogHashKeyFor('docs/ja/changelog/0.8.x.md')).toBeUndefined()
  })
})

describe('runTranslations', () => {
  it('translates every file and records the hash of each source', async () => {
    const t = fakeDeps({ files: { 'docs/en/a.md': 'A', 'docs/en/b.md': 'BB' } })
    const report = await runTranslations(['docs/en/b.md', 'docs/en/a.md'], OPTIONS, t.deps)

    expect(report).toEqual({ translated: ['docs/en/a.md', 'docs/en/b.md'], failed: [], skipped: [] })
    expect(isIncomplete(report)).toBe(false)
    expect(t.files.get('docs/ja/a.md')).toBe('ja(A)')
    expect(t.files.get('docs/ja/b.md')).toBe('ja(BB)')
    expect(t.manifest()).toEqual({ 'docs/en/a.md': 'hash(A)', 'docs/en/b.md': 'hash(BB)' })
    expect(t.timeouts).toEqual([30 * MIN, 30 * MIN])
  })

  it('starts with the smallest file', async () => {
    const t = fakeDeps({ files: { 'docs/en/big.md': 'x'.repeat(100), 'docs/en/small.md': 'x', 'docs/en/mid.md': 'x'.repeat(10) } })
    await runTranslations(['docs/en/big.md', 'docs/en/small.md', 'docs/en/mid.md'], OPTIONS, t.deps)
    expect(t.started).toEqual(['docs/en/small.md', 'docs/en/mid.md', 'docs/en/big.md'])
  })

  it('ignores a listed file that does not exist (deleted by the sync)', async () => {
    const t = fakeDeps({ files: { 'docs/en/a.md': 'A' } })
    const report = await runTranslations(['docs/en/gone.md', 'docs/en/a.md'], OPTIONS, t.deps)
    expect(report).toEqual({ translated: ['docs/en/a.md'], failed: [], skipped: [] })
  })

  it('saves the manifest after every finished file', async () => {
    const t = fakeDeps({ files: { 'docs/en/a.md': 'A', 'docs/en/b.md': 'BB' } })
    await runTranslations(['docs/en/a.md', 'docs/en/b.md'], OPTIONS, t.deps)
    expect(t.manifestWrites).toEqual([
      { 'docs/en/a.md': 'hash(A)' },
      { 'docs/en/a.md': 'hash(A)', 'docs/en/b.md': 'hash(BB)' },
    ])
  })

  it('keeps finished files when another file fails, and undoes the sync of the failed one', async () => {
    const t = fakeDeps({
      files: { 'docs/en/a.md': 'A2', 'docs/en/bad.md': 'BAD2', 'docs/ja/a.md': 'old ja a', 'docs/ja/bad.md': 'old ja bad' },
      base: { 'docs/en/a.md': 'A1', 'docs/en/bad.md': 'BAD1', 'docs/ja/a.md': 'old ja a', 'docs/ja/bad.md': 'old ja bad' },
      manifest: { 'docs/en/other.md': 'hash(O)' },
      outcomes: { 'docs/en/bad.md': { ok: false, reason: 'exit code 1' } },
    })
    const report = await runTranslations(['docs/en/a.md', 'docs/en/bad.md'], OPTIONS, t.deps)

    expect(report.translated).toEqual(['docs/en/a.md'])
    expect(report.failed).toEqual([{ file: 'docs/en/bad.md', reason: 'exit code 1' }])
    expect(isIncomplete(report)).toBe(true)
    // Finished pair is kept, with its manifest entry.
    expect(t.files.get('docs/en/a.md')).toBe('A2')
    expect(t.files.get('docs/ja/a.md')).toBe('ja(A2)')
    // The failed file has no entry and both of its files are the base ones.
    expect(t.manifest()).toEqual({ 'docs/en/a.md': 'hash(A2)', 'docs/en/other.md': 'hash(O)' })
    expect(t.files.get('docs/en/bad.md')).toBe('BAD1')
    expect(t.files.get('docs/ja/bad.md')).toBe('old ja bad')
  })

  it('removes a new English file whose translation failed, and leaves no Japanese file', async () => {
    const t = fakeDeps({
      files: { 'docs/en/new.md': 'NEW' },
      outcomes: { 'docs/en/new.md': { ok: false, reason: 'exit code 1' } },
    })
    await runTranslations(['docs/en/new.md'], OPTIONS, t.deps)
    expect(t.files.has('docs/en/new.md')).toBe(false)
    expect(t.files.has('docs/ja/new.md')).toBe(false)
    expect(t.manifest()).toEqual({})
  })

  it('treats a translator that reports success without output as failed', async () => {
    const t = fakeDeps({ files: { 'docs/en/a.md': 'A' } })
    t.deps.translate = async () => ({ ok: true })
    const report = await runTranslations(['docs/en/a.md'], OPTIONS, t.deps)
    expect(report.failed).toEqual([{ file: 'docs/en/a.md', reason: 'the translator wrote no output file' }])
    expect(t.files.has('docs/ja/a.md')).toBe(false)
  })

  it('treats a thrown error as a failure of that file only', async () => {
    const t = fakeDeps({
      files: { 'docs/en/a.md': 'A', 'docs/en/b.md': 'BB' },
      outcomes: { 'docs/en/a.md': { ok: false, throws: true } },
    })
    const report = await runTranslations(['docs/en/a.md', 'docs/en/b.md'], OPTIONS, t.deps)
    expect(report.failed).toEqual([{ file: 'docs/en/a.md', reason: 'spawn failed' }])
    expect(report.translated).toEqual(['docs/en/b.md'])
  })

  it('stops starting files when the budget is used up, and lets the running file finish', async () => {
    const t = fakeDeps({
      files: { 'docs/en/a.md': 'A', 'docs/en/b.md': 'BB', 'docs/en/c.md': 'CCC', 'docs/en/d.md': 'DDDD' },
      base: { 'docs/en/c.md': 'C1', 'docs/ja/c.md': 'old ja c' },
      // a ends at 15 min, b is started at 15 (< 40) and ends at 40.
      outcomes: { 'docs/en/a.md': { ok: true, minutes: 15 }, 'docs/en/b.md': { ok: true, minutes: 25 } },
    })
    const report = await runTranslations(['docs/en/a.md', 'docs/en/b.md', 'docs/en/c.md', 'docs/en/d.md'], OPTIONS, t.deps)

    expect(t.started).toEqual(['docs/en/a.md', 'docs/en/b.md'])
    expect(report.translated).toEqual(['docs/en/a.md', 'docs/en/b.md'])
    expect(report.skipped).toEqual(['docs/en/c.md', 'docs/en/d.md'])
    expect(report.failed).toEqual([])
    expect(isIncomplete(report)).toBe(true)
    expect(t.manifest()).toEqual({ 'docs/en/a.md': 'hash(A)', 'docs/en/b.md': 'hash(BB)' })
    // Skipped: tracked file back to base, new file removed.
    expect(t.files.get('docs/en/c.md')).toBe('C1')
    expect(t.files.get('docs/ja/c.md')).toBe('old ja c')
    expect(t.files.has('docs/en/d.md')).toBe(false)
  })

  it('drops a manifest entry that has the hash of a source it could not translate', async () => {
    // The base manifest knows this source, but its Japanese file was missing,
    // so the workflow asked for a translation.
    const t = fakeDeps({
      files: { 'docs/en/a.md': 'A' },
      base: { 'docs/en/a.md': 'A' },
      manifest: { 'docs/en/a.md': 'hash(A)' },
      outcomes: { 'docs/en/a.md': { ok: false, reason: 'exit code 1' } },
    })
    await runTranslations(['docs/en/a.md'], OPTIONS, t.deps)
    expect(t.manifest()).toEqual({})
  })

  it('keeps the base manifest entry (older hash) of a failed file', async () => {
    const t = fakeDeps({
      files: { 'docs/en/a.md': 'A2' },
      base: { 'docs/en/a.md': 'A1', 'docs/ja/a.md': 'ja(A1)' },
      manifest: { 'docs/en/a.md': 'hash(A1)' },
      outcomes: { 'docs/en/a.md': { ok: false, reason: 'exit code 1' } },
    })
    await runTranslations(['docs/en/a.md'], OPTIONS, t.deps)
    expect(t.manifest()).toEqual({ 'docs/en/a.md': 'hash(A1)' })
  })

  it('puts the changelog hash of a failed or skipped changelog page back to the base value', async () => {
    const t = fakeDeps({
      files: {
        'docs/en/changelog/0.8.x.md': 'ok',
        'docs/en/changelog/0.7.x.md': 'failed',
        'docs/en/changelog/0.9.x.md': 'new, failed',
        'docs/en/changelog/index.md': 'skipped, the largest file',
      },
      base: { 'docs/en/changelog/0.7.x.md': 'F1', 'docs/en/changelog/index.md': 'I1' },
      changelogHashes: { '0.9.x': 'n9', '0.8.x': 'n8', '0.7.x': 'n7', '0.6.x': 'o6', _index: 'ni' },
      baseChangelogHashes: { '0.8.x': 'o8', '0.7.x': 'o7', '0.6.x': 'o6', _index: 'oi' },
      outcomes: {
        // Smallest first: 0.8.x, 0.7.x, then 0.9.x, which uses up the budget.
        'docs/en/changelog/0.7.x.md': { ok: false, reason: 'exit code 1' },
        'docs/en/changelog/0.9.x.md': { ok: false, reason: 'exit code 1', minutes: 40 },
      },
    })
    const report = await runTranslations(
      ['docs/en/changelog/0.8.x.md', 'docs/en/changelog/0.7.x.md', 'docs/en/changelog/0.9.x.md', 'docs/en/changelog/index.md'],
      OPTIONS,
      t.deps,
    )

    expect(report.translated).toEqual(['docs/en/changelog/0.8.x.md'])
    expect(report.failed.map(entry => entry.file)).toEqual(['docs/en/changelog/0.7.x.md', 'docs/en/changelog/0.9.x.md'])
    expect(report.skipped).toEqual(['docs/en/changelog/index.md'])
    expect(t.changelogHashes).toEqual({
      '0.8.x': 'n8', // translated: the new hash stays
      '0.7.x': 'o7', // failed: back to the base value
      '0.6.x': 'o6', // not part of this run
      _index: 'oi',  // skipped: back to the base value
      // 0.9.x: new and failed, so it has no entry, like its removed files
    })
  })

  it('leaves the changelog hashes alone when a file outside docs/en/changelog/ fails', async () => {
    const t = fakeDeps({
      files: { 'docs/en/a.md': 'A' },
      changelogHashes: { '0.8.x': 'n8', a: 'x' },
      baseChangelogHashes: { '0.8.x': 'o8' },
      outcomes: { 'docs/en/a.md': { ok: false, reason: 'exit code 1' } },
    })
    await runTranslations(['docs/en/a.md'], OPTIONS, t.deps)
    expect(t.changelogHashes).toEqual({ '0.8.x': 'n8', a: 'x' })
  })

  it('removes its scratch files', async () => {
    const t = fakeDeps({ files: { 'docs/en/a.md': 'A' } })
    await runTranslations(['docs/en/a.md'], OPTIONS, t.deps)
    expect([...t.files.keys()].filter(path => path.startsWith('/scratch'))).toEqual([])
  })

  it('converges over consecutive runs: each run only translates what is still missing', async () => {
    // Three files of 20 minutes each, one of which always fails. The disk of
    // the next run is the base again plus the freshly synced English files;
    // the manifest is carried over, as the sync pull request branch does.
    const base = { 'docs/en/a.md': 'A1', 'docs/en/b.md': 'B1', 'docs/en/bad.md': 'X1' }
    const synced = { 'docs/en/a.md': 'A2', 'docs/en/b.md': 'B2', 'docs/en/bad.md': 'X2' }
    const outcomes = {
      'docs/en/a.md': { ok: true, minutes: 20 },
      'docs/en/b.md': { ok: true, minutes: 20 },
      'docs/en/bad.md': { ok: false, reason: 'exit code 1', minutes: 20 },
    }
    let manifest: Manifest = {}
    const startedPerRun: string[][] = []
    for (let run = 0; run < 3; run++) {
      const t = fakeDeps({ files: { ...synced }, base, manifest, outcomes })
      // What "Reuse unchanged translations" does: only files without a
      // matching manifest entry are handed to the translator.
      const toTranslate = Object.keys(synced).filter(file => manifest[file] !== t.deps.sha256(file))
      await runTranslations(toTranslate, OPTIONS, t.deps)
      manifest = t.manifest()
      startedPerRun.push(t.started)
      expect(manifest['docs/en/bad.md']).toBeUndefined()
    }
    expect(startedPerRun).toEqual([
      ['docs/en/a.md', 'docs/en/b.md'], // 40 minutes used: bad.md is skipped
      ['docs/en/bad.md'],               // fails
      ['docs/en/bad.md'],               // retried, a.md and b.md are reused
    ])
    expect(manifest).toEqual({ 'docs/en/a.md': 'hash(A2)', 'docs/en/b.md': 'hash(B2)' })
  })
})

describe('formatSummary', () => {
  it('reports a complete run without a warning', () => {
    const summary = formatSummary({ translated: ['docs/en/a.md'], failed: [], skipped: [] })
    expect(summary).toContain('Translated in this run: 1')
    expect(summary).not.toContain('WARNING')
    expect(summary).not.toContain('#### Failed')
    expect(summary).not.toContain('#### Skipped')
  })

  it('lists failed and skipped files', () => {
    const summary = formatSummary({
      translated: [],
      failed: [{ file: 'docs/en/bad.md', reason: 'exit code 1' }],
      skipped: ['docs/en/late.md'],
    })
    expect(summary).toContain('> [!WARNING]')
    expect(summary).toContain('#### Failed\n\n- `docs/en/bad.md`: exit code 1')
    expect(summary).toContain('#### Skipped\n\n- `docs/en/late.md`')
  })
})

describe('runWithTimeout (real processes)', () => {
  it('reports success and the exit code of a failure', async () => {
    expect(await runWithTimeout('sh', ['-c', 'exit 0'], 10_000)).toEqual({ ok: true })
    expect(await runWithTimeout('sh', ['-c', 'exit 3'], 10_000)).toEqual({
      ok: false,
      reason: 'the translator ended with exit code 3',
    })
  })

  it('reports a command that cannot be started', async () => {
    const result = await runWithTimeout('/nonexistent/translator', [], 10_000)
    expect(result.ok).toBe(false)
  })

  it('stops the command and the process it started when the limit is reached', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'translate-changed-kill-'))
    try {
      const pidFile = join(dir, 'pid')
      // The shell starts a second process, as translate-protected.ts does.
      const started = Date.now()
      const result = await runWithTimeout('sh', ['-c', `sleep 60 & echo $! > "${pidFile}"; wait`], 500)
      expect(result).toEqual({ ok: false, reason: 'stopped after the per-file limit of 0 min' })
      expect(Date.now() - started).toBeLessThan(10_000)

      const grandchild = Number(readFileSync(pidFile, 'utf-8').trim())
      const isAlive = () => {
        try { process.kill(grandchild, 0); return true } catch { return false }
      }
      for (let i = 0; i < 50 && isAlive(); i++) await new Promise(resolve => setTimeout(resolve, 100))
      expect(isAlive()).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// The real file system and git, with a stand-in for the translator
// ---------------------------------------------------------------------------

describe('createDeps (real files and git)', () => {
  let repo: string
  let previousCwd: string

  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  const read = (path: string) => readFileSync(join(repo, path), 'utf-8')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })

  beforeEach(() => {
    previousCwd = process.cwd()
    repo = mkdtempSync(join(tmpdir(), 'translate-changed-test-'))
    git('init', '--quiet')
    write('docs/en/ok.md', 'ok v1\n')
    write('docs/ja/ok.md', 'ok v1 (ja)\n')
    write('docs/en/bad.md', 'bad v1\n')
    write('docs/ja/bad.md', 'bad v1 (ja)\n')
    git('add', '.')
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base')
    // The sync step: two changed files and one new file.
    write('docs/en/ok.md', 'ok v2\n')
    write('docs/en/bad.md', 'bad v2\n')
    write('docs/en/new-bad.md', 'new\n')
    process.chdir(repo)
  })

  afterEach(() => {
    process.chdir(previousCwd)
    rmSync(repo, { recursive: true, force: true })
  })

  it('saves the finished file and puts the failed ones back to the base commit', async () => {
    const deps = createDeps('.translation-sources.json', async (enFile, outFile) => {
      if (enFile.includes('bad')) {
        // A translator that dies while writing must not reach docs/ja/.
        writeFileSync(outFile, 'half')
        return { ok: false, reason: 'exit code 1' }
      }
      writeFileSync(outFile, 'ok v2 (ja)\n')
      return { ok: true }
    })
    deps.log = () => {}
    const report = await runTranslations(
      ['docs/en/ok.md', 'docs/en/bad.md', 'docs/en/new-bad.md'],
      OPTIONS,
      deps,
    )

    expect(report.translated).toEqual(['docs/en/ok.md'])
    expect(report.failed.map(entry => entry.file).sort()).toEqual(['docs/en/bad.md', 'docs/en/new-bad.md'])

    expect(read('docs/en/ok.md')).toBe('ok v2\n')
    expect(read('docs/ja/ok.md')).toBe('ok v2 (ja)\n')
    expect(read('docs/en/bad.md')).toBe('bad v1\n')
    expect(read('docs/ja/bad.md')).toBe('bad v1 (ja)\n')
    expect(existsSync(join(repo, 'docs/en/new-bad.md'))).toBe(false)
    expect(existsSync(join(repo, 'docs/ja/new-bad.md'))).toBe(false)

    // Same value as `sha256sum`, which the workflow's reuse step compares with.
    const expectedHash = createHash('sha256').update('ok v2\n').digest('hex')
    expect(JSON.parse(read('.translation-sources.json'))).toEqual({ 'docs/en/ok.md': expectedHash })

    // Only the finished pair and the manifest differ from the base commit.
    const status = git('status', '--porcelain', '--untracked-files=all').toString().trimEnd().split('\n').sort()
    expect(status).toEqual([' M docs/en/ok.md', ' M docs/ja/ok.md', '?? .translation-sources.json'])
    expect(readdirSync(join(repo, 'docs/ja')).sort()).toEqual(['bad.md', 'ok.md'])
  })

  describe('.changelog-hashes.json', () => {
    const commit = (message: string) => {
      git('add', '.')
      git('-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message)
    }
    const failEverything = () => {
      const deps = createDeps('.translation-sources.json', async () => ({ ok: false, reason: 'exit code 1' }))
      deps.log = () => {}
      return deps
    }

    it('puts the entries of failed changelog pages back, in place, and keeps the others', async () => {
      git('checkout', '--quiet', '--', '.')
      rmSync(join(repo, 'docs/en/new-bad.md'))
      write('docs/en/changelog/0.8.x.md', 'v1\n')
      write('docs/ja/changelog/0.8.x.md', 'v1 (ja)\n')
      write('docs/en/changelog/index.md', 'index v1\n')
      write('docs/ja/changelog/index.md', 'index v1 (ja)\n')
      write('.changelog-hashes.json', JSON.stringify({ unreleased: 'u1', '0.8.x': 'old8', _index: 'oldindex' }, null, 2) + '\n')
      commit('changelog')
      // The sync step: two changed pages, one new page, and all the new hashes.
      write('docs/en/changelog/0.8.x.md', 'v2\n')
      write('docs/en/changelog/index.md', 'index v2\n')
      write('docs/en/changelog/0.9.x.md', 'new\n')
      write('docs/ja/changelog/0.9.x.md', 'seed\n')
      write('.changelog-hashes.json', JSON.stringify({ unreleased: 'u2', '0.9.x': 'new9', '0.8.x': 'new8', _index: 'newindex' }, null, 2) + '\n')

      const deps = createDeps('.translation-sources.json', async (enFile, outFile) => {
        if (enFile.endsWith('index.md')) {
          writeFileSync(outFile, 'index v2 (ja)\n')
          return { ok: true }
        }
        return { ok: false, reason: 'exit code 1' }
      })
      deps.log = () => {}
      await runTranslations(
        ['docs/en/changelog/0.8.x.md', 'docs/en/changelog/0.9.x.md', 'docs/en/changelog/index.md'],
        OPTIONS,
        deps,
      )

      // unreleased was not in the list (reused or unchanged): its new hash stays.
      expect(read('.changelog-hashes.json')).toBe(
        JSON.stringify({ unreleased: 'u2', '0.8.x': 'old8', _index: 'newindex' }, null, 2) + '\n',
      )
      expect(read('docs/en/changelog/0.8.x.md')).toBe('v1\n')
      expect(existsSync(join(repo, 'docs/en/changelog/0.9.x.md'))).toBe(false)
      expect(existsSync(join(repo, 'docs/ja/changelog/0.9.x.md'))).toBe(false)
      expect(read('docs/ja/changelog/index.md')).toBe('index v2 (ja)\n')
    })

    it('removes the entry when the base commit has no hash file', async () => {
      write('docs/en/changelog/0.8.x.md', 'new\n')
      write('.changelog-hashes.json', JSON.stringify({ '0.8.x': 'new8', _index: 'newindex' }, null, 2) + '\n')
      await runTranslations(['docs/en/changelog/0.8.x.md'], OPTIONS, failEverything())
      expect(JSON.parse(read('.changelog-hashes.json'))).toEqual({ _index: 'newindex' })
    })

    it('does not create the hash file, and leaves one that is not a JSON object as it is', async () => {
      write('docs/en/changelog/0.8.x.md', 'new\n')
      await runTranslations(['docs/en/changelog/0.8.x.md'], OPTIONS, failEverything())
      expect(existsSync(join(repo, '.changelog-hashes.json'))).toBe(false)

      write('docs/en/changelog/0.8.x.md', 'new\n')
      write('.changelog-hashes.json', 'not json')
      await runTranslations(['docs/en/changelog/0.8.x.md'], OPTIONS, failEverything())
      expect(read('.changelog-hashes.json')).toBe('not json')
    })
  })
})
