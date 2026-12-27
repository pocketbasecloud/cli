import { assertEquals } from "@std/assert";
import { makeRulesCommands } from "../../../../src/commands/admin/rules.ts";
import { createMockAdminClient } from "../../../mocks/admin.mock.ts";
import type { AdminCmdDeps } from "../../../../src/commands/admin/deps.ts";

function deps(client = createMockAdminClient()): AdminCmdDeps {
  return {
    requireAdmin: () =>
      Promise.resolve({
        client,
        profile: { url: "u", superuserToken: "t" },
        name: "p",
      }),
    loadConfig: () => Promise.reject(new Error("unused")),
    saveConfig: () => Promise.resolve(),
    makeClient: () => client,
  };
}

Deno.test("rules set updates only provided rules and clears on 'null'", async () => {
  const client = createMockAdminClient();
  await client.createCollection({ name: "posts" });
  const cmds = makeRulesCommands(deps(client));
  const code = await cmds["admin rules set"].run(
    { listRule: "@request.auth.id != ''", deleteRule: "null" },
    {
      args: ["posts"],
      flags: { json: true, yes: true, noInput: true, interactive: false },
    },
  );
  assertEquals(code, 0);
  const [, data] = client.calls.updateCollection[0];
  assertEquals(data.listRule, "@request.auth.id != ''");
  assertEquals(data.deleteRule, null);
  assertEquals("viewRule" in data, false);
});

const JSON_CTX = {
  args: ["posts"],
  flags: { json: true, yes: true, noInput: true, interactive: false },
};

async function setRules(
  client: ReturnType<typeof createMockAdminClient>,
  input: Record<string, string>,
) {
  const out: string[] = [];
  const err: string[] = [];
  const { log, error } = console;
  console.log = (line: string) => out.push(line);
  console.error = (line: string) => err.push(line);
  try {
    const code = await makeRulesCommands(deps(client))["admin rules set"].run(
      input,
      JSON_CTX,
    );
    return { code, err, data: JSON.parse(out.join("\n")).data };
  } finally {
    console.log = log;
    console.error = error;
  }
}

Deno.test("rules set warns on stderr about a rule that opens to anyone, and saves it", async () => {
  const client = createMockAdminClient();
  await client.createCollection({ name: "posts" });
  const r = await setRules(client, { listRule: "" });
  assertEquals(r.code, 0);
  assertEquals(r.err, [
    'Warning: Without signing in, anyone on the internet can list records in "posts".',
  ]);
  assertEquals(r.data.ok, true);
  assertEquals(r.data.updated, ["listRule"]);
  assertEquals(r.data.publicAccess.findings[0].collection, "posts");
  assertEquals(client.calls.updateCollection.length, 1);
});

Deno.test("rules set stays quiet for a collection that was public already", async () => {
  const client = createMockAdminClient();
  await client.createCollection({ name: "posts" });
  await setRules(client, { listRule: "" });
  const r = await setRules(client, { listRule: "", viewRule: "null" });
  assertEquals([r.code, r.err], [0, []]);
});

Deno.test("rules set saves when the rules cannot be compared", async () => {
  const client = createMockAdminClient({
    listCollections: () => Promise.reject(new Error("no connection")),
  });
  await client.createCollection({ name: "posts" });
  const r = await setRules(client, { listRule: "" });
  assertEquals(r.code, 0);
  assertEquals(r.data.publicAccess, { checked: false, findings: [] });
  assertEquals(client.calls.updateCollection.length, 1);
});

Deno.test("rules set answers as before when the check is turned off", async () => {
  Deno.env.set("PBC_PUBLIC_ACCESS_CHECK", "false");
  try {
    const client = createMockAdminClient();
    await client.createCollection({ name: "posts" });
    const r = await setRules(client, { listRule: "" });
    assertEquals(r.data, { ok: true, updated: ["listRule"] });
    assertEquals(r.err, []);
  } finally {
    Deno.env.delete("PBC_PUBLIC_ACCESS_CHECK");
  }
});
