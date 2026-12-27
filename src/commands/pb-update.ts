import {
  bool,
  type CmdCtx,
  type Command,
  defineCommand,
  type Need,
  str,
} from "../command.ts";
import type { CloudCmdDeps } from "./project.ts";
import type { ICloudClient } from "../clients/cloud.ts";
import type { Resource } from "../clients/types.ts";
import { CliError, httpError } from "../errors.ts";
import { emit } from "../envelope.ts";
import { canPrompt, confirm, select } from "../ui/prompt.ts";
import { createProgress } from "../ui/progress.ts";
import { makeResourceResolver } from "./resource.ts";
import { KINDS } from "../kinds.ts";
import { compareSemverDesc } from "../local/releases.ts";

export type VersionTarget = { version: string; changes: string[] };

export type VersionUpdate = {
  state: "updating" | "updated" | "failed";
  from: string;
  to: string;
  error?: string;
  errorLine?: string;
};

export type VersionOptions = {
  enabled: boolean;
  current?: string;
  targets: VersionTarget[];
  notice?: string;
  blockedReason?: string;
  update?: VersionUpdate;
};

export type UpdateWait = { intervalMs: number; timeoutMs: number };

const DEFAULT_WAIT: UpdateWait = {
  intervalMs: 3_000,
  timeoutMs: 45 * 60_000,
};
const INSTANCE_NOT_FOUND = "notFound";
const LISTED_VERSIONS = 5;
const OFF = "Updating PocketBase is not available on this platform right now.";
const NOTHING_NEWER = "There is no newer PocketBase version for this instance.";
const FAILED = "The update did not work. The instance runs as before.";

export function versionKeptNote(
  resource: Pick<Resource, "name" | "version">,
  requested: string | undefined,
): string | null {
  const running = resource.version;
  const wanted = requested?.replace(/^v/, "");
  if (!running || !wanted || wanted === running) return null;
  const kept =
    `${resource.name} stays on PocketBase ${running}; a deploy does not change the version of an instance that exists.`;
  return compareSemverDesc(wanted, running) < 0
    ? `${kept} To update it: pbc pocketbase update ${resource.name} --pb-version ${wanted}`
    : kept;
}

async function isUnknownRoute(res: Response): Promise<boolean> {
  const body = await res.json().catch(() => null) as { code?: string } | null;
  return body?.code !== INSTANCE_NOT_FOUND;
}

async function fetchVersionOptions(
  client: ICloudClient,
  pocketbaseId: string,
): Promise<VersionOptions> {
  const res = await client.ext("/api/pocketbases/version-options", undefined, {
    method: "GET",
    query: { pocketbaseId },
  });
  if (res.status === 404 && await isUnknownRoute(res.clone())) {
    throw new CliError(OFF, { code: "CONFLICT" });
  }
  if (!res.ok) throw await httpError(res, "Version options");
  const body = await res.json().catch(() => ({})) as { data?: VersionOptions };
  if (!body.data) throw new CliError("Version options could not be read.");
  return body.data;
}

function refuseWhenImpossible(options: VersionOptions): void {
  if (!options.enabled) throw new CliError(OFF, { code: "CONFLICT" });
  if (options.blockedReason) {
    throw new CliError(options.blockedReason, { code: "CONFLICT" });
  }
}

function versionList(targets: VersionTarget[]): string {
  const listed = targets.slice(0, LISTED_VERSIONS).map(({ version }) => version)
    .join(", ");
  return targets.length > LISTED_VERSIONS ? `${listed}, …` : listed;
}

async function chooseVersion(
  ctx: CmdCtx,
  options: VersionOptions,
  wanted: string | undefined,
  io: CloudCmdDeps["io"],
): Promise<VersionTarget> {
  const { targets, notice } = options;
  if (wanted) {
    const version = wanted.replace(/^v/, "");
    const target = targets.find((entry) => entry.version === version);
    if (target) return target;
    throw new CliError(
      `This instance runs PocketBase ${options.current} and cannot be updated to ${version}.`,
      {
        code: "INVALID_VALUE",
        hint: notice ??
          (targets.length > 0
            ? `Newer versions: ${versionList(targets)}`
            : NOTHING_NEWER),
      },
    );
  }
  if (targets.length === 0) {
    throw new CliError(NOTHING_NEWER, {
      code: "CONFLICT",
      ...(notice ? { hint: notice } : {}),
    });
  }
  const opts = { noInput: ctx.flags.noInput || ctx.flags.json, io };
  if (!canPrompt(opts)) {
    throw new CliError(
      `Pass --pb-version with one of: ${versionList(targets)}`,
      { code: "USAGE" },
    );
  }
  return await select(
    "Update to which version?",
    targets,
    ({ version }) => version,
    opts,
  );
}

export function updateSummary(
  current: string | undefined,
  target: VersionTarget,
): string[] {
  return [
    `  From         ${current ?? "unknown"}`,
    `  To           ${target.version}`,
    "  First        the new version starts with a copy of its data, hooks and migrations; if that fails, nothing changes",
    "  Offline      while its database is copied and it restarts: usually under a minute",
    "  Afterwards   it cannot go back to an older version",
    ...target.changes.map((change) => `  Check        ${change}`),
  ];
}

async function waitForUpdate(
  client: ICloudClient,
  id: string,
  wait: UpdateWait,
): Promise<VersionUpdate> {
  const deadline = Date.now() + wait.timeoutMs;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, wait.intervalMs));
    const { update } = await fetchVersionOptions(client, id);
    if (update && update.state !== "updating") return update;
    if (Date.now() > deadline) {
      throw new CliError(
        `The update is still running after ${
          Math.round(wait.timeoutMs / 60_000)
        } minutes.`,
        {
          code: "TIMEOUT",
          hint: "Check `pbc pocketbase info` for the version it runs.",
        },
      );
    }
  }
}

export function makePbUpdateCommands(
  deps: CloudCmdDeps,
  wait: UpdateWait = DEFAULT_WAIT,
): Record<string, Command> {
  const { resolveOne } = makeResourceResolver(deps, KINDS.pocketbases);
  const needs: readonly Need[] = ["target:pocketbases", { explicit: true }];

  return {
    "pocketbase update": defineCommand({
      path: ["pocketbase", "update"],
      usage: "pbc pocketbase update (<name>|--name <name>|--id <id>) " +
        "[--pb-version <version>] [--no-wait] [--yes] [--env <name>]",
      summary: "Update the PocketBase version of an instance.",
      details:
        `The new version first starts with a copy of the instance's data, hooks and
migrations. If that fails, nothing changes and the line PocketBase failed
with is printed. Otherwise the instance switches: it is offline while its
database is copied, usually under a minute. If it does not start on the new
version, the earlier one and its data come back by themselves.

An instance is never updated by itself, and it cannot go back to an older
version afterwards.`,
      needs,
      args: [{
        name: "name",
        required: false,
        description: "Positional name, alternative to --name/--id",
      }],
      flags: {
        name: str({ description: "Which instance. Asked for when omitted." }),
        id: str({ description: "The instance's id, alternative to --name." }),
        env: str({ description: "Which pbc.json environment to target." }),
        pbVersion: str({
          description:
            "PocketBase release to update to. Asked for when omitted.",
        }),
        noWait: bool({
          description: "Start the update and return without waiting for it.",
        }),
      },
      run: async (input, ctx) => {
        const { client, found } = await resolveOne(ctx, input, { needs });
        const options = await fetchVersionOptions(client, found.id);
        refuseWhenImpossible(options);
        const target = await chooseVersion(
          ctx,
          options,
          input.pbVersion,
          deps.io,
        );
        console.error(
          [
            `Update PocketBase on ${found.name}:`,
            ...updateSummary(options.current, target),
          ].join("\n"),
        );
        if (
          !await confirm(`Update ${found.name} to ${target.version} now?`, {
            noInput: ctx.flags.noInput || ctx.flags.json,
            yes: ctx.flags.yes,
            io: deps.io,
          })
        ) {
          console.error("Aborted.");
          return 0;
        }

        const res = await client.ext("/api/pocketbases/version", {
          pocketbaseId: found.id,
          version: target.version,
        });
        if (!res.ok) throw await httpError(res, "Update");

        if (input.noWait) {
          emit(
            ctx.flags.json,
            { id: found.id, status: "updating", version: target.version },
            `Update started. \`pbc pocketbase info ${found.name}\` shows the version it runs.`,
          );
          return 0;
        }

        const progress = createProgress({ silent: ctx.flags.json });
        await progress.step(
          `Updating ${found.name} to PocketBase ${target.version}`,
          async (step) => {
            const update = await waitForUpdate(client, found.id, wait);
            if (update.state === "failed") {
              step.fail("The update did not work.");
              throw new CliError(update.error ?? FAILED, {
                code: "PLATFORM_ERROR",
                ...(update.errorLine
                  ? { hint: `PocketBase said: ${update.errorLine}` }
                  : {}),
              });
            }
            step.done(`Updated ${found.name}.`);
          },
        );
        emit(
          ctx.flags.json,
          {
            id: found.id,
            updated: true,
            from: options.current ?? null,
            version: target.version,
          },
          `It now runs PocketBase ${target.version}. Open your app and check what matters most to you.`,
        );
        return 0;
      },
    }),
  };
}
