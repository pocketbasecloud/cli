import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  makePbUpdateCommands,
  versionKeptNote,
  type VersionOptions,
  type VersionUpdate,
} from "../../../src/commands/pb-update.ts";
import { createMockCloudClient } from "../../mocks/cloud.mock.ts";
import { type Config, defaultConfig } from "../../../src/config.ts";
import type { CloudCmdDeps } from "../../../src/commands/project.ts";
import { CliError } from "../../../src/errors.ts";

const CHANGE = "From 0.42.0 on, a request is answered with 401.";
const OPTIONS: VersionOptions = {
  enabled: true,
  current: "0.38.0",
  targets: [
    { version: "0.43.3", changes: [CHANGE] },
    { version: "0.40.6", changes: [] },
  ],
};
const UPDATED: VersionUpdate = {
  state: "updated",
  from: "0.38.0",
  to: "0.43.3",
};

async function setup(
  answers: (VersionOptions | Response)[],
  start = Response.json({ success: true, data: {} }, { status: 202 }),
) {
  const client = createMockCloudClient();
  const project = await client.createProject("app");
  const pb = await client.createResource("pocketbases", {
    name: "db1",
    project: project.id,
    status: "running",
  });
  const queue = [...answers];
  client.ext = (path, body, opts) => {
    client.calls.ext.push([path, body ?? opts?.query]);
    if (path !== "/api/pocketbases/version-options") {
      return Promise.resolve(start);
    }
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    return Promise.resolve(
      answer instanceof Response
        ? answer
        : Response.json({ success: true, data: answer }),
    );
  };
  const config: Config = {
    ...defaultConfig(),
    cloud: { backendUrl: "u", extUrl: "x", userToken: "t", userId: "u1" },
  };
  const deps: CloudCmdDeps = {
    requireAuth: () => Promise.resolve({ client, config, auth: config.cloud! }),
    loadConfig: () => Promise.resolve(config),
    saveConfig: () => Promise.resolve(),
    cwd: () => Deno.makeTempDirSync(),
  };
  const started = () =>
    client.calls.ext.filter(([path]) => path === "/api/pocketbases/version")
      .map(([, body]) => body);
  const run = async (
    input: Record<string, unknown>,
    over: Record<string, unknown> = {},
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const { log, error } = console;
    console.log = (...parts: unknown[]) => out.push(parts.join(" "));
    console.error = (...parts: unknown[]) => err.push(parts.join(" "));
    try {
      const wait = { intervalMs: 0, timeoutMs: 60_000 };
      const code = await makePbUpdateCommands(deps, wait)["pocketbase update"]
        .run({ name: "db1", ...input }, {
          args: [],
          flags: {
            json: true,
            yes: true,
            noInput: true,
            interactive: false,
            ...over,
          },
        });
      return { code, out: out.join("\n"), err: err.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  };
  return { pb, run, started };
}

Deno.test("update says what can break, starts the update and waits until it ended", async () => {
  const { pb, run, started } = await setup([
    OPTIONS,
    { ...OPTIONS, update: { ...UPDATED, state: "updating" } },
    { ...OPTIONS, current: "0.43.3", targets: [], update: UPDATED },
  ]);
  const { code, out, err } = await run({ pbVersion: "v0.43.3" });
  assertEquals(code, 0);
  assertEquals(started(), [{ pocketbaseId: pb.id, version: "0.43.3" }]);
  assertStringIncludes(err, CHANGE);
  const { data } = JSON.parse(out);
  assertEquals([data.updated, data.from, data.version], [
    true,
    "0.38.0",
    "0.43.3",
  ]);
});

Deno.test("a failed update fails the command with the line PocketBase failed with", async () => {
  const { run } = await setup([
    OPTIONS,
    {
      ...OPTIONS,
      update: {
        ...UPDATED,
        state: "failed",
        error: "It did not start.",
        errorLine: "main.pb.js:3 TypeError",
      },
    },
  ]);
  const error = await assertRejects(
    () => run({ pbVersion: "0.43.3" }),
    CliError,
    "It did not start.",
  );
  assertStringIncludes(error.hint ?? "", "main.pb.js:3 TypeError");
});

Deno.test("nothing is started without a yes, a version to go to, or room for the update", async () => {
  const cases: [
    VersionOptions | Response,
    Record<string, unknown>,
    Record<string, unknown>,
    string,
  ][] = [
    [
      { enabled: false, targets: [] },
      { pbVersion: "0.43.3" },
      {},
      "not available",
    ],
    [
      new Response("Not Found", { status: 404 }),
      { pbVersion: "0.43.3" },
      {},
      "not available",
    ],
    [
      { ...OPTIONS, targets: [], blockedReason: "Start it first." },
      { pbVersion: "0.43.3" },
      {},
      "Start it first.",
    ],
    [OPTIONS, { pbVersion: "0.22.0" }, {}, "cannot be updated to 0.22.0"],
    [OPTIONS, {}, {}, "0.43.3, 0.40.6"],
    [{ ...OPTIONS, targets: [] }, {}, {}, "no newer"],
    [OPTIONS, { pbVersion: "0.43.3" }, { yes: false }, "--yes"],
  ];
  for (const [options, input, flags, message] of cases) {
    const { run, started } = await setup([options]);
    await assertRejects(() => run(input, flags), CliError, message);
    assertEquals(started(), []);
  }
});

Deno.test("--no-wait returns once the update started", async () => {
  const { run } = await setup([OPTIONS]);
  const { out } = await run({ pbVersion: "0.40.6", noWait: true });
  assertEquals(JSON.parse(out).data.status, "updating");
});

Deno.test("a deploy that names another version says the instance keeps its own", () => {
  const db = { name: "db1", version: "0.38.0" };
  assertStringIncludes(
    versionKeptNote(db, "v0.40.6")!,
    "pbc pocketbase update db1 --pb-version 0.40.6",
  );
  assertEquals(
    versionKeptNote(db, "0.36.0")!.includes("pocketbase update"),
    false,
  );
  assertEquals(versionKeptNote(db, "0.38.0"), null);
  assertEquals(versionKeptNote(db, undefined), null);
  assertEquals(versionKeptNote({ name: "db1" }, "0.40.6"), null);
});
