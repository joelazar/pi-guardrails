import { isAbsolute, resolve } from "node:path";
import { parse } from "@aliou/sh";
import { expandHomePath, maybePathLike } from "../../src/core/paths";
import {
  classifyCommandArgs,
  isFdDuplicationRedirect,
  isHeredocRedirect,
  wordHasExpansion,
  wordToString,
} from "../../src/core/shell";
import { type ExecFn, expandGlob, hasGlobChars } from "../../src/shared/glob";
import {
  type CommandDir,
  walkCommandsWithDir,
} from "../../src/shared/paths/cd-tracking";
import type { CompiledPolicy } from "./rules";
import { candidateTargetForms, normalizeTarget } from "./rules";

/** A path extracted from a tool invocation, ready for policy matching. */
export interface ExtractedTarget {
  path: string;
  /**
   * Whether the real path is unknown: it contains an unexpanded shell
   * expansion (e.g. `$VAR`, `$(...)`), or it is relative to a directory an
   * earlier `cd` moved to untrackably. The file can be neither normalized
   * away nor proven non-existent.
   */
  unresolved: boolean;
}

/** Maximum nesting depth for recursive shell `-c` parsing. */
const MAX_SHELL_DEPTH = 3;

// Policies follow `cd` lexically: a protected directory need not exist on
// this machine for the guardrail to apply to it.
const assumeExists = () => true;

async function expandCandidate(
  candidate: string,
  dir: string,
  exec?: ExecFn,
): Promise<string[]> {
  if (!hasGlobChars(candidate)) return [candidate];
  const matches = await expandGlob(candidate, { cwd: dir, exec });
  return matches.length > 0 ? matches : [candidate];
}

function isAnchored(candidate: string): boolean {
  return (
    candidate === "~" ||
    candidate.startsWith("~/") ||
    isAbsolute(expandHomePath(candidate))
  );
}

export async function extractTargets(
  event: { toolName: string; input: Record<string, unknown> },
  cwd: string,
  policies: CompiledPolicy[],
  exec?: ExecFn,
): Promise<ExtractedTarget[]> {
  if (
    ["read", "write", "edit", "grep", "find", "ls"].includes(event.toolName)
  ) {
    const target = String(
      event.input.file_path ?? event.input.path ?? "",
    ).trim();
    return target ? [{ path: target, unresolved: false }] : [];
  }

  if (event.toolName !== "bash") return [];
  const command = String(event.input.command ?? "");
  const targets = new Map<string, boolean>();
  const record = (path: string, unresolved: boolean) => {
    const forms = unresolved
      ? [normalizeTarget(path, cwd)]
      : candidateTargetForms(path, cwd);
    if (
      policies.some((policy) =>
        policy.patterns.some((pattern) =>
          forms.some((form) => pattern.test(form)),
        ),
      )
    ) {
      // If the same path surfaces both resolved and unresolved, treat it as
      // unresolved — the safe direction for a guardrail.
      targets.set(path, targets.get(path) || unresolved);
    }
  };
  const maybeAdd = async (
    candidate: string,
    dir: CommandDir,
    expands: boolean,
  ) => {
    if (!candidate || candidate.startsWith("-")) return;
    // A relative token whose base directory or own value is unknown cannot
    // be resolved; keep it as written and let policies match it unresolved.
    if (
      !isAnchored(candidate) &&
      (dir === undefined || (expands && dir !== cwd))
    ) {
      record(candidate, true);
      return;
    }
    const base = dir ?? cwd;
    for (const file of await expandCandidate(candidate, base, exec)) {
      // Keep the token as written when it is already relative to the session
      // cwd, so block messages show what the agent typed.
      const path =
        base === cwd || isAnchored(file) ? file : resolve(base, file);
      record(path, expands);
    }
  };

  const collect = (
    source: string,
    startDir: CommandDir,
    depth: number,
    pending: Promise<void>[],
  ) => {
    const { ast } = parse(source);
    walkCommandsWithDir(
      ast,
      startDir,
      (cmd, redirects, dir) => {
        const words = cmd?.words ?? [];
        const commandName = words[0] ? wordToString(words[0]) : "";
        if (commandName) {
          const argWords = words.slice(1);
          const args = argWords.map(wordToString);
          const expanded = new Set(
            argWords.filter(wordHasExpansion).map(wordToString),
          );
          // `find` expressions can run commands (`-exec cat .env`), so every
          // token stays a candidate instead of only the search roots.
          const classified = /(^|\/)g?find$/.test(commandName)
            ? args.map((token) => ({ token, recurseShell: false }))
            : classifyCommandArgs(commandName, args);
          for (const arg of classified) {
            if (arg.recurseShell) {
              if (depth >= MAX_SHELL_DEPTH) {
                pending.push(maybeAdd(arg.token, dir, true));
                continue;
              }
              try {
                collect(arg.token, dir, depth + 1, pending);
              } catch {
                pending.push(maybeAdd(arg.token, dir, true));
              }
              continue;
            }
            pending.push(maybeAdd(arg.token, dir, expanded.has(arg.token)));
          }
        }
        for (const redir of redirects ?? []) {
          // Fd duplications (`2>&1`) have no filesystem target.
          if (isFdDuplicationRedirect(redir)) continue;
          // Heredoc delimiters and here-strings are text, not file targets.
          if (isHeredocRedirect(redir)) continue;
          pending.push(
            maybeAdd(
              wordToString(redir.target),
              dir,
              wordHasExpansion(redir.target),
            ),
          );
        }
        return false;
      },
      assumeExists,
    );
  };

  try {
    const pending: Promise<void>[] = [];
    collect(command, cwd, 0, pending);
    await Promise.all(pending);
  } catch {
    const tokenRegex = /"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s"'`<>|;&]+)/g;
    for (const match of command.matchAll(tokenRegex)) {
      const token = match[1] ?? match[2] ?? match[3] ?? match[4] ?? "";
      if (maybePathLike(token)) await maybeAdd(token, cwd, false);
    }
  }

  return [...targets.entries()].map(([path, unresolved]) => ({
    path,
    unresolved,
  }));
}
