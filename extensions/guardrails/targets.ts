import { isAbsolute, resolve } from "node:path";
import { parse } from "@aliou/sh";
import { expandHomePath, maybePathLike } from "../../src/core/paths";
import {
  isFdDuplicationRedirect,
  isHeredocRedirect,
  takesNoFileOperands,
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

  const collect = (source: string, pending: Promise<void>[]) => {
    const { ast } = parse(source);
    walkCommandsWithDir(
      ast,
      cwd,
      (cmd, redirects, dir) => {
        const words = cmd?.words ?? [];
        // Commands with no file operands (`echo`, `printf`, `tr` — a set closed
        // by their POSIX grammars) take their argv as pure text: a protected
        // file name passed as data, e.g. `printf '%s\n' '.env'`, is not file
        // access. Redirects on the same command still surface below.
        const commandName = words[0] ? wordToString(words[0]) : "";
        if (!takesNoFileOperands(commandName)) {
          for (const word of words.slice(1)) {
            pending.push(
              maybeAdd(wordToString(word), dir, wordHasExpansion(word)),
            );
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
    collect(command, pending);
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
