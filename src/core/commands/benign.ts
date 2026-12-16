import type { Program, Redirect, SimpleCommand } from "@aliou/sh";
import { walkCommands, wordToString } from "../shell/ast";

/**
 * Narrow carve-outs that keep the permission gate from prompting on commands
 * that only look dangerous: recursive deletes confined to scratch locations,
 * and heredoc bodies that are written to a file as data.
 */

// =============================================================================
// Scratch-only recursive deletes
// =============================================================================

const SCRATCH_PREFIX =
  /^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\$TMPDIR\/|\$\{TMPDIR\}\/)/;
const PARENT_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/;
const GLOB_ONLY_SEGMENT = /^[*?[\]]*(?:\/|$)/;
const VARIABLE_TARGET = /^\$(?:(\w+)|\{(\w+)(?::?\?[^}]*)?\})(\/.*)?$/;

/**
 * Variables assigned only from `$(mktemp ...)` in this command, never from a
 * loop, `read`, or a second assignment.
 */
export function mktempVariables(command: string): Set<string> {
  const names = new Set<string>();
  for (const match of command.matchAll(
    /(?:^|[\s;&|(])(\w+)=\$\(\s*mktemp\b[^)]*\)/g,
  )) {
    if (match[1]) names.add(match[1]);
  }
  for (const name of names) {
    const assigned =
      command.match(new RegExp(`(?:^|[\\s;&|(])${name}=`, "g"))?.length ?? 0;
    const fromMktemp =
      command.match(
        new RegExp(`(?:^|[\\s;&|(])${name}=\\$\\(\\s*mktemp\\b`, "g"),
      )?.length ?? 0;
    const rebound = new RegExp(
      `\\b(?:for|select|read|mapfile|readarray|getopts)\\b[^;&|\\n]*\\b${name}\\b`,
    ).test(command);
    if (assigned !== fromMktemp || rebound) names.delete(name);
  }
  return names;
}

function isScratchTarget(target: string, scratchVars: Set<string>): boolean {
  if (PARENT_SEGMENT.test(target)) return false;
  const prefix = target.match(SCRATCH_PREFIX);
  if (prefix) {
    // `/tmp/*` sweeps other programs' files; `/tmp/name*` stays targeted.
    const rest = target.slice(prefix[0].length);
    return rest.length > 0 && !GLOB_ONLY_SEGMENT.test(rest);
  }
  const variable = target.match(VARIABLE_TARGET);
  const name = variable?.[1] ?? variable?.[2];
  return name !== undefined && scratchVars.has(name);
}

/**
 * True for a direct `rm` whose every target is a named scratch path
 * (/tmp, /private/tmp, /var/folders, $TMPDIR) or a mktemp variable.
 * Wrapped forms (`xargs rm`, `sudo rm`, `find -exec rm`) are not covered:
 * their targets are not all visible here.
 */
export function isScratchOnlyRemove(
  words: readonly string[],
  scratchVars: Set<string>,
): boolean {
  if (words[0] !== "rm" && words[0] !== "/bin/rm") return false;
  const targets: string[] = [];
  let optionsDone = false;
  for (const word of words.slice(1)) {
    if (!optionsDone && word === "--") {
      optionsDone = true;
    } else if (!optionsDone && word.startsWith("-")) {
      // option
    } else {
      targets.push(word);
    }
  }
  return (
    targets.length > 0 &&
    targets.every((target) => isScratchTarget(target, scratchVars))
  );
}

// =============================================================================
// Heredoc bodies written to a file
// =============================================================================

const RUNNERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "source",
  ".",
  "chmod",
  "node",
  "bun",
  "deno",
  "tsx",
  "npx",
  "python",
  "python3",
  "perl",
  "ruby",
  "osascript",
]);

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function refersTo(word: string, target: string): boolean {
  if (word === target) return true;
  const name = basename(target);
  return (
    name.length > 0 &&
    (word === name || word === `./${name}` || word.endsWith(`/${name}`))
  );
}

/**
 * Remove the bodies of `cat > file <<EOF` heredocs from a command, so regex
 * patterns match the commands that run rather than file contents. A body is
 * kept when the same command runs or chmods the written file.
 */
export function stripDataHeredocs(command: string, ast: Program): string {
  const writes: { start: number; end: number; target: string }[] = [];
  const commands: string[][] = [];

  walkCommands(
    ast,
    (cmd: SimpleCommand | undefined, redirects?: Redirect[]) => {
      if (!cmd) return false;
      const words = (cmd.words ?? []).map(wordToString);
      commands.push(words);
      if (words[0] !== "cat" || words.length > 1) return false;
      const all = [...(cmd.redirects ?? []), ...(redirects ?? [])];
      const file = all.find((r) => r.op === ">" || r.op === ">>");
      const heredoc = all.find(
        (r) => (r.op === "<<" || r.op === "<<-") && r.heredoc,
      )?.heredoc;
      const start = heredoc?.pos?.offset;
      const end = heredoc?.end?.offset;
      if (!file || start === undefined || end === undefined) return false;
      writes.push({ start, end, target: wordToString(file.target) });
      return false;
    },
    { includeSubstitutions: true },
  );

  const data = writes.filter(
    ({ target }) =>
      !commands.some(
        (words) =>
          (words[0] !== undefined && refersTo(words[0], target)) ||
          (RUNNERS.has(basename(words[0] ?? "")) &&
            words.slice(1).some((word) => refersTo(word, target))),
      ),
  );
  if (data.length === 0) return command;

  let result = command;
  for (const { start, end } of data.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}
