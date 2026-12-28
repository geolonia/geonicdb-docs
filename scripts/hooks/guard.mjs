#!/usr/bin/env node
// guard.mjs — command analysis for guard.sh (Claude Code PreToolUse hook).
//
// Reads the hook JSON from stdin: {"tool_name": "Bash", "tool_input": {"command": "..."}, "cwd": "..."}
// exit 0 = allow, exit 2 = block (the reason goes to stderr).
//
// WHY a script instead of grep: the checks depend on which command a word belongs to, on the
// order of `cd` and branch switches, and on the arguments of each `git push`. A regular
// expression over the whole command line cannot tell these apart, so the command is tokenized
// like a shell would and each simple command is checked on its own.
//
// When a commit or push cannot be analyzed safely (unknown directory, unknown branch, a
// destination built from a variable), the guard blocks it and asks for a simpler command.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

const HOME = process.env.HOME || homedir();
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const SYSTEM_DIRS = [
  "etc",
  "usr",
  "bin",
  "sbin",
  "lib",
  "lib64",
  "var",
  "opt",
  "root",
  "sys",
  "proc",
  "boot",
  "dev",
  "srv",
  "mnt",
  "snap",
];
const RM_CRITICAL = new Set([
  ...SYSTEM_DIRS.map((d) => `/${d}`),
  "/home",
  "/Users",
  "/System",
  "/Library",
  "/Applications",
  "/private",
]);
const SYSTEM_PATH_RE = new RegExp(`^/(${SYSTEM_DIRS.join("|")})(/|$)`);

// Commands that run another command given in their arguments.
const SIMPLE_WRAPPERS = new Set(["command", "builtin", "exec", "nohup", "time", "noglob"]);
const FUZZY_WRAPPERS = new Set([
  "env",
  "sudo",
  "doas",
  "nice",
  "ionice",
  "timeout",
  "gtimeout",
  "xargs",
  "stdbuf",
  "caffeinate",
  "arch",
  "watch",
  "find",
]);
const KEYWORDS_STRIP = new Set(["{", "}", "!", "if", "then", "elif", "else", "do", "time"]);
const KEYWORDS_OPEN = new Set(["if", "{", "case"]);
const KEYWORDS_CLOSE = new Set(["fi", "}", "esac", "done"]);
const KEYWORDS_LOOP = new Set(["while", "until", "for", "select"]);
// Text that makes an unreadable command worth blocking.
const RISKY_TEXT_RE = /\b(git|commit|push|rm|pkill|killall|mkfs|fdisk|dd|chmod|chown)\b/;

class Block extends Error {}
class ParseError extends Error {}

function block(message) {
  throw new Block(message);
}

function unsafe(what) {
  block(
    `❌ Blocked: ${what}, so the guard cannot check this commit/push. ` +
      "Run the directory change, the branch switch and the commit/push as separate, plain commands.",
  );
}

// ============================================================
// Shell tokenizer
// ============================================================
// parse() returns a list of entries in execution order:
//   { type: "simple", words, subs, heredocs, raw, sep }
//   { type: "subshell", body, sep }
// `sep` is the operator after the entry: "|", "&&", "||", ";", "&" or "end".
// A word is { text, dynamic, quoted, raw }. `dynamic` means the value is not known statically
// (a variable, a command substitution, ...). `subs` holds the parsed command substitutions.

function parse(src) {
  let pos = 0;
  const pendingHeredocs = [];

  const peek = (offset = 0) => src[pos + offset];
  const eof = () => pos >= src.length;

  function readHeredocBodies() {
    while (pendingHeredocs.length > 0) {
      const doc = pendingHeredocs.shift();
      const lines = [];
      for (;;) {
        if (eof()) break;
        let end = src.indexOf("\n", pos);
        if (end === -1) end = src.length;
        const line = src.slice(pos, end);
        pos = Math.min(end + 1, src.length);
        const compared = doc.stripTabs ? line.replace(/^\t+/, "") : line;
        if (compared === doc.delimiter) break;
        lines.push(line);
      }
      doc.target.push(lines.join("\n"));
    }
  }

  function skipBlanks() {
    for (;;) {
      const c = peek();
      if (c === " " || c === "\t" || c === "\r") pos++;
      else if (c === "\\" && peek(1) === "\n") pos += 2;
      else break;
    }
  }

  // Consumes a balanced (...) group starting at "(" and returns its text.
  function skipBalanced(open, close) {
    const start = pos;
    let depth = 0;
    while (!eof()) {
      const c = src[pos];
      if (c === "\\") {
        pos += 2;
        continue;
      }
      if (c === "'") {
        const end = src.indexOf("'", pos + 1);
        if (end === -1) throw new ParseError("unterminated quote");
        pos = end + 1;
        continue;
      }
      if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          pos++;
          return src.slice(start, pos);
        }
      }
      pos++;
    }
    throw new ParseError(`unterminated ${open}`);
  }

  // Handles "$..." at pos. Appends to the word.
  function readDollar(word, subs) {
    const next = peek(1);
    if (next === "(") {
      if (peek(2) === "(") {
        pos++;
        skipBalanced("(", ")");
        word.dynamic = true;
        return;
      }
      pos += 2;
      const start = pos;
      const body = parseList(")");
      const inner = src.slice(start, pos - 1).trim();
      subs.push(body);
      word.dynamic = true;
      word.subTexts.push(inner);
      return;
    }
    if (next === "{") {
      pos++;
      const text = skipBalanced("{", "}");
      if (text === "{HOME}") word.text += HOME;
      else word.dynamic = true;
      return;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(pos + 1, pos + 200));
    if (name) {
      pos += 1 + name[0].length;
      if (name[0] === "HOME") word.text += HOME;
      else word.dynamic = true;
      return;
    }
    if (next !== undefined && /[0-9?$!#@*-]/.test(next)) {
      pos += 2;
      word.dynamic = true;
      return;
    }
    word.text += "$";
    pos++;
  }

  function readBacktick(word, subs) {
    pos++;
    let inner = "";
    for (;;) {
      if (eof()) throw new ParseError("unterminated backtick");
      const c = src[pos];
      if (c === "\\" && pos + 1 < src.length) {
        const n = src[pos + 1];
        inner += n === "`" || n === "\\" || n === "$" ? n : c + n;
        pos += 2;
        continue;
      }
      if (c === "`") {
        pos++;
        break;
      }
      inner += c;
      pos++;
    }
    subs.push(parse(inner));
    word.dynamic = true;
    word.subTexts.push(inner.trim());
  }

  function readDoubleQuoted(word, subs) {
    pos++;
    for (;;) {
      if (eof()) throw new ParseError("unterminated double quote");
      const c = src[pos];
      if (c === '"') {
        pos++;
        return;
      }
      if (c === "\\") {
        const n = src[pos + 1];
        if (n === "\n") {
          pos += 2;
        } else if (n === "$" || n === "`" || n === '"' || n === "\\") {
          word.text += n;
          pos += 2;
        } else {
          word.text += c;
          pos++;
        }
        continue;
      }
      if (c === "$") {
        readDollar(word, subs);
        continue;
      }
      if (c === "`") {
        readBacktick(word, subs);
        continue;
      }
      word.text += c;
      pos++;
    }
  }

  function readWord(subs) {
    const start = pos;
    const word = { text: "", dynamic: false, quoted: false, raw: "", subTexts: [] };
    if (peek() === "~") {
      const n = peek(1);
      if (n === undefined || n === "/" || /[\s;&|)<>]/.test(n)) {
        word.text += HOME;
        pos++;
      } else {
        word.dynamic = true;
      }
    }
    for (;;) {
      if (eof()) break;
      const c = src[pos];
      if (/[\s;&|<>)]/.test(c)) break;
      if (c === "(" && peek(1) === ")" && pos > start) break; // name() { ... }
      if (c === "(") {
        // Array assignment, glob qualifier or a pattern inside [[ ]]: the value is not static.
        skipBalanced("(", ")");
        word.dynamic = true;
        continue;
      }
      if (c === "\\") {
        if (peek(1) === "\n") {
          pos += 2;
          continue;
        }
        if (pos + 1 < src.length) word.text += src[pos + 1];
        word.quoted = true;
        pos += 2;
        continue;
      }
      if (c === "'") {
        const end = src.indexOf("'", pos + 1);
        if (end === -1) throw new ParseError("unterminated single quote");
        word.text += src.slice(pos + 1, end);
        word.quoted = true;
        pos = end + 1;
        continue;
      }
      if (c === '"') {
        word.quoted = true;
        readDoubleQuoted(word, subs);
        continue;
      }
      if (c === "$" && peek(1) === "'") {
        pos += 2;
        word.quoted = true;
        for (;;) {
          if (eof()) throw new ParseError("unterminated $' quote");
          const q = src[pos];
          if (q === "\\" && pos + 1 < src.length) {
            const n = src[pos + 1];
            word.text += n === "n" ? "\n" : n === "t" ? "\t" : n;
            pos += 2;
            continue;
          }
          pos++;
          if (q === "'") break;
          word.text += q;
        }
        continue;
      }
      if (c === "$") {
        readDollar(word, subs);
        continue;
      }
      if (c === "`") {
        readBacktick(word, subs);
        continue;
      }
      word.text += c;
      pos++;
    }
    word.raw = src.slice(start, pos);
    return word;
  }

  function readRedirection(cmd) {
    // pos is at "<" or ">" (an fd number or "&" before it is already consumed).
    const c = peek();
    if (c === "<" && peek(1) === "<" && peek(2) !== "<") {
      pos += 2;
      let stripTabs = false;
      if (peek() === "-") {
        stripTabs = true;
        pos++;
      }
      skipBlanks();
      const delimiter = readWord([]);
      pendingHeredocs.push({ delimiter: delimiter.text, stripTabs, target: cmd.heredocs });
      return;
    }
    while (peek() === "<" || peek() === ">" || peek() === "&" || peek() === "|") pos++;
    skipBlanks();
    if (!eof() && !/[\n;&|)]/.test(peek())) readWord(cmd.subs);
  }

  function parseSimple() {
    const start = pos;
    const cmd = { type: "simple", words: [], subs: [], heredocs: [], raw: "", sep: "end" };
    for (;;) {
      skipBlanks();
      if (eof()) break;
      const c = peek();
      if (c === "\n" || c === ";" || c === "|" || c === ")") break;
      if (c === "&") {
        if (peek(1) === ">") {
          pos++;
          readRedirection(cmd);
          continue;
        }
        break;
      }
      if ((c === "<" || c === ">") && peek(1) === "(") {
        // Process substitution.
        pos += 2;
        cmd.subs.push(parseList(")"));
        cmd.words.push({ text: "", dynamic: true, quoted: false, raw: "<(...)", subTexts: [] });
        continue;
      }
      if (c === "<" || c === ">") {
        readRedirection(cmd);
        continue;
      }
      if (c === "(") {
        if (peek(1) === ")" && cmd.words.length === 1) {
          // Function definition: name() { ...; }
          pos += 2;
          cmd.words = [];
          cmd.isFunction = true;
          break;
        }
        skipBalanced("(", ")");
        cmd.words.push({ text: "", dynamic: true, quoted: false, raw: "(...)", subTexts: [] });
        continue;
      }
      if (c === "#" && (pos === 0 || /\s/.test(src[pos - 1]))) {
        while (!eof() && peek() !== "\n") pos++;
        break;
      }
      const before = pos;
      const word = readWord(cmd.subs);
      if (pos === before) throw new ParseError("unexpected character");
      // A number directly before a redirection is a file descriptor, not an argument.
      if (/^\d+$/.test(word.raw) && (peek() === "<" || peek() === ">")) {
        readRedirection(cmd);
        continue;
      }
      cmd.words.push(word);
    }
    cmd.raw = src.slice(start, pos);
    return cmd;
  }

  function parseList(close) {
    const entries = [];
    const setSep = (sep) => {
      if (entries.length > 0) entries[entries.length - 1].sep = sep;
    };
    for (;;) {
      skipBlanks();
      if (eof()) {
        if (close) throw new ParseError(`missing ${close}`);
        break;
      }
      const c = peek();
      if (c === "\n") {
        pos++;
        readHeredocBodies();
        if (entries.length > 0 && entries[entries.length - 1].sep === "end") setSep(";");
        continue;
      }
      if (c === ")") {
        pos++;
        if (close === ")") break;
        // A stray ")" is a `case` pattern: treat it as a separator.
        setSep(";");
        continue;
      }
      if (c === ";") {
        while (peek() === ";" || peek() === "&") pos++;
        setSep(";");
        continue;
      }
      if (c === "&") {
        if (peek(1) === "&") {
          pos += 2;
          setSep("&&");
        } else if (peek(1) === ">") {
          entries.push(parseSimple());
        } else {
          pos++;
          setSep("&");
        }
        continue;
      }
      if (c === "|") {
        if (peek(1) === "|") {
          pos += 2;
          setSep("||");
        } else {
          pos += peek(1) === "&" ? 2 : 1;
          setSep("|");
        }
        continue;
      }
      if (c === "(") {
        if (peek(1) === "(") {
          skipBalanced("(", ")");
          continue;
        }
        pos++;
        entries.push({ type: "subshell", body: parseList(")"), sep: "end" });
        continue;
      }
      const before = pos;
      const cmd = parseSimple();
      if (pos === before) throw new ParseError("unexpected character");
      entries.push(cmd);
    }
    return entries;
  }

  return parseList(null);
}

// ============================================================
// Git queries (cached)
// ============================================================
const gitCache = new Map();

function git(dir, args) {
  const key = `${dir}\0${args.join("\0")}`;
  if (gitCache.has(key)) return gitCache.get(key);
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  const value = result.status === 0 ? result.stdout.trim() : null;
  gitCache.set(key, value);
  return value;
}

const repoTop = (dir) => (dir === null ? null : git(dir, ["rev-parse", "--show-toplevel"]));

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ============================================================
// State: where the next command runs and on which branch
// ============================================================
// A candidate is { cwd, branches, branchUnknown }.
//   cwd: absolute path, or null when it cannot be known.
//   branches: Map(repo toplevel -> branch name) for branches switched inside this command.
// Several candidates are kept when a `cd` or a switch may or may not have happened
// (for example after `git switch x; ...` where the switch can fail). A commit or push must be
// acceptable for every candidate.

const UNKNOWN = Symbol("unknown");

const cloneCands = (cands) =>
  cands.map((c) => ({ cwd: c.cwd, branches: new Map(c.branches), branchUnknown: c.branchUnknown }));

const candKey = (c) => JSON.stringify([c.cwd, c.branchUnknown, [...c.branches.entries()].sort()]);

function union(a, b) {
  const seen = new Set();
  const out = [];
  for (const c of [...a, ...b]) {
    const key = candKey(c);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

function branchOf(cand, dir) {
  if (dir === null || cand.branchUnknown) return UNKNOWN;
  const top = repoTop(dir);
  if (top === null) return UNKNOWN;
  if (cand.branches.has(top)) return cand.branches.get(top);
  const branch = git(dir, ["branch", "--show-current"]);
  return branch === null ? UNKNOWN : branch;
}

function resolveDir(cwd, paths) {
  let dir = cwd;
  for (const p of paths) {
    if (isAbsolute(p)) dir = resolve(p);
    else if (dir !== null) dir = resolve(dir, p);
  }
  return dir;
}

// ============================================================
// Option helpers
// ============================================================
const isShortCluster = (text) => /^-[A-Za-z0-9]+$/.test(text);

// True when a short flag is present in a cluster such as -rf, -fr or -r -f.
function hasShortFlag(args, flags) {
  return args.some((a) => isShortCluster(a) && [...flags].some((f) => a.includes(f)));
}

function splitAtDoubleDash(texts) {
  const index = texts.indexOf("--");
  return index === -1
    ? { options: texts.filter((t) => t.startsWith("-") && t !== "-"), hasDash: false, after: [] }
    : {
        options: texts.slice(0, index).filter((t) => t.startsWith("-") && t !== "-"),
        hasDash: true,
        after: texts.slice(index + 1),
      };
}

// ============================================================
// Analyzer
// ============================================================
function createAnalyzer(initialCwd) {
  const state = {
    cands: [{ cwd: initialCwd, branches: new Map(), branchUnknown: false }],
  };
  const flags = { loopOrFunction: false, stateChange: false, commitOrPush: false };
  const pushDirs = new Set();
  let compoundDepth = 0;
  let recursion = 0;

  function setBranch(dirOpts, names) {
    // names: branch names the command may leave checked out. UNKNOWN = cannot tell,
    // null = the branch may also stay as it is.
    flags.stateChange = true;
    const next = [];
    for (const cand of state.cands) {
      const dir = resolveDir(cand.cwd, dirOpts);
      const top = repoTop(dir);
      for (const name of names) {
        const copy = cloneCands([cand])[0];
        if (name === null) {
          next.push(copy);
        } else if (top === null || name === UNKNOWN) {
          copy.branchUnknown = true;
          next.push(copy);
        } else {
          copy.branches.set(top, name);
          next.push(copy);
        }
      }
    }
    state.cands = union(next, []);
    return "uncertain";
  }

  function changeDir(target) {
    // target: a path, or null when the destination cannot be known.
    flags.stateChange = true;
    state.cands = union(
      state.cands.map((cand) => {
        const copy = cloneCands([cand])[0];
        const dir = target === null ? null : resolveDir(cand.cwd, [target]);
        copy.cwd = dir !== null && isDirectory(dir) ? dir : null;
        return copy;
      }),
      [],
    );
    return "certain";
  }

  function handleCd(name, args) {
    if (name === "popd") return changeDir(null);
    const rest = args.filter((a) => !/^-[LPe@]+$/.test(a.text) && a.text !== "--");
    if (rest.length === 0) return name === "cd" ? changeDir(HOME) : changeDir(null);
    if (rest.length > 1 || rest[0].dynamic || rest[0].text === "-") return changeDir(null);
    return changeDir(rest[0].text);
  }

  // ---------- rm / chmod / chown / dd ----------
  function isCriticalPath(text, cwd) {
    let path = text;
    if (path.endsWith("/*")) path = path.slice(0, -2) || "/";
    if (path === "") return false;
    if (!isAbsolute(path) && cwd === null) return false;
    const abs = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
    if (abs === "/" || abs === HOME || HOME.startsWith(`${abs}/`)) return true;
    return RM_CRITICAL.has(abs);
  }

  function handleRm(args) {
    const texts = args.map((a) => a.text);
    const { options, hasDash, after } = splitAtDoubleDash(texts);
    const recursive = hasShortFlag(options, "rR") || options.includes("--recursive");
    if (!recursive) return;
    const operands = hasDash
      ? [...texts.slice(0, texts.indexOf("--")).filter((t) => !t.startsWith("-")), ...after]
      : texts.filter((t) => !t.startsWith("-"));
    for (const operand of operands) {
      if (state.cands.some((cand) => isCriticalPath(operand, cand.cwd))) {
        block(
          `❌ Destructive operation blocked: recursive rm on critical path "${operand}" (D001)`,
        );
      }
    }
  }

  function handleChmodChown(name, args) {
    const texts = args.map((a) => a.text);
    const options = texts.filter((t) => t.startsWith("-"));
    if (!hasShortFlag(options, "R") && !options.includes("--recursive")) return;
    for (const operand of texts.filter((t) => t.startsWith("/"))) {
      const abs = resolve(operand);
      if (abs === "/" || SYSTEM_PATH_RE.test(abs)) {
        block(`❌ Destructive operation blocked: ${name} -R on system path (D005)`);
      }
    }
  }

  // ---------- git ----------
  function parseGitGlobals(args) {
    const withValue = new Set([
      "-C",
      "-c",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--config-env",
      "--super-prefix",
      "--exec-path",
      "--attr-source",
    ]);
    const info = { dirOpts: [], repoOverride: false, inlineAlias: false, dynamicDir: false };
    let i = 0;
    for (; i < args.length; i++) {
      const word = args[i];
      const text = word.text;
      if (!text.startsWith("-") || word.dynamic) break;
      const [flag, inlineValue] = text.startsWith("--") ? text.split(/=(.*)/s, 2) : [text];
      let value = inlineValue;
      if (withValue.has(flag) && inlineValue === undefined && flag !== "--exec-path") {
        i++;
        value = args[i]?.text;
        if (args[i]?.dynamic) info.dynamicDir = info.dynamicDir || flag === "-C";
      }
      if (flag === "-C" && value !== undefined) info.dirOpts.push(value);
      if (flag === "--git-dir" || flag === "--work-tree") info.repoOverride = true;
      if (flag === "-c" && /^alias\./i.test(value ?? "")) info.inlineAlias = true;
    }
    return { info, rest: args.slice(i) };
  }

  function requireSafeTarget(action, info, assigns) {
    flags.commitOrPush = true;
    if (info.repoOverride || assigns.some((a) => /^GIT_(DIR|WORK_TREE)=/.test(a))) {
      unsafe(`git ${action} uses --git-dir/--work-tree or GIT_DIR`);
    }
    if (info.dynamicDir) unsafe(`git -C uses a directory that is not a plain path`);
    const targets = [];
    for (const cand of state.cands) {
      const dir = resolveDir(cand.cwd, info.dirOpts);
      const branch = branchOf(cand, dir);
      if (branch === UNKNOWN) {
        unsafe(`the directory or branch of this git ${action} cannot be determined`);
      }
      if (PROTECTED_BRANCHES.has(branch)) {
        block(
          `❌ Direct commit/push to main/master is not allowed (git ${action} would run on "${branch}"). Please create a branch.`,
        );
      }
      targets.push({ dir, branch });
    }
    return targets;
  }

  function handlePush(args, info, assigns) {
    const targets = requireSafeTarget("push", info, assigns);
    const withValue = new Set([
      "--repo",
      "--receive-pack",
      "--exec",
      "--push-option",
      "--recurse-submodules",
    ]);
    const positionals = [];
    let allRefs = false;
    for (let i = 0; i < args.length; i++) {
      const word = args[i];
      const text = word.text;
      if (text === "--") {
        positionals.push(...args.slice(i + 1));
        break;
      }
      if (text.startsWith("--")) {
        const flag = text.split("=")[0];
        if (flag === "--force") {
          block(
            "❌ Destructive operation blocked: git push --force (D003). Use --force-with-lease instead.",
          );
        }
        if (flag === "--mirror") {
          block(
            "❌ Destructive operation blocked: git push --mirror overwrites remote refs (D003).",
          );
        }
        if (flag === "--all" || flag === "--branches") allRefs = true;
        if (withValue.has(flag) && !text.includes("=")) i++;
        continue;
      }
      if (text.startsWith("-") && text.length > 1 && !word.quoted) {
        // Short flags may be combined (-uf). "-o" takes a value.
        for (const flagChar of text.slice(1)) {
          if (flagChar === "o") {
            if (text.endsWith("o")) i++;
            break;
          }
          if (flagChar === "f") {
            block(
              "❌ Destructive operation blocked: git push -f (D003). Use --force-with-lease instead.",
            );
          }
        }
        continue;
      }
      positionals.push(word);
    }
    if (allRefs) {
      block(
        "❌ Direct push to main/master is not allowed: --all/--branches pushes every branch, including main.",
      );
    }
    const refspecs = positionals.slice(1);
    for (const { dir, branch } of targets) {
      for (const spec of refspecs) {
        let text = spec.text;
        if (spec.dynamic) {
          // `$(git branch --show-current)` is the current branch: the same as HEAD.
          const isCurrentBranch =
            spec.text === "" &&
            spec.subTexts.length === 1 &&
            /^git\s+(branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)$/.test(
              spec.subTexts[0],
            );
          if (!isCurrentBranch) unsafe(`the push refspec ${spec.raw} is not a plain name`);
          text = "HEAD";
        }
        if (text.startsWith("+")) {
          block(
            `❌ Destructive operation blocked: git push with a +refspec (${text}) is a force push (D003). Use --force-with-lease instead.`,
          );
        }
        if (/[*{?[]/.test(text)) unsafe(`the push refspec ${text} is a pattern`);
        const colon = text.indexOf(":");
        let destination = colon === -1 ? text : text.slice(colon + 1);
        if (destination === "HEAD" || destination === "@") destination = branch;
        destination = destination.replace(/^refs\/heads\//, "");
        if (PROTECTED_BRANCHES.has(destination)) {
          block(
            `❌ Direct push to main/master is not allowed (refspec ${text} targets "${destination}"). Push a branch and open a pull request.`,
          );
        }
      }
      if (refspecs.length === 0 && branch !== "") {
        // No refspec: the destination comes from the branch's push configuration.
        const pushRef = git(dir, ["rev-parse", "--symbolic-full-name", `${branch}@{push}`]);
        const match = pushRef === null ? null : /^refs\/remotes\/[^/]+\/(.+)$/.exec(pushRef);
        if (match && PROTECTED_BRANCHES.has(match[1])) {
          block(
            `❌ Direct push to main/master is not allowed (branch "${branch}" pushes to "${match[1]}"). Push to a branch of the same name instead.`,
          );
        }
      }
      const top = repoTop(dir);
      if (top !== null) pushDirs.add(top);
    }
  }

  function handleSwitch(sub, args, info) {
    const texts = args.map((a) => a.text);
    const createFlags =
      sub === "switch"
        ? ["-c", "-C", "--create", "--force-create", "--orphan"]
        : ["-b", "-B", "--orphan"];
    for (let i = 0; i < args.length; i++) {
      const text = texts[i];
      const flag = createFlags.find(
        (f) => text === f || (f.startsWith("--") && text.startsWith(`${f}=`)),
      );
      if (flag) {
        const value = text.includes("=") ? { text: text.split("=")[1] } : args[i + 1];
        if (!value || value.dynamic) return setBranch(info.dirOpts, [UNKNOWN]);
        return setBranch(info.dirOpts, [value.text]);
      }
      // Attached form: -cname / -bname
      const attached = /^-([cCbB])(.+)$/.exec(text);
      if (attached && !text.startsWith("--")) return setBranch(info.dirOpts, [attached[2]]);
    }
    if (texts.includes("--detach") || texts.includes("-d")) return setBranch(info.dirOpts, [""]);
    const dash = texts.indexOf("--");
    const before = (dash === -1 ? args : args.slice(0, dash)).filter(
      (a) => !a.text.startsWith("-") || a.text === "-",
    );
    if (sub === "checkout" && dash !== -1 && (before.length === 0 || dash < args.length - 1)) {
      return null; // git checkout [<tree>] -- <paths>: restores files, no switch
    }
    if (before.length === 0) return null;
    const target = before[0];
    if (target.dynamic || target.text === "-" || target.text.startsWith("@{")) {
      return setBranch(info.dirOpts, [UNKNOWN]);
    }
    if (sub === "switch") return setBranch(info.dirOpts, [target.text]);
    // git checkout <name>: a branch, a commit or a path. Keep both outcomes unless it is a branch.
    const isBranch = state.cands.every((cand) => {
      const dir = resolveDir(cand.cwd, info.dirOpts);
      return (
        dir !== null &&
        git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${target.text}`]) !== null
      );
    });
    return setBranch(info.dirOpts, isBranch ? [target.text] : [target.text, null]);
  }

  function handleGit(args, assigns) {
    const { info, rest } = parseGitGlobals(args);
    if (rest.length === 0) return null;
    const subWord = rest[0];
    const subArgs = rest.slice(1);
    const texts = subArgs.map((a) => a.text);
    if (subWord.dynamic) unsafe("the git subcommand is not a plain word");
    if (info.inlineAlias) unsafe("git is called with an inline alias (-c alias.*)");
    let sub = subWord.text;

    // Resolve a configured alias (git p -> git push).
    if (!/^[a-z][a-z-]*$/.test(sub) || !GIT_BUILTINS.has(sub)) {
      const dir = resolveDir(state.cands[0].cwd, info.dirOpts) ?? process.cwd();
      const alias = isDirectory(dir) ? git(dir, ["config", "--get", `alias.${sub}`]) : null;
      if (alias) {
        if (recursion > 5) unsafe("git aliases are nested too deeply");
        recursion++;
        try {
          if (alias.startsWith("!")) return runNested(alias.slice(1), true);
          const expanded = parse(alias)[0]?.words ?? [];
          const globals = args.slice(0, args.length - rest.length);
          return handleGit([...globals, ...expanded, ...subArgs], assigns);
        } finally {
          recursion--;
        }
      }
    }
    sub = sub.toLowerCase();

    if (sub === "commit") {
      requireSafeTarget("commit", info, assigns);
      return null;
    }
    if (sub === "push") {
      handlePush(subArgs, info, assigns);
      return null;
    }
    if (sub === "switch" || sub === "checkout") {
      if (sub === "checkout") {
        const dash = texts.indexOf("--");
        const paths = dash === -1 ? texts.filter((t) => !t.startsWith("-")) : texts.slice(dash + 1);
        if (paths.includes(".")) {
          block("❌ Destructive operation blocked: git checkout -- . (D004)");
        }
      }
      return handleSwitch(sub, subArgs, info);
    }
    if (sub === "branch") {
      const move = texts.some(
        (t) => t === "--move" || (isShortCluster(t) && /[mM]/.test(t)) || t === "--force-move",
      );
      if (move) {
        const names = subArgs.filter((a) => !a.text.startsWith("-"));
        const target = names[names.length - 1];
        if (!target || target.dynamic) return setBranch(info.dirOpts, [UNKNOWN]);
        return setBranch(info.dirOpts, [target.text, null]);
      }
      return null;
    }
    if (sub === "symbolic-ref") {
      const names = subArgs.filter((a) => !a.text.startsWith("-"));
      if (names.length >= 2 && names[0].text === "HEAD") {
        if (names[1].dynamic) return setBranch(info.dirOpts, [UNKNOWN]);
        return setBranch(info.dirOpts, [names[1].text.replace(/^refs\/heads\//, "")]);
      }
      return null;
    }
    if (sub === "reset" && texts.includes("--hard")) {
      block("❌ Destructive operation blocked: git reset --hard (D004). Use git stash instead.");
    }
    if (sub === "restore") {
      const { options, hasDash, after } = splitAtDoubleDash(texts);
      const paths = hasDash ? after : texts.filter((t) => !t.startsWith("-"));
      const stagedOnly =
        (options.includes("--staged") || hasShortFlag(options, "S")) &&
        !options.includes("--worktree") &&
        !hasShortFlag(options, "W");
      if (paths.includes(".") && !stagedOnly) {
        block("❌ Destructive operation blocked: git restore . (D004)");
      }
    }
    if (sub === "clean") {
      const { options } = splitAtDoubleDash(texts);
      const force = hasShortFlag(options, "f") || options.includes("--force");
      const dryRun = hasShortFlag(options, "n") || options.includes("--dry-run");
      if (force && !dryRun) {
        block("❌ Destructive operation blocked: git clean -f (D004). Run git clean -n first.");
      }
    }
    return null;
  }

  // ---------- nested scripts ----------
  function runNested(script, isolated) {
    const entries = parse(script);
    const saved = cloneCands(state.cands);
    const before = flags.stateChange;
    flags.stateChange = false;
    walk(entries);
    const changed = flags.stateChange;
    flags.stateChange = before || changed;
    if (isolated) {
      state.cands = saved;
      return null;
    }
    return changed ? "uncertain" : null;
  }

  function blockIfOpaque(cmd, what) {
    if (RISKY_TEXT_RE.test(cmd.raw)) {
      block(
        `❌ Blocked: ${what}, so the guard cannot check it. Write the command out as plain words.`,
      );
    }
  }

  // ---------- one simple command ----------
  // Returns { name, change } where change is null, "certain" or "uncertain".
  function processSimple(cmd) {
    for (const sub of cmd.subs) {
      const saved = cloneCands(state.cands);
      walk(sub);
      state.cands = saved;
    }
    if (cmd.isFunction) flags.loopOrFunction = true;

    let words = cmd.words;
    // Leading shell keywords.
    for (;;) {
      const first = words[0];
      if (!first || first.quoted || first.dynamic) break;
      const text = first.text;
      if (KEYWORDS_OPEN.has(text)) compoundDepth++;
      if (KEYWORDS_CLOSE.has(text)) compoundDepth = Math.max(0, compoundDepth - 1);
      if (KEYWORDS_LOOP.has(text)) {
        flags.loopOrFunction = true;
        compoundDepth++;
      }
      if (text === "function") {
        flags.loopOrFunction = true;
        words = words.slice(2);
        continue;
      }
      if (text === "for" || text === "select" || text === "case" || text === "[[") {
        return { name: null, change: null };
      }
      if (KEYWORDS_STRIP.has(text) || KEYWORDS_CLOSE.has(text) || KEYWORDS_LOOP.has(text)) {
        words = words.slice(1);
        continue;
      }
      break;
    }

    // Variable assignments before the command name.
    const assigns = [];
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[0].raw)) {
      assigns.push(words[0].text);
      words = words.slice(1);
    }
    if (words.length === 0) return { name: null, change: null };

    // Wrappers: command git ..., sudo rm ..., env X=1 git ...
    for (let guard = 0; guard < 10; guard++) {
      const head = words[0];
      if (!head || head.dynamic) break;
      const headName = basename(head.text);
      if (SIMPLE_WRAPPERS.has(headName)) {
        const rest = words.slice(1);
        if (headName === "command" && rest[0] && /^-[vV]+$/.test(rest[0].text)) {
          return { name: null, change: null }; // command -v: a lookup, nothing runs
        }
        while (rest.length > 0 && rest[0].text.startsWith("-") && !rest[0].dynamic) rest.shift();
        words = rest;
        continue;
      }
      if (FUZZY_WRAPPERS.has(headName)) {
        for (const w of words) {
          if (/^GIT_(DIR|WORK_TREE)=/.test(w.text)) assigns.push(w.text);
        }
        const index = words.findIndex(
          (w, i) => i > 0 && !w.dynamic && INTERESTING.has(basename(w.text).split(".")[0]),
        );
        if (index === -1) return { name: headName, change: null };
        words = words.slice(index);
        continue;
      }
      break;
    }
    if (words.length === 0) return { name: null, change: null };

    const head = words[0];
    const args = words.slice(1);
    if (head.dynamic) {
      // The command name comes from a variable or a substitution ($g push, "$GIT" commit).
      if (/git/i.test(head.raw) || args.some((a) => a.text === "commit" || a.text === "push")) {
        unsafe(`the command name ${head.raw} is not a plain word`);
      }
      return { name: null, change: null };
    }
    const name = basename(head.text);

    if (name === "git") return { name, change: handleGit(args, assigns) };
    if (name === "cd" || name === "pushd" || name === "popd") {
      return { name, change: handleCd(name, args) };
    }
    if (name === "rm") handleRm(args);
    if (name === "chmod" || name === "chown") handleChmodChown(name, args);
    if (name === "killall" || name === "pkill") {
      block("❌ Destructive operation blocked: killall/pkill (D006)");
    }
    if (name === "fdisk" || name === "mkfs" || name.startsWith("mkfs.")) {
      block("❌ Destructive operation blocked: mkfs/fdisk (D007)");
    }
    if (name === "dd" && args.some((a) => /^if=/.test(a.text) || /^of=\/dev\//.test(a.text))) {
      block("❌ Destructive operation blocked: dd if= (D007)");
    }
    if (SHELLS.has(name)) {
      const index = args.findIndex((a) => !a.dynamic && /^-[A-Za-z]*c[A-Za-z]*$/.test(a.text));
      if (index !== -1 && args[index + 1]) {
        const script = args[index + 1];
        if (script.dynamic)
          blockIfOpaque(cmd, `the script given to ${name} -c is built dynamically`);
        else runNested(script.text, true);
      }
      for (const body of cmd.heredocs) runNested(body, true);
    }
    if (name === "eval") {
      if (args.some((a) => a.dynamic)) {
        blockIfOpaque(cmd, "the text given to eval is built dynamically");
        return { name, change: null };
      }
      return { name, change: runNested(args.map((a) => a.text).join(" "), false) };
    }
    return { name, change: null };
  }

  // ---------- a command list ----------
  function walk(entries) {
    let listStart = cloneCands(state.cands);
    let uncertain = false;
    let chainPos = 0;
    let pipeNames = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const inPipe = entry.sep === "|" || (i > 0 && entries[i - 1].sep === "|");
      if (!(i > 0 && entries[i - 1].sep === "|")) pipeNames = [];
      const before = cloneCands(state.cands);

      if (entry.type === "subshell") {
        walk(entry.body);
        state.cands = before;
        pipeNames.push(null);
      } else {
        const depthBefore = compoundDepth;
        const { name, change } = processSimple(entry);
        if (
          name !== null &&
          SHELLS.has(name) &&
          pipeNames.some((n) => n === "curl" || n === "wget")
        ) {
          block("❌ Destructive operation blocked: curl/wget|bash/sh pattern (D008)");
        }
        pipeNames.push(name);
        if (change !== null) {
          if (inPipe || entry.sep === "&") {
            // May run in a subshell: the change may or may not reach the next command.
            state.cands = union(before, state.cands);
          } else if (!(change === "certain" && chainPos === 0 && depthBefore === 0)) {
            uncertain = true;
          }
        }
      }

      const sep = entry.sep;
      if (sep === "||" && uncertain) state.cands = union(listStart, state.cands);
      if (sep === ";" || sep === "&" || sep === "end") {
        if (uncertain) state.cands = union(listStart, state.cands);
        listStart = cloneCands(state.cands);
        uncertain = false;
        chainPos = 0;
      } else if (sep !== "|") {
        chainPos++;
      }
    }
  }

  return {
    run(command) {
      walk(parse(command));
      if (flags.loopOrFunction && flags.stateChange && flags.commitOrPush) {
        unsafe("a loop or function mixes cd/branch switches with commit/push");
      }
      return [...pushDirs];
    },
  };
}

// Subcommands that are never aliases: skips the alias lookup for the common cases.
const GIT_BUILTINS = new Set(
  (
    "add am apply archive bisect blame branch bundle cat-file checkout cherry-pick clean clone " +
    "commit config describe diff fetch for-each-ref format-patch gc grep init log ls-files " +
    "ls-remote ls-tree merge merge-base mv notes pull push range-diff rebase reflog remote " +
    "reset restore rev-list rev-parse revert rm shortlog show show-ref sparse-checkout stash " +
    "status submodule switch symbolic-ref tag update-index update-ref version worktree help"
  ).split(" "),
);

const INTERESTING = new Set([
  "git",
  "rm",
  "killall",
  "pkill",
  "mkfs",
  "fdisk",
  "dd",
  "chmod",
  "chown",
  "eval",
  "cd",
  "curl",
  "wget",
  ...SHELLS,
]);

// ============================================================
// Hook 4: typecheck and lint before push
// WHY: finding the failure locally is cheaper than a failed CI run.
// ============================================================
function runPrePushChecks(dirs) {
  for (const dir of dirs) {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    let scripts = {};
    try {
      scripts = JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {};
    } catch {
      continue;
    }
    for (const script of ["typecheck", "lint"]) {
      if (!scripts[script]) continue;
      const result = spawnSync("npm", ["run", script, "--silent"], { cwd: dir, encoding: "utf8" });
      if (result.status !== 0) {
        const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
        const tail = output.split("\n").slice(-40).join("\n");
        block(`❌ ${script} failed in ${dir}. Please fix before pushing.\n${tail}`);
      }
    }
  }
}

// ============================================================
// Entry point
// ============================================================
function main() {
  const raw = readFileSync(0, "utf8");
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stderr.write("❌ guard: the hook input is not valid JSON, so nothing was checked.\n");
    return 2;
  }
  const command = input?.tool_input?.command;
  if (process.argv.includes("--print-command")) {
    process.stdout.write(typeof command === "string" ? command : "");
    return 0;
  }
  if (typeof command !== "string" || command.trim() === "") return 0;

  const cwd = typeof input.cwd === "string" && isDirectory(input.cwd) ? input.cwd : process.cwd();
  try {
    const pushDirs = createAnalyzer(resolve(cwd)).run(command);
    runPrePushChecks(pushDirs);
    return 0;
  } catch (error) {
    if (error instanceof Block) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    if (error instanceof ParseError) {
      if (!RISKY_TEXT_RE.test(command)) return 0;
      process.stderr.write(
        `❌ Blocked: the guard cannot parse this command (${error.message}). Simplify it and run git, rm and similar commands on their own.\n`,
      );
      return 2;
    }
    process.stderr.write(`❌ guard: internal error, command blocked: ${error?.stack ?? error}\n`);
    return 2;
  }
}

process.exitCode = main();
