// ---------------------------------------------------------------------------
// translate-changed.ts
// Runs translate-protected.ts for every file of a list, within a time budget,
// and records what happened so a partly finished run still saves its work.
// Used by .github/workflows/sync-and-translate.yml (issue #251).
// ---------------------------------------------------------------------------
// Usage:
//   npx tsx scripts/translate-changed.ts --list <file> --manifest <file> \
//     --budget-minutes 35 --file-timeout-minutes 30 [--summary <file>]
//
// For each English file (smallest first, so that most files are saved before a
// large, slow one is started):
//   - Budget used up: the file is not started. It is "skipped".
//   - Translation succeeded: the Japanese file is replaced in one rename and
//     the manifest gets the SHA-256 of the English source, right away.
//   - Translation failed or ran longer than the per-file limit: "failed".
//
// A failed or skipped file gets no manifest entry, its Japanese file is not
// touched, and its English file is put back to the checked out (base branch)
// state. The pull request then holds only pairs that belong together, and the
// next run sees the English file as changed again and retries it.
//
// A file under docs/en/changelog/ needs one more step. sync-geonicdb-docs.ts
// writes such a file only when the hash of its upstream section differs from
// the one in .changelog-hashes.json, and it has already saved the new hash.
// With that hash in the pull request, a run after the merge would leave the
// English file alone and never retry it. So the entry of a failed or skipped
// changelog file is put back to the base branch's value as well.
//
// The exit code is 0 also when files failed or were skipped, so that the later
// workflow steps run and the pull request is created. `incomplete=true` in
// $GITHUB_OUTPUT lets the workflow fail the run after that.
// ---------------------------------------------------------------------------

import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export type Manifest = Record<string, string>

export interface TranslateResult {
  ok: boolean
  /** Why it failed. Shown in the log and in the pull request body. */
  reason?: string
}

/** Everything that touches the clock, the disk, git or the translator. */
export interface Deps {
  now(): number
  exists(path: string): boolean
  size(path: string): number
  sha256(path: string): string
  /** Translate `enFile` into the new file `outFile`, giving up after `timeoutMs`. */
  translate(enFile: string, outFile: string, timeoutMs: number): Promise<TranslateResult>
  /** Put the finished translation in place; the target is never half-written. */
  install(outFile: string, jaFile: string): void
  /** Put a path back to the checked out commit; remove it if it is not tracked. */
  restoreToBase(path: string): void
  /**
   * Put one entry of .changelog-hashes.json back to its value in the checked
   * out commit; remove the entry if that commit has none.
   */
  restoreChangelogHash(key: string): void
  readManifest(): Manifest
  writeManifest(manifest: Manifest): void
  /** A new, empty scratch directory outside the repository. */
  makeTmpDir(): string
  removeTmpDir(dir: string): void
  log(message: string): void
}

export interface Options {
  budgetMs: number
  fileTimeoutMs: number
}

export interface Report {
  translated: string[]
  failed: Array<{ file: string; reason: string }>
  skipped: string[]
}

export function jaPathFor(enFile: string): string {
  if (!enFile.startsWith('docs/en/')) {
    throw new Error(`Not a docs/en/ file: ${enFile}`)
  }
  return `docs/ja/${enFile.slice('docs/en/'.length)}`
}

/**
 * The key that sync-geonicdb-docs.ts uses in .changelog-hashes.json for a
 * changelog page: the file name without `.md`, and `_index` for index.md.
 * `undefined` for every other file.
 */
export function changelogHashKeyFor(enFile: string): string | undefined {
  const match = /^docs\/en\/changelog\/([^/]+)\.md$/.exec(enFile)
  if (!match) return undefined
  return match[1] === 'index' ? '_index' : match[1]
}

/** One path per line; blank lines and duplicates are dropped. */
export function parseFileList(text: string): string[] {
  return [...new Set(text.split('\n').map(line => line.trim()).filter(Boolean))]
}

export async function runTranslations(files: string[], options: Options, deps: Deps): Promise<Report> {
  const report: Report = { translated: [], failed: [], skipped: [] }
  const deadline = deps.now() + options.budgetMs
  const manifest = deps.readManifest()

  // A file that sync-docs deleted is in the list but has nothing to translate.
  const queue = files
    .filter(file => deps.exists(file))
    .map(file => ({ file, size: deps.size(file) }))
    .sort((a, b) => a.size - b.size || a.file.localeCompare(b.file))
    .map(entry => entry.file)

  const tmpDir = deps.makeTmpDir()
  try {
    for (const [index, file] of queue.entries()) {
      if (deps.now() >= deadline) {
        report.skipped.push(...queue.slice(index))
        deps.log(`Time budget used up: ${queue.length - index} file(s) not started.`)
        break
      }
      const jaFile = jaPathFor(file)
      const hash = deps.sha256(file)
      const outFile = join(tmpDir, `${index}.md`)
      deps.log(`Translating (${index + 1}/${queue.length}): ${file} -> ${jaFile}`)
      let result: TranslateResult
      try {
        result = await deps.translate(file, outFile, options.fileTimeoutMs)
        if (result.ok && !deps.exists(outFile)) {
          result = { ok: false, reason: 'the translator wrote no output file' }
        }
        if (result.ok) deps.install(outFile, jaFile)
      } catch (error) {
        result = { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
      if (result.ok) {
        // Saved after every file: what is on disk is always consistent.
        manifest[file] = hash
        deps.writeManifest(manifest)
        report.translated.push(file)
      } else {
        report.failed.push({ file, reason: result.reason ?? 'unknown error' })
        deps.log(`::error::Failed to translate ${file}: ${result.reason ?? 'unknown error'}`)
      }
    }
  } finally {
    deps.removeTmpDir(tmpDir)
  }

  // Undo the sync of every file that has no finished translation.
  const unfinished = [...report.failed.map(entry => entry.file), ...report.skipped]
  let manifestChanged = false
  for (const file of unfinished) {
    // An entry with the hash of the source that was just not translated would
    // make the next run reuse a Japanese file that does not belong to it.
    if (manifest[file] === deps.sha256(file)) {
      delete manifest[file]
      manifestChanged = true
    }
    deps.restoreToBase(jaPathFor(file))
    deps.restoreToBase(file)
    // Without this the next sync finds the new hash, takes the changelog page
    // as up to date and does not write it again: it would never be retried.
    const changelogKey = changelogHashKeyFor(file)
    if (changelogKey !== undefined) deps.restoreChangelogHash(changelogKey)
  }
  if (manifestChanged) deps.writeManifest(manifest)

  return report
}

export function isIncomplete(report: Report): boolean {
  return report.failed.length > 0 || report.skipped.length > 0
}

/** Markdown for the pull request body and the job summary. */
export function formatSummary(report: Report): string {
  const lines = [
    '### Translation result',
    '',
    `- Translated in this run: ${report.translated.length}`,
    `- Failed: ${report.failed.length}`,
    `- Skipped (time budget used up): ${report.skipped.length}`,
  ]
  if (isIncomplete(report)) {
    lines.push(
      '',
      '> [!WARNING]',
      '> This sync is incomplete. The files below are not updated in this pull request:',
      '> their English and Japanese files are still the ones of the base branch.',
      '> The next run of the workflow retries them.',
    )
  }
  if (report.failed.length > 0) {
    lines.push('', '#### Failed', '')
    for (const { file, reason } of report.failed) lines.push(`- \`${file}\`: ${reason}`)
  }
  if (report.skipped.length > 0) {
    lines.push('', '#### Skipped', '')
    for (const file of report.skipped) lines.push(`- \`${file}\``)
  }
  return lines.join('\n') + '\n'
}

// ---------------------------------------------------------------------------
// Real implementation of Deps
// ---------------------------------------------------------------------------

function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, content, 'utf-8')
  renameSync(tmp, path)
}

/**
 * Run a command in its own process group and stop the whole group after
 * `timeoutMs`, so that the limit also ends the processes the command started
 * (translate-protected.ts starts yuuhitsu).
 */
export function runWithTimeout(command: string, args: string[], timeoutMs: number): Promise<TranslateResult> {
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: 'inherit', detached: true })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ ok: false, reason: error.message })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) {
        resolve({ ok: false, reason: `stopped after the per-file limit of ${Math.round(timeoutMs / 60000)} min` })
      } else if (code === 0) {
        resolve({ ok: true })
      } else {
        resolve({ ok: false, reason: `the translator ended with ${signal ? `signal ${signal}` : `exit code ${code}`}` })
      }
    })
  })
}

function translateWithProtectedScript(enFile: string, outFile: string, timeoutMs: number): Promise<TranslateResult> {
  return runWithTimeout(
    'npx',
    ['tsx', 'scripts/translate-protected.ts', '--input', enFile, '--lang', 'ja', '--output', outFile],
    timeoutMs,
  )
}

/** A JSON object of strings, or `undefined` if the text is anything else. */
function parseHashes(text: string): Record<string, string> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, string>
  } catch {
    return undefined
  }
}

export function createDeps(
  manifestPath: string,
  translate: Deps['translate'] = translateWithProtectedScript,
  changelogHashesPath = '.changelog-hashes.json',
): Deps {
  return {
    now: () => Date.now(),
    exists: path => existsSync(path),
    size: path => statSync(path).size,
    sha256: path => createHash('sha256').update(readFileSync(path)).digest('hex'),
    translate,
    install(outFile, jaFile) {
      mkdirSync(dirname(jaFile), { recursive: true })
      // Copy next to the target first: a rename across file systems fails.
      const tmp = `${jaFile}.tmp-${process.pid}`
      try {
        copyFileSync(outFile, tmp)
        renameSync(tmp, jaFile)
      } finally {
        rmSync(tmp, { force: true })
      }
    },
    restoreToBase(path) {
      let tracked = true
      try {
        execFileSync('git', ['cat-file', '-e', `HEAD:${path}`], { stdio: 'ignore' })
      } catch {
        tracked = false
      }
      if (tracked) {
        execFileSync('git', ['checkout', 'HEAD', '--', path], { stdio: 'inherit' })
      } else {
        rmSync(path, { force: true })
      }
    },
    restoreChangelogHash(key) {
      if (!existsSync(changelogHashesPath)) return
      const hashes = parseHashes(readFileSync(changelogHashesPath, 'utf-8'))
      // sync-geonicdb-docs.ts reads an unreadable file as "no hashes" and
      // writes every page again, so there is nothing to put back.
      if (hashes === undefined) return
      let base: Record<string, string> = {}
      try {
        const text = execFileSync('git', ['show', `HEAD:${changelogHashesPath}`], {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        base = parseHashes(text) ?? {}
      } catch {
        // Not in the checked out commit: no entry to go back to.
      }
      const baseHash = Object.hasOwn(base, key) ? base[key] : undefined
      if (hashes[key] === baseHash) return
      // Assigning to an existing key keeps its place, so only this line changes.
      if (baseHash === undefined) delete hashes[key]
      else hashes[key] = baseHash
      writeFileAtomic(changelogHashesPath, JSON.stringify(hashes, null, 2) + '\n')
    },
    readManifest() {
      if (!existsSync(manifestPath)) return {}
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${manifestPath} is not a JSON object`)
      }
      return parsed as Manifest
    },
    writeManifest(manifest) {
      const sorted = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      writeFileAtomic(manifestPath, JSON.stringify(sorted, null, 2) + '\n')
    },
    makeTmpDir: () => mkdtempSync(join(tmpdir(), 'translate-changed-')),
    removeTmpDir: dir => rmSync(dir, { recursive: true, force: true }),
    log: message => console.log(message),
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]) {
  const get = (flag: string, required = true): string | undefined => {
    const idx = argv.indexOf(flag)
    if (idx === -1 || idx + 1 >= argv.length) {
      if (required) throw new Error(`Missing required argument: ${flag}`)
      return undefined
    }
    return argv[idx + 1]
  }
  const minutes = (flag: string): number => {
    const value = Number(get(flag))
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${flag} must be a positive number`)
    return value * 60_000
  }
  return {
    list: get('--list') as string,
    manifest: get('--manifest') as string,
    summary: get('--summary', false),
    budgetMs: minutes('--budget-minutes'),
    fileTimeoutMs: minutes('--file-timeout-minutes'),
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const files = parseFileList(readFileSync(args.list, 'utf-8'))
  const report = await runTranslations(
    files,
    { budgetMs: args.budgetMs, fileTimeoutMs: args.fileTimeoutMs },
    createDeps(args.manifest),
  )
  const summary = formatSummary(report)
  console.log(summary)
  if (args.summary) writeFileSync(args.summary, summary, 'utf-8')
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `incomplete=${isIncomplete(report)}\n`)
  }
  if (isIncomplete(report)) {
    console.log(
      `::error::Translation incomplete: ${report.failed.length} failed, ${report.skipped.length} skipped. ` +
      'Finished translations are still saved to the sync pull request.',
    )
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error)
    process.exit(1)
  })
}
