import { isAbsolute, resolve } from "node:path";
import type { Program, Statement, Word } from "@aliou/sh";
import { expandHomePath } from "../../core/paths/path";
import {
  type CommandCallback,
  walkCommands,
  wordHasExpansion,
  wordToString,
} from "../../core/shell/ast";
import { hasGlobChars } from "../glob";

/**
 * Directory a command runs in. `undefined` means a `cd` moved somewhere that
 * cannot be determined statically (`cd "$DIR"`, `cd -`, a missing directory).
 */
export type CommandDir = string | undefined;

export type CommandInDirCallback = (
  cmd: Parameters<CommandCallback>[0],
  redirects: Parameters<CommandCallback>[1],
  dir: CommandDir,
) => boolean | undefined;

const CD_FLAGS = new Set(["-L", "-P", "-e", "-@"]);

function cdOperands(args: Word[]): Word[] | undefined {
  const first = args.findIndex((word) => !CD_FLAGS.has(wordToString(word)));
  if (first === -1) return [];
  const text = wordToString(args[first]);
  if (text === "--") return args.slice(first + 1);
  if (/^-./.test(text)) return undefined;
  return args.slice(first);
}

function cdTarget(
  word: Word,
  dir: CommandDir,
  pathExists: (path: string) => boolean,
): CommandDir {
  const text = wordToString(word);
  if (text === "-" || wordHasExpansion(word) || hasGlobChars(text)) {
    return undefined;
  }
  const expanded = expandHomePath(text);
  if (dir === undefined && !isAbsolute(expanded)) return undefined;
  const target = resolve(dir ?? "/", expanded);
  return pathExists(target) ? target : undefined;
}

function nextCdDir(
  args: Word[],
  dir: CommandDir,
  pathExists: (path: string) => boolean,
): CommandDir {
  const operands = cdOperands(args);
  if (operands === undefined) return undefined;
  if (operands.length === 0) return expandHomePath("~");
  // `cd a b` fails without changing directory.
  if (operands.length > 1) return dir;
  return cdTarget(operands[0], dir, pathExists);
}

function flattenAndChains(stmts: Statement[]): Statement[] {
  const out: Statement[] = [];
  const visit = (stmt: Statement): void => {
    if (stmt.command.type === "Logical" && stmt.command.op === "and") {
      visit(stmt.command.left);
      visit(stmt.command.right);
      return;
    }
    out.push(stmt);
  };
  for (const stmt of stmts) visit(stmt);
  return out;
}

function isExit(stmt: Statement): boolean {
  const cmd = stmt.command;
  if (cmd.type !== "SimpleCommand" || stmt.background || stmt.negated) {
    return false;
  }
  const name = cmd.words?.[0];
  return name !== undefined && ["exit", "return"].includes(wordToString(name));
}

/**
 * Directory after `cd x || fallback`: `x` when the fallback leaves the shell,
 * otherwise unknown unless the cd cannot move.
 */
function orCdDir(
  stmt: Statement,
  dir: CommandDir,
  pathExists: (path: string) => boolean,
): CommandDir | null {
  const cmd = stmt.command;
  if (cmd.type !== "Logical" || cmd.op !== "or" || stmt.background) {
    return null;
  }
  const cd = cdWords(cmd.left);
  if (!cd) return null;
  const next = nextCdDir(cd, dir, pathExists);
  return isExit(cmd.right) || next === dir ? next : undefined;
}

function cdWords(stmt: Statement): Word[] | undefined {
  if (stmt.background || stmt.negated) return undefined;
  const cmd = stmt.command;
  if (cmd.type !== "SimpleCommand") return undefined;
  const words = cmd.words ?? [];
  const first = words[0];
  return first !== undefined && wordToString(first) === "cd"
    ? words.slice(1)
    : undefined;
}

/**
 * Walk every command like `walkCommands` (substitutions included), passing the
 * directory each one runs in. Top-level `&&` chains and statement sequences
 * carry `cd` forward; subshells and background statements do not leak it.
 */
export function walkCommandsWithDir(
  ast: Program,
  startDir: CommandDir,
  onCommand: CommandInDirCallback,
  pathExists: (path: string) => boolean,
): void {
  let dir = startDir;
  const visit: CommandCallback = (cmd, redirects) =>
    onCommand(cmd, redirects, dir);

  const walkSequence = (stmts: Statement[]): void => {
    for (const stmt of flattenAndChains(stmts)) {
      const cmd = stmt.command;
      if (cmd.type === "Subshell" || cmd.type === "Block") {
        walkCommands(
          { ...ast, body: [{ ...stmt, command: { ...cmd, body: [] } }] },
          visit,
          { includeSubstitutions: true },
        );
        const outer = dir;
        walkSequence(cmd.body);
        if (cmd.type === "Subshell" || stmt.background) dir = outer;
        continue;
      }

      walkCommands({ ...ast, body: [stmt] }, visit, {
        includeSubstitutions: true,
      });

      const cd = cdWords(stmt);
      if (cd) {
        dir = nextCdDir(cd, dir, pathExists);
        continue;
      }
      const orDir = orCdDir(stmt, dir, pathExists);
      if (orDir !== null) dir = orDir;
    }
  };

  walkSequence(ast.body);
}
