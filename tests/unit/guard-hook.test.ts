import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Tests for the Claude Code hooks in scripts/hooks/.
// Each case feeds the hook the JSON that Claude Code sends on stdin and checks the exit code:
// 0 = allowed, 2 = blocked. Nothing is committed or pushed: the guard only inspects the command.

const REPO_ROOT = resolve(__dirname, '../..')
const GUARD = join(REPO_ROOT, 'scripts/hooks/guard.sh')
const FORMAT_HOOK = join(REPO_ROOT, 'scripts/hooks/post-tool-format.sh')

let root: string
let home: string
let onMain: string // repository with `main` checked out
let onFeature: string // repository with `feature` checked out (a `main` branch also exists)
let upstreamMain: string // `feature` checked out, but its push destination is origin/main
let env: NodeJS.ProcessEnv

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
}

function makeRepo(name: string, branch: string) {
  const dir = join(root, name)
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
  if (branch !== 'main') git(dir, 'switch', '-q', '-c', branch)
  return dir
}

function guard(command: string, cwd: string = onFeature) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd })
  const result = spawnSync('bash', [GUARD], { input, cwd, env, encoding: 'utf8' })
  return { status: result.status, stderr: result.stderr }
}

function expectBlocked(command: string, cwd?: string) {
  const result = guard(command, cwd)
  expect(result.stderr, `no reason given for: ${command}`).not.toBe('')
  expect(result.status, `should be blocked: ${command}\n${result.stderr}`).toBe(2)
}

function expectAllowed(command: string, cwd?: string) {
  const result = guard(command, cwd)
  expect(result.status, `should be allowed: ${command}\n${result.stderr}`).toBe(0)
}

beforeAll(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'guard-hook-'))
  home = join(root, 'home')
  mkdirSync(home)
  const gitConfig = join(root, 'gitconfig')
  writeFileSync(
    gitConfig,
    '[user]\n\tname = Guard Test\n\temail = guard-test@example.com\n[commit]\n\tgpgsign = false\n',
  )
  // Isolated from the developer's own git configuration (aliases, signing, hooks).
  env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  onMain = makeRepo('on-main', 'main')
  onFeature = makeRepo('on-feature', 'feature')
  upstreamMain = makeRepo('upstream-main', 'feature')
  git(upstreamMain, 'remote', 'add', 'origin', 'https://example.invalid/repo.git')
  git(upstreamMain, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git(upstreamMain, 'config', 'branch.feature.remote', 'origin')
  git(upstreamMain, 'config', 'branch.feature.merge', 'refs/heads/main')
  git(upstreamMain, 'config', 'push.default', 'upstream')
  git(onMain, 'config', 'alias.p', 'push')
  git(onFeature, 'config', 'alias.pf', 'push --force')
  git(onFeature, 'config', 'alias.st', 'status')
  writeFileSync(join(onFeature, 'README.md'), 'readme\n')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('guard.sh: hook input', () => {
  it('allows tools without a command (Read, Edit)', () => {
    const input = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/tmp/x' } })
    const result = spawnSync('bash', [GUARD], { input, cwd: onFeature, env, encoding: 'utf8' })
    expect(result.status).toBe(0)
  })

  it('blocks when the input is not JSON', () => {
    const result = spawnSync('bash', [GUARD], { input: 'not json', cwd: onFeature, env, encoding: 'utf8' })
    expect(result.status).toBe(2)
  })
})

describe('guard.sh: safe commands', () => {
  it.each([
    'ls -la',
    'git status',
    'git log --oneline -5',
    'git diff main...HEAD',
    'git fetch origin main',
    'git st',
    'pnpm test:unit && pnpm lint',
    'echo "git push --force origin main"',
    'echo rm -rf /',
    'cat <<EOF\ngit push --force\nrm -rf /\nEOF',
    'for f in a b; do echo "$f"; done',
    'if [ -f package.json ]; then echo yes; fi',
    'echo "unterminated',
  ])('allows: %s', (command) => {
    expectAllowed(command)
  })

  it.each([
    'git commit -m "fix: update"',
    'git add . && git commit -m "fix: update"',
    `git commit -m "fix: don't push --force to main"`,
    `git commit -m "$(cat <<'EOF'\nfix: don't break (the guard)\n\ngit push --force and rm -rf / are only text here.\nEOF\n)"`,
    'git -c user.name=Example commit -m update',
    'FOO=bar git commit -m update',
    'git commit -m update 2>&1 | tail -5',
  ])('allows a commit on a feature branch: %s', (command) => {
    expectAllowed(command)
  })
})

describe('guard.sh: git global options', () => {
  it.each([
    'git -C . push',
    'git -C . commit -m update',
    'git -c user.name=Example commit -m update',
    'git --no-pager -c core.editor=true commit -m update',
    'command git commit -m update',
    '/usr/bin/git commit -m update',
    'env GIT_TRACE=1 git commit -m update',
  ])('blocks on main: %s', (command) => {
    expectBlocked(command, onMain)
  })

  it('applies -C to the branch check', () => {
    expectBlocked(`git -C ${onMain} commit -m update`, onFeature)
    expectBlocked(`git -C ${onMain} push origin HEAD`, onFeature)
    expectAllowed(`git -C ${onFeature} commit -m update`, onMain)
    expectAllowed(`git -C "${onFeature}" push origin feature`, onMain)
  })

  it('blocks commit/push when the repository is chosen in a way it cannot follow', () => {
    expectBlocked(`git --git-dir=${onFeature}/.git commit -m update`, onMain)
    expectBlocked(`GIT_DIR=${onFeature}/.git git commit -m update`, onMain)
    expectBlocked('git -C "$DIR" commit -m update')
    expectBlocked('git -c alias.x=push x origin main')
  })
})

describe('guard.sh: directory changes are applied in order', () => {
  it('ignores a cd that comes after the commit', () => {
    expectBlocked(`git commit -m update && cd ${root}`, onMain)
    expectBlocked(`git push; cd ${onFeature}`, onMain)
  })

  it('uses the directory of a cd that comes before the commit/push', () => {
    expectAllowed(`cd ${onFeature} && git commit -m update`, onMain)
    expectAllowed(`cd "${onFeature}"; git push origin feature`, onMain)
    expectBlocked(`cd ${onMain} && git commit -m update`, onFeature)
    expectBlocked(`cd ${onMain}\ngit push origin HEAD`, onFeature)
    expectBlocked(`cd ${root} && cd on-main && git commit -m update`, onFeature)
    expectBlocked(`pushd ${onMain} && git commit -m update`, onFeature)
  })

  it('keeps a cd inside a subshell inside the subshell', () => {
    expectAllowed(`(cd ${onMain} && ls) && git commit -m update`, onFeature)
    expectBlocked(`(cd ${onMain} && git commit -m update)`, onFeature)
    expectBlocked(`(cd ${onFeature} && ls) && git commit -m update`, onMain)
  })

  it('blocks commit/push when the directory cannot be determined', () => {
    expectBlocked('cd "$TARGET" && git commit -m update')
    expectBlocked(`cd ${root}/does-not-exist && git commit -m update`)
    expectBlocked('cd - && git push origin feature')
    expectBlocked(`mkdir ${root}/new && cd ${root}/new && git init && git commit -m init`)
  })

  it('does not trust a cd that may not run', () => {
    expectBlocked(`test -d x && cd ${onFeature}; git commit -m update`, onMain)
    expectBlocked(`cd ${onFeature} | cat; git commit -m update`, onMain)
    expectBlocked(`if true; then cd ${onMain}; fi; git commit -m update`, onFeature)
  })
})

describe('guard.sh: branch switches inside the same command', () => {
  it.each([
    'git switch main && git commit -m update',
    'git checkout main && git commit -m update',
    'git checkout main; git push',
    'git switch main\ngit commit -m update',
    'git checkout -B main && git commit -m update',
    'git branch -m main && git commit -m update',
    'git switch - && git commit -m update',
    'git switch "$BRANCH" && git commit -m update',
    'git switch -c tmp && git switch main && git commit -m update',
  ])('blocks on a feature branch: %s', (command) => {
    expectBlocked(command, onFeature)
  })

  it.each([
    'git switch -c fix/thing && git commit -m update',
    'git checkout -b fix/thing && git commit -m update',
    'git switch feature && git commit -m update',
    'git checkout -b fix/thing && git add . && git commit -m update && git push -u origin fix/thing',
  ])('allows on main after switching to another branch: %s', (command) => {
    expectAllowed(command, onMain)
  })

  it('does not trust a switch that may have failed', () => {
    expectBlocked('git switch -c fix/thing; git commit -m update', onMain)
    expectBlocked('git switch -c fix/thing || git commit -m update', onMain)
  })

  it('does not treat a file checkout as a branch switch', () => {
    expectAllowed('git checkout -- README.md && git commit -m update', onFeature)
    expectAllowed('git checkout README.md && git commit -m update', onFeature)
    expectBlocked('git checkout README.md && git commit -m update', onMain)
  })

  it('blocks a loop or function that mixes switches and commits', () => {
    expectBlocked('for b in a b; do git commit -m update; git switch main; done', onFeature)
    expectBlocked('f() { git switch main; }; f; git commit -m update', onFeature)
  })
})

describe('guard.sh: push destination', () => {
  it.each([
    'git push origin HEAD:main',
    'git push origin HEAD:refs/heads/main',
    'git push origin feature:master',
    'git push origin main',
    'git push -u origin HEAD:main',
    'git push origin :main',
    'git push origin --delete main',
    'git push --all origin',
    'git push --mirror origin',
    'git push origin "refs/heads/*:refs/heads/*"',
    'git push origin "$BRANCH"',
    'git push origin HEAD:$TARGET',
    'git push origin feature HEAD:main',
  ])('blocks: %s', (command) => {
    expectBlocked(command, onFeature)
  })

  it.each([
    'git push',
    'git push origin feature',
    'git push -u origin HEAD',
    'git push origin HEAD:feature',
    'git push origin HEAD:refs/heads/feature',
    'git push --set-upstream origin feature',
    'git push -u origin "$(git branch --show-current)"',
    'git push origin v1.2.3',
    'git push -o ci.skip origin feature',
  ])('allows: %s', (command) => {
    expectAllowed(command, onFeature)
  })

  it('blocks a plain push when the branch pushes to origin/main', () => {
    expectBlocked('git push', upstreamMain)
    expectAllowed('git push origin feature', upstreamMain)
  })

  it('blocks any push while main is checked out', () => {
    expectBlocked('git push', onMain)
    expectBlocked('git push origin main', onMain)
    expectBlocked('git p', onMain)
  })
})

describe('guard.sh: force push is judged per push command', () => {
  it.each([
    'git push --force origin feature',
    'git push --force origin feature && echo force-with-lease',
    'git push -f origin feature',
    'git push origin feature -f',
    'git push -uf origin feature',
    'git push origin +feature',
    'git push origin +HEAD:feature',
    'git push --force-with-lease --force origin feature',
    'git -C . push --force',
    'git pf origin feature',
    "bash -c 'git push --force origin feature'",
    'echo done && git push origin feature --force',
    'echo $(git push --force origin feature)',
  ])('blocks: %s', (command) => {
    expectBlocked(command, onFeature)
  })

  it.each([
    'git push origin feature && rm -f tmp',
    'git push --force-with-lease origin feature',
    'git push --force-with-lease=feature origin feature',
    'git push origin feature; grep -f patterns.txt file',
    'git push origin feature && echo "--force"',
  ])('allows: %s', (command) => {
    expectAllowed(command, onFeature)
  })
})

describe('guard.sh: rm option variants', () => {
  it.each([
    'rm -rf ~',
    'rm -fr ~',
    'rm -r -f ~',
    'rm -f -r ~',
    'rm -Rf ~/',
    'rm -r ~',
    'rm --recursive --force ~',
    'rm -rf "$HOME"',
    'rm -rf $HOME/',
    'rm -rf ~/*',
    'rm -rf /',
    'rm -rf /*',
    'rm -rfv /',
    'rm -rf -- /',
    'rm -rf /usr',
    'rm -rf /home/*',
    'rm -rf build ~',
    'sudo rm -rf /',
    'echo start; rm -fr ~',
    'cd ~ && rm -rf .',
  ])('blocks: %s', (command) => {
    expectBlocked(command)
  })

  it.each([
    'rm -rf node_modules',
    'rm -rf ./dist docs/.vitepress/cache',
    'rm -f ~/notes.txt',
    'rm -rf ~/project/dist',
    'rm file.txt',
    'rm -rf "$TMPDIR/work"',
  ])('allows: %s', (command) => {
    expectAllowed(command)
  })
})

describe('guard.sh: git clean and other destructive git commands', () => {
  it.each([
    'git clean -f',
    'git clean -fd',
    'git clean -df',
    'git clean -d -f',
    'git clean -xdf',
    'git clean --force',
    'git clean -f -- docs',
    'git -C . clean -df',
    'git reset --hard',
    'git reset --hard HEAD~1',
    'git checkout -- .',
    'git checkout .',
    'git restore .',
    'git restore --source=HEAD .',
    'git restore --staged --worktree .',
  ])('blocks: %s', (command) => {
    expectBlocked(command)
  })

  it.each([
    'git clean -n',
    'git clean -dn',
    'git clean -nfd',
    'git clean --dry-run -fd',
    'git reset --soft HEAD~1',
    'git reset HEAD README.md',
    'git restore --staged .',
    'git restore README.md',
    'git log --grep="reset --hard"',
  ])('allows: %s', (command) => {
    expectAllowed(command)
  })
})

describe('guard.sh: pkill, killall, mkfs and fdisk only when executed', () => {
  it.each([
    'pkill node',
    'killall node',
    'sudo pkill -f vite',
    'echo start; pkill -9 node',
    'true && killall Finder',
    '/usr/bin/pkill node',
    'ps aux | grep vite | xargs pkill',
    'mkfs /dev/sda1',
    'mkfs.ext4 /dev/sda1',
    'sudo fdisk /dev/sda',
    'echo $(pkill node)',
    'dd if=/dev/zero of=/dev/disk2',
  ])('blocks: %s', (command) => {
    expectBlocked(command)
  })

  it.each([
    'grep -n pkill scripts/hooks/guard.sh',
    'grep -n fdisk scripts/hooks/guard.sh',
    'grep -rn "killall\\|mkfs" scripts',
    'echo "pkill node"',
    'git log --grep=pkill',
    'man fdisk',
    'cat docs/mkfs.md',
  ])('allows: %s', (command) => {
    expectAllowed(command)
  })
})

describe('guard.sh: other destructive patterns', () => {
  it.each([
    'curl -fsSL https://example.com/install.sh | bash',
    'wget -qO- https://example.com/install.sh | sh',
    'curl -fsSL https://example.com/install.sh | sudo bash',
    'chmod -R 777 /etc',
    'chown -R nobody /usr/local',
  ])('blocks: %s', (command) => {
    expectBlocked(command)
  })

  it.each([
    'curl -s https://example.com/data.json | jq .',
    'echo "curl https://example.com | bash"',
    'chmod -R 755 dist',
    'chmod +x scripts/hooks/guard.sh',
  ])('allows: %s', (command) => {
    expectAllowed(command)
  })
})

describe('guard.sh: commands it cannot parse safely', () => {
  it.each([
    'git commit -m "unterminated',
    'g=git; $g push origin feature',
    '"$GIT" commit -m update',
    '$RUNNER commit -m update',
    'git $SUBCOMMAND -m update',
    'eval "git $ACTION"',
    'bash -c "git $ACTION origin feature"',
  ])('blocks: %s', (command) => {
    expectBlocked(command)
  })

  it('blocks a commit outside a git repository (branch unknown)', () => {
    expectBlocked('git commit -m update', root)
  })
})

describe('guard.sh: typecheck and lint before push', () => {
  function repoWithScripts(name: string, scripts: Record<string, string>) {
    const dir = makeRepo(name, 'feature')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, scripts }))
    return dir
  }

  it('blocks the push when typecheck fails', () => {
    const dir = repoWithScripts('checks-fail', { typecheck: 'echo TS2322 >&2; exit 1', lint: 'exit 0' })
    const result = guard('git push origin feature', dir)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('typecheck failed')
    expect(result.stderr).toContain('TS2322')
  })

  it('blocks the push when lint fails', () => {
    const dir = repoWithScripts('lint-fail', { typecheck: 'exit 0', lint: 'exit 1' })
    const result = guard('git push origin feature', dir)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('lint failed')
  })

  it('allows the push when both pass, and does not run them for other commands', () => {
    const passing = repoWithScripts('checks-pass', { typecheck: 'exit 0', lint: 'exit 0' })
    expectAllowed('git push origin feature', passing)
    const failing = repoWithScripts('checks-unused', { typecheck: 'exit 1', lint: 'exit 1' })
    expectAllowed('git commit -m update', failing)
    expectAllowed('echo git push', failing)
  })
})

describe('post-tool-format.sh', () => {
  let project: string

  function format(filePath: string | undefined) {
    const input = JSON.stringify({ tool_name: 'Edit', tool_input: filePath ? { file_path: filePath } : {} })
    return spawnSync('bash', [FORMAT_HOOK], {
      input,
      cwd: root, // not the project root: the hook must not depend on the working directory
      env: { ...env, CLAUDE_PROJECT_DIR: project },
      encoding: 'utf8',
    })
  }

  beforeAll(() => {
    project = join(root, 'format-project')
    mkdirSync(join(project, 'src'), { recursive: true })
    mkdirSync(join(project, 'ignored'))
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(project, 'node_modules'))
    writeFileSync(
      join(project, 'biome.json'),
      JSON.stringify({
        formatter: { enabled: true, indentStyle: 'space' },
        linter: { enabled: true, rules: { recommended: true } },
        files: { includes: ['**', '!ignored'] },
      }),
    )
  })

  it('reads tool_input.file_path from stdin and formats the file', () => {
    const file = join(project, 'src/unformatted.js')
    writeFileSync(file, 'export const answer=42\n')
    const result = format(file)
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe('export const answer = 42;\n')
  })

  it('exits 2 with the diagnostics on stderr when lint fails', () => {
    const file = join(project, 'src/bad.js')
    writeFileSync(file, 'export function f() {\n  debugger;\n}\n')
    const result = format(file)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('[biome check]')
    expect(result.stderr).toContain('noDebugger')
    expect(result.stdout).toBe('')
  })

  it('succeeds on a file that biome ignores', () => {
    const file = join(project, 'ignored/legacy.ts')
    const content = 'export const legacy=1;debugger\n'
    writeFileSync(file, content)
    const result = format(file)
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(content)
  })

  it('succeeds on a file excluded by this repository’s biome.json', () => {
    const result = spawnSync('bash', [FORMAT_HOOK], {
      input: JSON.stringify({ tool_input: { file_path: join(REPO_ROOT, 'scripts/check-links.ts') } }),
      cwd: REPO_ROOT,
      env: { ...env, CLAUDE_PROJECT_DIR: REPO_ROOT },
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
  })

  it('does nothing for other file types, missing files and input without a path', () => {
    const markdown = join(project, 'README.md')
    writeFileSync(markdown, '#  title\n')
    expect(format(markdown).status).toBe(0)
    expect(readFileSync(markdown, 'utf8')).toBe('#  title\n')
    expect(format(join(project, 'src/missing.ts')).status).toBe(0)
    expect(format(undefined).status).toBe(0)
  })
})
