// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
// Modified 2026 by Abhishek Bhadauriya: card above the prompt, clearer paths.
//
// Blast Radius: holds a risky Bash command and shows what it would change.
//
// tool.call (Bash): if the command is risky, work out its blast radius, show a
// card with Proceed and Cancel in the band above the prompt, and hold the call
// until one is pressed.
// ui.render (AbovePrompt): draws the card while a call is held.
//
// Holding: a hook has 10 s of its own time, but time spent inside a `$` call is
// free. So the hold loop waits on a short `$.process.run(["sleep", ...])` until
// a button's onPress sets the decision.
//
// The host reads `on(...)` and `$.noun.method(...)` from source, so they are
// spelled literally, and helpers that take `$` are top-level functions.

const POLL_SECONDS = "0.25";
const HOLD_LIMIT_MS = 10 * 60 * 1000;
const LIST_MAX = 6; // sample files shown
const TOP_MAX = 5; // largest folders shown
const PATH_MAX = 64; // characters a shown path may take before its middle is cut

// The call being held, or null. One at a time: Bash calls in a turn run in order.
let held = null;

export function register(on) {
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    const risk = classify(String(e.command ?? ""));
    if (risk === null) {
      return next(e);
    }
    // One hold at a time. If another risky call is already held (a subagent's,
    // say), wait until it is answered. `held` is claimed with no await between
    // the check and the claim, so two waiting calls can't both get through.
    while (held !== null) {
      if (next.signal.aborted) {
        return { deny: "Blast Radius held this command and did not run it: the turn was interrupted. Do not retry it unless the user asks you to." };
      }
      await $.process.run(["sleep", POLL_SECONDS], { timeoutMs: 5000 });
    }
    const mine = { command: String(e.command), risk, report: null, decision: null };
    held = mine;

    let decision;
    let summary = risk.label;
    try {
      // Measure where the command will run: the session folder, moved by any
      // `cd dir &&` or `git -C dir` earlier in the same command line.
      const sessionCwd = await $.session.cwd();
      const cwd = risk.dir ? await resolveDir($, sessionCwd, risk.dir) : sessionCwd;
      mine.report = cwd === null
        ? { summary: `${risk.label} in ${risk.dir}`, lines: [], note: `Couldn't find the folder ${risk.dir}, so I couldn't measure what this would change.` }
        : await measure($, risk, cwd);
      summary = mine.report.summary;

      $.ui.invalidate("ui.render");
      $.ui.toast("Blast Radius is holding a command: answer above the prompt");

      const startedAt = await $.clock.now();
      while (mine.decision === null) {
        if (next.signal.aborted) {
          mine.decision = "interrupted";
          break;
        }
        if ((await $.clock.now()) - startedAt > HOLD_LIMIT_MS) {
          mine.decision = "timeout";
          break;
        }
        await $.process.run(["sleep", POLL_SECONDS], { timeoutMs: 5000 });
      }
    } catch {
      mine.decision = "error"; // anything unexpected refuses the command
    } finally {
      decision = mine.decision;
      if (held === mine) {
        held = null;
      }
      $.ui.invalidate("ui.render");
    }

    if (decision === "proceed") {
      $.ui.toast("Blast Radius: running it");
      return next(e);
    }
    const why = {
      cancel: "the user pressed Cancel",
      timeout: "no answer within 10 minutes",
      interrupted: "the turn was interrupted",
      error: "Blast Radius hit an error while holding it",
    }[decision] ?? "no answer was recorded";
    return {
      deny: `Blast Radius held this command and did not run it: ${why}. It would have: ${summary}. Do not retry it unless the user asks you to.`,
    };
  });

  // Drawn even while a survey holds the band: the held command blocks the turn.
  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    if (held === null || held.report === null) {
      return next(e);
    }
    return draw($.ui.resolve(e), held);
  });
}

// ---- What counts as risky -------------------------------------------------

// sudo options that take a value, so the value isn't read as the command.
const SUDO_VALUE_OPTIONS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]);
// Commands that only read, so a bare word "migrate" in them isn't a migration.
const READ_ONLY = new Set(["ls", "cat", "echo", "printf", "grep", "rg", "find", "less", "head", "tail", "cd", "git"]);

/** A folder a later `cd arg` moves to, given the folder so far (null = the session folder). */
function joinDir(dir, arg) {
  if (arg === undefined || arg === "~" || arg.startsWith("/") || arg.startsWith("~/")) {
    return arg ?? "~";
  }
  return dir ? `${dir}/${arg}` : arg;
}

/** The first risky segment of a shell command, or null. */
function classify(command) {
  let dir = null; // where a `cd` earlier on the line moved to; null means the session folder
  const scopes = []; // dir to restore when a ( subshell ) closes
  const pushed = []; // pushd stack, for popd
  for (const raw of command.split(/&&|\|\||;|\||\n/)) {
    const opens = (raw.match(/^\s*\(+/)?.[0].trim().length) ?? 0;
    // Trailing redirects and & don't hide a closing ) : `(cd sub && make) > log`.
    const tail = raw.replace(/(?:\s*(?:\d*>>?|&>>?|<)\s*\S+|\s*&)+\s*$/, "");
    const closes = (tail.match(/\)+\s*$/)?.[0].trim().length) ?? 0;
    for (let k = 0; k < opens; k += 1) {
      scopes.push(dir);
    }
    const risk = classifySegment(raw, dir, pushed);
    if (risk !== null && risk.cd === undefined) {
      return risk;
    }
    if (risk !== null) {
      dir = risk.cd; // a cd, pushd or popd moved the folder
    }
    for (let k = 0; k < closes && scopes.length > 0; k += 1) {
      dir = scopes.pop(); // a cd inside ( ... ) doesn't outlive it
    }
  }
  return null;
}

// Words that can come before the real command without changing what it does.
const PREFIXES = new Set(["command", "exec", "env", "nohup", "time", "then", "do", "else", "!"]);

/** One segment: a risk, { cd } for a folder change, or null. */
function classifySegment(segment, dir, pushed) {
  {
    const words = tokenize(segment.trim().replace(/^[({]+\s*/, "").replace(/\s*[)}]+$/, ""));
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      words.shift(); // leading VAR=value
    }
    if (words[0] === "sudo") {
      words.shift();
      while (words.length > 0 && words[0].startsWith("-")) {
        const option = words.shift();
        if (SUDO_VALUE_OPTIONS.has(option)) {
          words.shift();
        }
      }
    }
    while (words.length > 0 && (PREFIXES.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      words.shift();
    }
    if (words[0] === "nice") {
      words.shift();
      if (words[0] === "-n") {
        words.splice(0, 2);
      } else if (/^-\d+$/.test(words[0] ?? "")) {
        words.shift();
      }
    }
    const [first, ...args] = words;
    if (first === undefined) {
      return null;
    }
    const cmd = first.replace(/^\\/, ""); // \rm skips aliases; it's still rm
    if (cmd === "cd") {
      return { cd: args[0] === "-" ? "-" : joinDir(dir, args[0]) };
    }
    if (cmd === "pushd") {
      pushed.push(dir);
      return { cd: joinDir(dir, args[0]) };
    }
    if (cmd === "popd") {
      return { cd: pushed.length > 0 ? pushed.pop() : "-" };
    }
    if (cmd === "rm" || cmd.endsWith("/rm")) {
      const flags = args.filter((a) => a.startsWith("-"));
      const recursive = flags.some((f) => f === "--recursive" || (/^-[^-]/.test(f) && /[rR]/.test(f)));
      const force = flags.some((f) => f === "--force" || (/^-[^-]/.test(f) && f.includes("f")));
      if (recursive || force) {
        const targets = args.filter((a) => !a.startsWith("-") || a === "-");
        return { kind: "rm", label: `rm ${flags.join(" ")}`.trim(), targets, dir };
      }
    }
    if (cmd === "git") {
      // Git's own options come before the subcommand; -C moves where it runs.
      let gitDir = dir;
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        if (args[i] === "-C" && i + 1 < args.length) {
          gitDir = joinDir(gitDir, args[i + 1]);
          i += 2;
        } else if (args[i] === "-c" && i + 1 < args.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (sub === "reset" && rest.includes("--hard")) {
        return { kind: "git-reset", label: "git reset --hard", args: rest, dir: gitDir };
      }
      if (sub === "clean") {
        return { kind: "git-clean", label: "git clean", args: rest, dir: gitDir };
      }
      if (sub === "push" && rest.some((a) => a === "--force" || a === "-f" || a.startsWith("--force-with-lease") || /^\+/.test(a))) {
        return { kind: "git-push-force", label: "git push --force", args: rest, dir: gitDir };
      }
      const stagedOnly = sub === "restore" && rest.includes("--staged") && !rest.includes("--worktree") && !rest.includes("-W");
      if ((sub === "checkout" || sub === "restore") && rest.includes(".") && !stagedOnly) {
        return { kind: "git-checkout", label: `git ${sub} -- .`, args: rest, dir: gitDir };
      }
    }
    const joined = words.join(" ");
    if (/\balembic\s+upgrade\b/.test(joined)) {
      return { kind: "migrate", tool: "alembic", label: "alembic upgrade", dir };
    }
    if (/\bdb:migrate(?!:status\b)/.test(joined)) {
      return { kind: "migrate", tool: "rails", label: "db:migrate", dir };
    }
    if (/\bprisma\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "prisma", label: "prisma migrate", dir };
    }
    if (/\bmanage\.py\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "django", label: "manage.py migrate", dir };
    }
    if (!READ_ONLY.has(cmd) && args.includes("migrate")) {
      return { kind: "migrate", tool: "unknown", label: "migrate", dir };
    }
  }
  return null;
}

// Resolves a `cd` target to an absolute folder, or null if it doesn't exist.
// The target is passed as an argument, never as source.
const CD_SCRIPT = `unset CDPATH; d="$1"; case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/\${d#\\~/}";; esac; cd -- "$d" 2>/dev/null && pwd -P`;

async function resolveDir($, sessionCwd, dir) {
  if (dir === "-") {
    return null; // `cd -` depends on the shell's history
  }
  const run = await $.process.run(["bash", "-c", CD_SCRIPT, "blast-radius", dir], { cwd: sessionCwd, timeoutMs: 5000 });
  const out = run.stdout.trim();
  return run.exitCode === 0 && out !== "" ? out : null;
}

/** Splits one segment into words, honouring quotes. Good enough to read flags and paths. */
function tokenize(text) {
  const words = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    words.push(m[1] ?? m[2] ?? m[3]);
  }
  return words;
}

// ---- Measuring the blast radius -------------------------------------------

/** { summary, lines, note } for the pane. Never throws: a failed read is said, not hidden. */
async function measure($, risk, cwd) {
  try {
    if (risk.kind === "rm") {
      return await measureRm($, risk, cwd);
    }
    if (risk.kind === "migrate") {
      return await measureMigrations($, risk, cwd);
    }
    return await measureGit($, risk, cwd);
  } catch (error) {
    return { summary: `${risk.label} (could not measure it)`, lines: [], note: `Could not measure: ${String(error?.message ?? error).slice(0, 200)}` };
  }
}

// The paths are passed to bash as arguments, never as source, so nothing in
// them runs. compgen -G expands a glob without command substitution.
// Output, one record a line, tab-separated:
//   S files bytes found     the totals
//   H home                  $HOME, to show paths under it as ~
//   R d|f path              each matched path, absolute
//   B path                  the folder the breakdown lists (when it is one folder)
//   C count                 entries under that folder
//   T kb files path         the largest of those entries
//   F path                  a few of the files, absolute
const RM_SCRIPT = `
shopt -s nullglob dotglob
abs() {
  if [[ -d "$1" && ! -L "$1" ]]; then (cd -- "$1" 2>/dev/null && pwd -P); return; fi
  local d b; d=$(dirname -- "$1"); b=$(basename -- "$1")
  d=$(cd -- "$d" 2>/dev/null && pwd -P) || return 1
  if [[ "$d" == / ]]; then printf '/%s\\n' "$b"; else printf '%s/%s\\n' "$d" "$b"; fi
}
paths=()
for p in "$@"; do
  case "$p" in "~"|"~/"*) p="$HOME\${p#\\~}";; esac
  if [[ "$p" == *[*?[]* ]]; then
    while IFS= read -r m; do a=$(abs "$m") && paths+=("$a"); done < <(compgen -G "$p")
  elif [[ -e "$p" || -L "$p" ]]; then
    a=$(abs "$p") && paths+=("$a")
  fi
done
if (( \${#paths[@]} == 0 )); then echo "S 0 0 0"; exit 0; fi
files=$(find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | wc -l | tr -d ' ')
kb=$(du -skc "\${paths[@]}" 2>/dev/null | tail -n1 | cut -f1)
echo "S $files $(( \${kb:-0} * 1024 )) \${#paths[@]}"
printf 'H\\t%s\\n' "$HOME"
for p in "\${paths[@]}"; do
  if [[ -d "$p" && ! -L "$p" ]]; then printf 'R\\td\\t%s\\n' "$p"; else printf 'R\\tf\\t%s\\n' "$p"; fi
done
# The breakdown: one folder's entries, walking past folders that hold a single folder.
base="\${paths[0]}"
if (( \${#paths[@]} == 1 )) && [[ -d "$base" && ! -L "$base" ]]; then
  while :; do
    kids=("$base"/*)
    if (( \${#kids[@]} == 1 )) && [[ -d "\${kids[0]}" && ! -L "\${kids[0]}" ]]; then base="\${kids[0]}"; else break; fi
  done
  items=("$base"/*)
  printf 'B\\t%s\\n' "$base"
else
  items=("\${paths[@]}")
fi
printf 'C\\t%s\\n' "\${#items[@]}"
if (( \${#items[@]} > 1 && \${#items[@]} <= 300 )); then
  for it in "\${items[@]}"; do
    k=$(du -sk "$it" 2>/dev/null | cut -f1)
    n=$(find "$it" \\( -type f -o -type l \\) 2>/dev/null | wc -l | tr -d ' ')
    printf 'T\\t%s\\t%s\\t%s\\n' "\${k:-0}" "$n" "$it"
  done | sort -t "$(printf '\\t')" -k2,2nr | head -n ${TOP_MAX}
fi
find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | head -n ${LIST_MAX} | sed 's/^/F\\t/'
`;

async function measureRm($, risk, cwd) {
  if (risk.targets.length === 0) {
    return { summary: "rm with no paths", lines: [], note: "No paths to expand." };
  }
  const run = await $.process.run(["bash", "-c", RM_SCRIPT, "blast-radius", ...risk.targets], { cwd, timeoutMs: 20000 });
  const out = run.stdout.split("\n").filter((l) => l !== "");
  const [files, bytes, found] = (out.find((l) => l.startsWith("S ")) ?? "S 0 0 0").split(" ").slice(1).map(Number);
  if (!found) {
    return { summary: `delete nothing: no file matches ${risk.targets.join(" ")}`, lines: [], note: "The paths don't exist, so rm has nothing to remove." };
  }
  const fields = (tag) => out.filter((l) => l.startsWith(`${tag}\t`)).map((l) => l.split("\t").slice(1));
  const home = fields("H")[0]?.[0] ?? "";
  const matched = fields("R").map(([type, path]) => ({ type, path }));
  const root = commonRoot(matched);
  const rel = (path) => relativeTo(root, path);
  const count = Number(fields("C")[0]?.[0] ?? 0);
  const base = fields("B")[0]?.[0] ?? root;
  const top = fields("T")
    .map(([kb, n, path]) => ({ label: relativeTo(base, path) || basename(path), bytes: Number(kb) * 1024, files: Number(n) }))
    .sort((a, b) => b.bytes - a.bytes);
  const sample = fields("F").map(([path]) => rel(path) || basename(path));
  const what = files
    ? `delete ${commas(files)} ${files === 1 ? "file" : "files"} · ${size(bytes)}`
    : `delete ${found} empty ${found === 1 ? "folder" : "folders"}`;
  return {
    summary: what,
    root: tilde(home, root),
    matched: found,
    top,
    topIn: rel(base),
    topMore: top.length > 0 ? Math.max(0, count - top.length) : 0,
    files: sample,
    more: Math.max(0, files - sample.length),
    lines: [],
    note: matched.length > 1 ? `${found} paths match ${risk.targets.join(" ")}` : null,
  };
}

/** The folder every matched path sits in: a lone folder is its own root. */
function commonRoot(matched) {
  if (matched.length === 0) {
    return "/";
  }
  const split = matched.map((m) => m.path.split("/").filter((s) => s !== ""));
  let common = split[0];
  for (const segs of split.slice(1)) {
    let i = 0;
    while (i < common.length && i < segs.length && common[i] === segs[i]) {
      i += 1;
    }
    common = common.slice(0, i);
  }
  const lone = matched.length === 1 && matched[0].type !== "d";
  if (lone || (matched.length > 1 && matched.some((m) => m.type !== "d" && m.path === `/${common.join("/")}`))) {
    common = common.slice(0, -1);
  }
  return `/${common.join("/")}`;
}

function relativeTo(root, path) {
  if (path === root) {
    return "";
  }
  const prefix = root === "/" ? "/" : `${root}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function basename(path) {
  return path.split("/").filter((s) => s !== "").pop() ?? path;
}

function tilde(home, path) {
  if (home && (path === home || path.startsWith(`${home}/`))) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

/** Cuts a long path in its middle, keeping its first folder and its file name. */
function shorten(path, max = PATH_MAX) {
  if (path.length <= max) {
    return path;
  }
  const segs = path.split("/");
  const last = segs[segs.length - 1];
  if (segs.length >= 3) {
    const head = segs[0] === "" ? `/${segs[1]}` : segs[0];
    let tail = last;
    for (let i = segs.length - 2; i > (segs[0] === "" ? 1 : 0); i -= 1) {
      const next = `${segs[i]}/${tail}`;
      if (head.length + 3 + next.length > max) {
        break;
      }
      tail = next;
    }
    const cut = `${head}/…/${tail}`;
    if (cut.length <= max) {
      return cut;
    }
  }
  return `…${path.slice(path.length - max + 1)}`;
}

function commas(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

async function measureGit($, risk, cwd) {
  if (risk.kind === "git-push-force") {
    return await measurePush($, risk, cwd);
  }
  if (risk.kind === "git-clean") {
    const flags = [];
    const paths = [];
    for (let i = 0; i < risk.args.length; i += 1) {
      const a = risk.args[i];
      if (a === "--") {
        paths.push(...risk.args.slice(i + 1));
        break;
      }
      if (a === "-e" || a === "--exclude") {
        flags.push(a, risk.args[i + 1] ?? "");
        i += 1;
      } else if (a.startsWith("--exclude=") || /^-e./.test(a)) {
        flags.push(a);
      } else if (/^-[a-zA-Z]+$/.test(a)) {
        const kept = a.replace(/[finq]/g, ""); // -n is added below; -f, -i and -q would change the dry run
        if (kept !== "-") {
          flags.push(kept);
        }
      } else if (!a.startsWith("-")) {
        paths.push(a);
      }
    }
    const run = await $.process.run(["git", "clean", "-n", ...flags, "--", ...paths], { cwd, timeoutMs: 15000 });
    if (run.exitCode !== 0) {
      return { summary: "git clean (could not dry-run it)", lines: [], note: run.stderr.trim().slice(0, 200) };
    }
    const gone = run.stdout.split("\n").filter((l) => l.startsWith("Would remove ")).map((l) => l.slice(13));
    return {
      summary: gone.length === 0 ? "remove nothing: no untracked files match" : `remove ${gone.length} untracked ${gone.length === 1 ? "path" : "paths"}`,
      lines: gone.slice(0, LIST_MAX),
      pathList: "plain",
      more: Math.max(0, gone.length - LIST_MAX),
      note: "From git clean -n. Untracked files are not in git, so they can't be recovered.",
    };
  }
  const status = await $.process.run(["git", "status", "--porcelain"], { cwd, timeoutMs: 15000 });
  if (status.exitCode !== 0) {
    return { summary: `${risk.label} (not a git repo here?)`, lines: [], note: status.stderr.trim().slice(0, 200) };
  }
  const rows = status.stdout.split("\n").filter((l) => l.length > 3 && !l.startsWith("??"));
  // reset --hard drops staged and unstaged changes; checkout -- . drops unstaged ones.
  const lost = risk.kind === "git-reset" ? rows : rows.filter((l) => l[1] !== " ");
  const stat = await $.process.run(["git", "diff", "--shortstat", risk.kind === "git-reset" ? "HEAD" : "--"], { cwd, timeoutMs: 15000 });
  return {
    summary: lost.length === 0 ? "discard nothing: no uncommitted changes" : `discard uncommitted changes in ${lost.length} ${lost.length === 1 ? "file" : "files"}`,
    lines: lost.slice(0, LIST_MAX).map((l) => `${l.slice(0, 2)} ${l.slice(3)}`),
    pathList: "status",
    more: Math.max(0, lost.length - LIST_MAX),
    note: stat.stdout.trim() !== "" ? `${stat.stdout.trim()}. Uncommitted changes can't be recovered.` : "From git status --porcelain.",
  };
}

async function measurePush($, risk, cwd) {
  const positional = risk.args.filter((a) => !a.startsWith("-"));
  const remote = positional[0] ?? "origin";
  // A refspec is src:dst. With no colon, the local branch of the same name is pushed.
  const spec = (positional[1] ?? "").replace(/^\+/, "");
  let [source, branch] = spec.includes(":") ? spec.split(":") : [spec, spec];
  branch = (branch ?? "").replace(/^refs\/heads\//, "");
  if (!branch) {
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  } else if (branch === "HEAD") {
    // `git push origin HEAD` pushes the current branch to its namesake.
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  }
  source = source || "HEAD";
  const ref = `${remote}/${branch}`;
  const known = await $.process.run(["git", "rev-parse", "--verify", "--quiet", ref], { cwd, timeoutMs: 10000 });
  if (known.exitCode !== 0) {
    return { summary: `force-push to ${ref}`, lines: [], note: `No local copy of ${ref}, so I can't tell which commits the push would drop. Run git fetch first.` };
  }
  const log = await $.process.run(["git", "log", "--oneline", "--no-decorate", `${source}..${ref}`], { cwd, timeoutMs: 15000 });
  const dropped = log.stdout.split("\n").filter((l) => l !== "");
  return {
    summary: dropped.length === 0 ? `force-push to ${ref}: drops no commits` : `force-push to ${ref}: drops ${dropped.length} ${dropped.length === 1 ? "commit" : "commits"}`,
    lines: dropped.slice(0, LIST_MAX),
    more: Math.max(0, dropped.length - LIST_MAX),
    note: `Commits on ${ref} that ${source} doesn't have, as of the last fetch.`,
  };
}

const MIGRATION_LISTERS = {
  django: { argv: ["python3", "manage.py", "showmigrations", "--plan"], pending: (l) => l.startsWith("[ ]"), strip: (l) => l.slice(4) },
  alembic: { argv: ["alembic", "history", "-r", "current:head"], pending: (l) => l.includes("->"), strip: (l) => l },
  rails: { argv: ["bin/rails", "db:migrate:status"], pending: (l) => /^\s*down\b/.test(l), strip: (l) => l.trim() },
  prisma: { argv: ["npx", "--no-install", "prisma", "migrate", "status"], pending: (l) => /^\s{2}\S/.test(l), strip: (l) => l.trim() },
};

async function measureMigrations($, risk, cwd) {
  const lister = MIGRATION_LISTERS[risk.tool];
  if (lister === undefined) {
    return { summary: "run migrations", lines: [], note: "I can't list the pending migrations for this tool, so the list is not shown." };
  }
  let run;
  try {
    run = await $.process.run(lister.argv, { cwd, timeoutMs: 20000 });
  } catch (error) {
    run = { exitCode: -1, stdout: "", stderr: String(error?.message ?? error) };
  }
  if (run.exitCode !== 0) {
    return { summary: `run ${risk.label}`, lines: [], note: `Couldn't list pending migrations (${lister.argv.join(" ")} failed).` };
  }
  const pending = run.stdout.split("\n").filter(lister.pending).map(lister.strip);
  return {
    summary: pending.length === 0 ? `run ${risk.label}: nothing pending` : `apply ${pending.length} pending ${pending.length === 1 ? "migration" : "migrations"}`,
    lines: pending.slice(0, LIST_MAX),
    more: Math.max(0, pending.length - LIST_MAX),
    note: `From ${lister.argv.join(" ")}.`,
  };
}

function size(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${bytes || 0} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

// ---- Drawing --------------------------------------------------------------

/** One path: the folders dim, the file name bright. */
function pathText(t, key, path, bullet) {
  const { Text } = t;
  const shown = shorten(path);
  const cut = shown.lastIndexOf("/", shown.length - 2);
  const dir = cut >= 0 ? shown.slice(0, cut + 1) : "";
  const name = cut >= 0 ? shown.slice(cut + 1) : shown;
  return Text({
    key,
    wrap: "truncate-end",
    children: [
      Text({ key: "b", dimColor: true, children: `  ${bullet} ` }),
      Text({ key: "d", dimColor: true, children: dir }),
      Text({ key: "n", children: name }),
    ],
  });
}

function heading(t, key, text) {
  return t.Text({ key, bold: true, dimColor: true, children: text });
}

function pathSection(t, report) {
  const { Box, Text } = t;
  const rows = [];
  if (report.root) {
    rows.push(
      Text({
        key: "root",
        wrap: "truncate-end",
        children: [Text({ key: "i", children: "📁 " }), Text({ key: "p", bold: true, color: "cyan", children: shorten(report.root, PATH_MAX + 8) })],
      }),
    );
  }
  if (report.top && report.top.length > 0) {
    rows.push(Box({ key: "top-gap", height: 1 }));
    rows.push(heading(t, "top-h", report.topIn ? `LARGEST IN ${shorten(report.topIn, 40)}/` : "LARGEST INSIDE"));
    report.top.forEach((item, i) => {
      rows.push(
        Box({
          key: `top${i}`,
          flexDirection: "row",
          justifyContent: "space-between",
          gap: 2,
          children: [
            Box({ key: "l", flexShrink: 1, children: [pathText(t, "p", item.label, "▸")] }),
            Text({
              key: "r",
              wrap: "truncate-end",
              children: [
                Text({ key: "s", color: "yellow", children: size(item.bytes) }),
                Text({ key: "f", dimColor: true, children: `  ${commas(item.files)} ${item.files === 1 ? "file" : "files"}` }),
              ],
            }),
          ],
        }),
      );
    });
    if (report.topMore) {
      rows.push(Text({ key: "top-more", dimColor: true, children: `    + ${commas(report.topMore)} more ${report.topMore === 1 ? "entry" : "entries"}` }));
    }
  }
  if (report.files && report.files.length > 0) {
    rows.push(Box({ key: "files-gap", height: 1 }));
    rows.push(heading(t, "files-h", "SAMPLE FILES"));
    report.files.forEach((file, i) => {
      const lastRow = i === report.files.length - 1 && !report.more;
      rows.push(pathText(t, `f${i}`, file, lastRow ? "└" : "├"));
    });
    if (report.more) {
      rows.push(Text({ key: "more", dimColor: true, children: `  └ + ${commas(report.more)} more ${report.more === 1 ? "file" : "files"}` }));
    }
  }
  return rows;
}

function lineSection(t, report) {
  const { Text } = t;
  const rows = report.lines.map((line, i) => {
    if (report.pathList === "plain") {
      return pathText(t, `l${i}`, line, "•");
    }
    if (report.pathList === "status") {
      return Text({
        key: `l${i}`,
        wrap: "truncate-end",
        children: [Text({ key: "c", color: "yellow", children: `  ${line.slice(0, 2)} ` }), pathText(t, "p", line.slice(3), "")],
      });
    }
    return Text({ key: `l${i}`, wrap: "truncate-end", children: `  • ${line}` });
  });
  if (report.more) {
    rows.push(Text({ key: "more", dimColor: true, children: `  + ${commas(report.more)} more` }));
  }
  return rows;
}

function draw(t, state) {
  const { Box, Text, Button } = t;
  const { report } = state;
  const body = report.root || report.top || report.files ? pathSection(t, report) : lineSection(t, report);
  // The buttons answer the call this card was drawn for, never whichever one is held now.
  const decide = (choice) => () => {
    if (state.decision === null) {
      state.decision = choice;
    }
  };
  return Box({
    flexDirection: "column",
    borderStyle: "round",
    borderColor: "yellow",
    paddingX: 1,
    children: [
      Box({
        key: "title",
        flexDirection: "row",
        justifyContent: "space-between",
        children: [
          Text({ key: "t", bold: true, color: "yellow", children: "⚠ Blast Radius" }),
          Text({ key: "k", dimColor: true, children: state.risk.label }),
        ],
      }),
      Text({
        key: "cmd",
        wrap: "truncate-end",
        children: [Text({ key: "p", dimColor: true, children: "$ " }), Text({ key: "c", bold: true, children: state.command })],
      }),
      Text({ key: "sum", children: [Text({ key: "x", color: "red", children: "✗ Would " }), Text({ key: "s", color: "red", bold: true, children: report.summary })] }),
      body.length > 0 ? Box({ key: "body", flexDirection: "column", marginTop: 1, children: body }) : null,
      report.note ? Text({ key: "note", dimColor: true, italic: true, children: report.note, wrap: "wrap" }) : null,
      Box({
        key: "buttons",
        marginTop: 1,
        gap: 2,
        alignItems: "center",
        children: [
          Button({ key: "proceed", label: "Proceed", hotkey: "1", plain: true, onPress: decide("proceed") }),
          Button({ key: "cancel", label: "Cancel", hotkey: "2", plain: true, autoFocus: true, onPress: decide("cancel") }),
          Text({ key: "hint", dimColor: true, children: "Claude is waiting on your answer" }),
        ],
      }),
    ],
  });
}
