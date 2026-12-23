import {
  bool,
  type CmdCtx,
  type Command,
  defineCommand,
  str,
} from "../command.ts";
import type { CloudCmdDeps } from "./project.ts";
import type { ICloudClient } from "../clients/cloud.ts";
import { CliError, httpError } from "../errors.ts";
import { emit } from "../envelope.ts";
import { KINDS, type KindSpec, kindByAlias, kindsWith } from "../kinds.ts";
import { readLinkFile } from "../config.ts";
import { resolveResourceTarget } from "../resolve/target.ts";
import {
  envDigest,
  envStateKey,
  forgetEnvDigest,
  recordEnvDigest,
} from "../env-state.ts";
import { printResult } from "../ui/output.ts";
import { confirm } from "../ui/prompt.ts";

export function envKeysOf(body: unknown): string[] {
  const b = (body ?? {}) as {
    details?: { variables?: Record<string, unknown> };
    variables?: Record<string, unknown>;
  };
  const vars = b.details?.variables ?? b.variables ?? {};
  return Object.keys(vars).sort();
}

export function prunedKeysOf(body: unknown): string[] {
  const b = (body ?? {}) as {
    details?: { pruned?: unknown };
    pruned?: unknown;
  };
  const pruned = b.details?.pruned ?? b.pruned;
  return Array.isArray(pruned) ? pruned.map(String) : [];
}

const SET_USAGE = `Usage: pbc env set KEY=VALUE [KEY=VALUE...] --target ${
  kindsWith("env").map((k) => k.noun).join("|")
} --name <n>`;

export function parseAssignments(args: string[]): Record<string, string> {
  if (args.length === 0) throw new CliError(SET_USAGE, { code: "USAGE" });
  const vars: Record<string, string> = {};
  for (const pair of args) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      throw new CliError(`"${pair}" is not KEY=VALUE. ${SET_USAGE}`, {
        code: "USAGE",
      });
    }
    vars[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return vars;
}

function wasExisting(body: unknown): boolean {
  const b = (body ?? {}) as {
    details?: { was_existing?: unknown };
    was_existing?: unknown;
  };
  return (b.details?.was_existing ?? b.was_existing) !== false;
}

function notSet(key: string, noun: string): CliError {
  return new CliError(`${key} is not set on this ${noun}.`, {
    code: "NOT_FOUND",
  });
}

const DOUBLE_QUOTE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  "\\": "\\",
  '"': '"',
  "'": "'",
};

function unescapeDoubleQuoted(value: string): string {
  return value.replace(
    /\\([nrt\\"'])/g,
    (_, char: string) => DOUBLE_QUOTE_ESCAPES[char],
  );
}

function closingQuoteIndex(value: string, quote: string): number {
  for (let i = 0; i < value.length; i++) {
    if (quote === '"' && value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] === quote) return i;
  }
  return -1;
}

function readQuotedValue(
  valueText: string,
  lines: string[],
  startIndex: number,
  quote: string,
): { value: string; lastLine: number } {
  let line = startIndex;
  const parts = [valueText.slice(1)];
  while (true) {
    const close = closingQuoteIndex(parts[parts.length - 1], quote);
    if (close !== -1) {
      parts[parts.length - 1] = parts[parts.length - 1].slice(0, close);
      const raw = parts.join("\n");
      return {
        value: quote === '"' ? unescapeDoubleQuoted(raw) : raw,
        lastLine: line,
      };
    }
    if (quote !== '"') {
      return { value: parts.join("\n"), lastLine: line };
    }
    line++;
    if (line >= lines.length) {
      const raw = parts.join("\n");
      return {
        value: quote === '"' ? unescapeDoubleQuoted(raw) : raw,
        lastLine: lines.length - 1,
      };
    }
    parts.push(lines[line]);
  }
}

function stripInlineComment(value: string): string {
  let end = value.length;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "#" && (i === 0 || /\s/.test(value[i - 1]))) {
      end = i;
      break;
    }
  }
  return value.slice(0, end).trim();
}

export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const statement = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;
    const eq = statement.indexOf("=");
    if (eq <= 0) continue;
    const key = statement.slice(0, eq).trim();
    if (!key) continue;
    const rest = statement.slice(eq + 1).trim();
    if (rest[0] === '"' || rest[0] === "'") {
      const parsed = readQuotedValue(rest, lines, i, rest[0]);
      out[key] = parsed.value;
      i = parsed.lastLine;
    } else {
      out[key] = stripInlineComment(rest);
    }
  }
  return out;
}

export function buildEnvOf(resource: unknown): Record<string, string> {
  const raw = (resource as { buildEnv?: unknown } | null)?.buildEnv;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string"
    ),
  );
}

async function readBuildEnv(
  client: ICloudClient,
  frontendId: string,
): Promise<Record<string, string>> {
  return buildEnvOf(await client.getResource("frontends", frontendId));
}

async function writeBuildEnv(
  client: ICloudClient,
  frontendId: string,
  env: Record<string, string>,
): Promise<void> {
  await client.updateResource("frontends", frontendId, {
    buildEnv: Object.keys(env).length > 0 ? env : null,
  });
}

const ENV_KINDS = kindsWith("env");
const ENV_NOUNS = ENV_KINDS.map((k) => k.noun);
const ENV_TARGETS = [...new Set(ENV_KINDS.flatMap((k) => [k.noun, ...k.aliases]))];

async function targetOf(
  input: { target?: string },
  cwd: string,
): Promise<KindSpec> {
  const bound = (await readLinkFile(cwd))?.kind;
  const spec = input.target
    ? kindByAlias(input.target)
    : KINDS[bound ?? ENV_KINDS[0].kind];
  if (!spec || !spec.env) {
    throw new CliError(
      `--target must be ${ENV_NOUNS.join(" or ")}.`,
      { code: "USAGE" },
    );
  }
  return spec;
}

export function makeEnvCommands(deps: CloudCmdDeps): Record<string, Command> {
  async function resolveVarTarget(
    ctx: CmdCtx,
    input: { target?: string; name?: string; id?: string; env?: string },
    explicit: boolean,
  ) {
    const { client, config } = await deps.requireAuth();
    const spec = await targetOf(input, deps.cwd());
    const { resource } = await resolveResourceTarget({
      client,
      spec,
      cwd: deps.cwd(),
      name: input.name,
      id: input.id,
      envFlag: input.env,
      projectFilter: ctx.flags.project,
      config,
      explicit,
      noInput: ctx.flags.noInput || ctx.flags.json,
      io: deps.io,
      log: (m) => console.error(m),
    });
    return {
      client,
      targetId: resource.id,
      isFrontend: spec.kind === "frontends",
      noun: spec.noun,
      type: spec.apiType as "pocketbase" | "backend",
    };
  }

  const targetFlag = str({
    description: `${ENV_NOUNS.join(" or ")} — which kind's variables. ` +
      "Defaults to the kind pbc.json is bound to.",
    choices: ENV_TARGETS,
    required: true,
  });
  const nameFlag = str({
    description: "Which resource's variables. Asked for when omitted.",
    required: true,
  });
  const idFlag = str({
    description: "The resource's id, alternative to --name.",
  });
  const envFlag = str({
    description: "Which pbc.json environment to target.",
  });

  return {
    "env ls": defineCommand({
      path: ["env", "ls"],
      usage: `pbc env ls --target ${ENV_NOUNS.join("|")} --name <n> [--env <name>]`,
      summary: "List environment variables.",
      details:
        "Names only. The platform stores values encrypted and its list endpoint\n" +
        "never returns plaintext, so there is nothing for the CLI to show —\n" +
        "read a value from the app itself, or overwrite it with `env set`.\n" +
        "Without --name/--id, a terminal offers a picker.\n" +
        "--target website manages build variables: they are set while the\n" +
        "platform builds the website from source (GitHub pushes, templates);\n" +
        "`pbc deploy` builds locally with your own shell environment instead.\n" +
        "They are stored unencrypted, limited to 10 KB in total, and names your\n" +
        "framework exposes to the browser (VITE_, NEXT_PUBLIC_, …) end up in\n" +
        "the public bundle.",
      args: [],
      flags: {
        target: targetFlag,
        name: nameFlag,
        id: idFlag,
        env: envFlag,
      },
      run: async (input, ctx) => {
        const { client, targetId, isFrontend, type } = await resolveVarTarget(
          ctx,
          input,
          false,
        );
        let keys: string[];
        if (isFrontend) {
          keys = Object.keys(await readBuildEnv(client, targetId)).sort();
        } else {
          const res = await client.pbApi("/api/env/list", {
            target_id: targetId,
            type,
          });
          if (!res.ok) throw await httpError(res, "List");
          keys = envKeysOf(await res.json());
        }
        printResult(
          keys.map((key) => ({ key })),
          [{ header: "KEY", get: (r) => r.key }],
          ctx.flags.json,
        );
        return 0;
      },
    }),

    "env set": defineCommand({
      path: ["env", "set"],
      usage: `pbc env set KEY=VALUE [KEY=VALUE...] --target ${ENV_NOUNS.join("|")} --name <n> [--env <name>]`,
      summary: "Set one or more environment variables.",
      args: [{ name: "KEY=VALUE", required: true, variadic: true }],
      flags: {
        target: targetFlag,
        name: nameFlag,
        id: idFlag,
        env: envFlag,
      },
      run: async (input, ctx) => {
        const vars = parseAssignments(ctx.args);
        const keys = Object.keys(vars);
        const done = `Set ${keys.join(", ")}.`;
        const { client, targetId, isFrontend, type } = await resolveVarTarget(
          ctx,
          input,
          true,
        );
        if (isFrontend) {
          const env = await readBuildEnv(client, targetId);
          await writeBuildEnv(client, targetId, { ...env, ...vars });
          emit(ctx.flags.json, { ok: true }, done);
          return 0;
        }
        const res = keys.length === 1
          ? await client.pbApi("/api/env/set", {
            target_id: targetId,
            type,
            key: keys[0],
            value: vars[keys[0]],
          })
          : await client.ext("/api/env/bulk-set", {
            target_id: targetId,
            type,
            variables: vars,
            prune: false,
          });
        if (!res.ok) throw await httpError(res, "Set");
        await forgetEnvDigest(envStateKey(type, targetId), deps.envStatePath?.());
        emit(ctx.flags.json, { ok: true }, done);
        return 0;
      },
    }),

    "env rm": defineCommand({
      path: ["env", "rm"],
      usage:
        `pbc env rm KEY --target ${ENV_NOUNS.join("|")} --name <n> [--yes] [--env <name>]`,
      summary: "Remove an environment variable.",
      args: [{ name: "KEY", required: true }],
      flags: {
        target: targetFlag,
        name: nameFlag,
        id: idFlag,
        env: envFlag,
      },
      run: async (input, ctx) => {
        const key = ctx.args[0];
        if (!key) {
          throw new CliError(
            `Usage: pbc env rm KEY --target ${ENV_NOUNS.join("|")} --name <n>`,
            { code: "USAGE" });
        }
        const { client, targetId, isFrontend, type, noun } =
          await resolveVarTarget(ctx, input, true);
        if (
          !await confirm(
            `Remove ${key} from this ${noun}? Its value cannot be brought back.`,
            {
              noInput: ctx.flags.noInput || ctx.flags.json,
              yes: ctx.flags.yes,
            },
          )
        ) {
          console.error("Aborted.");
          return 0;
        }
        if (isFrontend) {
          const { [key]: removed, ...rest } = await readBuildEnv(
            client,
            targetId,
          );
          if (removed === undefined) throw notSet(key, noun);
          await writeBuildEnv(client, targetId, rest);
          emit(ctx.flags.json, { ok: true }, `Removed ${key}.`);
          return 0;
        }
        const res = await client.pbApi("/api/env/delete", {
          target_id: targetId,
          type,
          key,
        });
        if (!res.ok) throw await httpError(res, "Delete");
        if (!wasExisting(await res.json())) throw notSet(key, noun);
        await forgetEnvDigest(envStateKey(type, targetId), deps.envStatePath?.());
        emit(ctx.flags.json, { ok: true }, `Removed ${key}.`);
        return 0;
      },
    }),

    "env import": defineCommand({
      path: ["env", "import"],
      usage:
        `pbc env import <.env> --target ${ENV_NOUNS.join("|")} --name <n> [--delete-missing] [--env <name>]`,
      summary: "Bulk-import variables from a .env file.",
      details: `Merges: keys in the file are written, cloud-only keys are left alone.
--delete-missing makes the file the whole truth — cloud variables it does not
list are removed too, after a confirmation that --no-input does not waive
(without a way to ask, the import stops and names --yes).`,
      args: [{ name: ".env", required: true }],
      flags: {
        target: targetFlag,
        name: nameFlag,
        id: idFlag,
        deleteMissing: bool({
          description: "Remove cloud variables the file does not list.",
        }),
        env: envFlag,
      },
      run: async (input, ctx) => {
        const file = ctx.args[0];
        if (!file) {
          throw new CliError(
            `Usage: pbc env import <.env> --target ${ENV_NOUNS.join("|")} --name <n>`,
            { code: "USAGE" });
        }
        const vars = parseDotenv(await Deno.readTextFile(file));
        const deleteMissing = input.deleteMissing === true;
        if (deleteMissing) {
          const ok = await confirm(
            `Import with --delete-missing will REMOVE cloud variables that ${file} does not list. Continue?`,
            { noInput: ctx.flags.noInput, yes: ctx.flags.yes },
          );
          if (!ok) {
            console.error("Aborted.");
            return 0;
          }
        }
        const { client, targetId, isFrontend, type } = await resolveVarTarget(
          ctx,
          input,
          true,
        );
        if (isFrontend) {
          const current = await readBuildEnv(client, targetId);
          const removed = deleteMissing
            ? Object.keys(current).filter((key) => !(key in vars))
            : [];
          await writeBuildEnv(
            client,
            targetId,
            deleteMissing ? vars : { ...current, ...vars },
          );
          const imported = Object.keys(vars).length;
          emit(
            ctx.flags.json,
            { imported, removed },
            () =>
              [
                `Imported ${imported} vars.`,
                ...(removed.length > 0
                  ? [`Removed ${removed.length}: ${removed.join(", ")}.`]
                  : []),
              ].join("\n"),
          );
          return 0;
        }
        const res = await client.ext("/api/env/bulk-set", {
          target_id: targetId,
          type,
          variables: vars,
          prune: deleteMissing,
        });
        if (!res.ok) throw await httpError(res, "Import");
        await recordEnvDigest(
          envStateKey(type, targetId),
          await envDigest(vars, deleteMissing),
          deps.envStatePath?.(),
        );
        const removed = prunedKeysOf(await res.json());
        const imported = Object.keys(vars).length;
        emit(
          ctx.flags.json,
          { imported, removed },
          () =>
            [
              `Imported ${imported} vars.`,
              ...(removed.length > 0
                ? [`Removed ${removed.length}: ${removed.join(", ")}.`]
                : []),
            ].join("\n"),
        );
        return 0;
      },
    }),
  };
}
