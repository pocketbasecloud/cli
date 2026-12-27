import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { ResourceKind } from "../../../src/clients/types.ts";
import {
  detectKind,
  kindCommand,
  kindDisplay,
} from "../../../src/build/detect-kind.ts";

type ProjectKind = {
  name: string;
  files: Record<string, string>;
  kind: string | null;
  exceptions?: Partial<
    Record<"cli" | "portal" | "github" | "mcp", string | null>
  >;
};

const projectKinds: ProjectKind[] = JSON.parse(
  Deno.readTextFileSync(
    new URL("../fixtures/project-kinds.json", import.meta.url),
  ),
);

function dir(files: Record<string, string> = {}): string {
  const root = Deno.makeTempDirSync();
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path);
    Deno.mkdirSync(join(full, ".."), { recursive: true });
    Deno.writeTextFileSync(full, body);
  }
  return root;
}

const pkg = (
  o: {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  },
) => JSON.stringify({ name: "x", ...o });

async function kindOf(files: Record<string, string>): Promise<
  ResourceKind | null
> {
  return (await detectKind(dir(files)))?.kind ?? null;
}

Deno.test("any one PocketBase directory identifies a PocketBase project", async () => {
  assertEquals(await kindOf({ "pb_hooks/main.pb.js": "//" }), "pocketbases");
  assertEquals(
    await kindOf({ "pb_migrations/1_init.js": "//" }),
    "pocketbases",
  );
  assertEquals(await kindOf({ "pb_public/index.html": "<p>" }), "pocketbases");
});

Deno.test("PocketBase directories outrank a package.json beside them", async () => {
  const guess = await detectKind(dir({
    "pb_hooks/main.pb.js": "//",
    "package.json": pkg({ scripts: { start: "node server.js" } }),
  }));
  assertEquals(guess?.kind, "pocketbases");
  assertEquals(guess?.reason, "pb_hooks/");
});

Deno.test("a Next.js project is a backend unless its config exports statically", async () => {
  assertEquals(
    await kindOf({
      "next.config.js": "module.exports = { reactStrictMode: true };",
      "package.json": pkg({ scripts: { build: "next build" } }),
    }),
    "backends",
  );
  assertEquals(
    await kindOf({
      "next.config.mjs": 'export default { output: "export" };',
      "package.json": pkg({ scripts: { build: "next build" } }),
    }),
    "frontends",
  );
});

Deno.test("a static Next.js export says which line decided it", async () => {
  const guess = await detectKind(dir({
    "next.config.ts": 'export default { output: "export" };',
  }));
  assertEquals(guess?.reason, 'next.config.ts sets output: "export"');
});

Deno.test("a Next.js config that computes output falls to the backend path", async () => {
  assertEquals(
    await kindOf({
      "next.config.js":
        "module.exports = { output: process.env.EXPORT ? 'export' : undefined };",
    }),
    "backends",
  );
});

Deno.test("each SPA framework config identifies a frontend", async () => {
  for (
    const file of [
      "vite.config.ts",
      "vite.config.js",
      "svelte.config.js",
      "vue.config.js",
      "angular.json",
    ]
  ) {
    assertEquals(await kindOf({ [file]: "" }), "frontends", file);
  }
});

Deno.test("a static Astro project names its config, and what it was detected as before", async () => {
  const guess = await detectKind(dir({
    "astro.config.mjs": "",
    "package.json": pkg({
      scripts: { build: "astro build", start: "astro dev" },
    }),
  }));
  assertEquals(guess, {
    kind: "frontends",
    reason: "astro.config.mjs",
    earlierKind: "backends",
  });
});

Deno.test("an Astro project bound to a service stays one", async () => {
  assertEquals(
    await kindOf({
      "astro.config.mjs": "",
      "package.json": pkg({
        scripts: { build: "astro build", start: "astro dev" },
      }),
      "pbc.json": JSON.stringify({ projectId: "p1", kind: "backends" }),
    }),
    "backends",
  );
});

Deno.test("an Astro start script too long to be a command is not scanned", async () => {
  const started = performance.now();
  await kindOf({
    "astro.config.mjs": "",
    "package.json": pkg({
      scripts: { build: "astro build", start: `${"npx ".repeat(200_000)}x` },
    }),
  });
  assertEquals(performance.now() - started < 1000, true);
});

for (const { name, files, kind, exceptions } of projectKinds) {
  Deno.test(`every door detects the same kind: ${name}`, async () => {
    const expected = exceptions && "cli" in exceptions ? exceptions.cli : kind;
    assertEquals(await kindOf(files), expected);
  });
}

Deno.test("a create-react-app project is a frontend despite its start script", async () => {
  assertEquals(
    await kindOf({
      "package.json": pkg({
        scripts: { start: "react-scripts start", build: "react-scripts build" },
        dependencies: { "react-scripts": "5.0.1" },
      }),
      "public/index.html": "<html></html>",
    }),
    "frontends",
  );
});

Deno.test("a package.json with only a build script is a frontend", async () => {
  assertEquals(
    await kindOf({ "package.json": pkg({ scripts: { build: "tsc" } }) }),
    "frontends",
  );
});

Deno.test("a hand-written static site is a frontend wherever its index.html is", async () => {
  assertEquals(await kindOf({ "index.html": "<html></html>" }), "frontends");
  assertEquals(
    await kindOf({ "dist/index.html": "<html></html>" }),
    "frontends",
  );
  assertEquals(
    await kindOf({ "build/index.html": "<html></html>" }),
    "frontends",
  );
  assertEquals(
    await kindOf({ "out/index.html": "<html></html>" }),
    "frontends",
  );
});

Deno.test("a Deno project is a backend", async () => {
  assertEquals(await kindOf({ "deno.json": "{}", "main.ts": "" }), "backends");
  assertEquals(await kindOf({ "deno.jsonc": "{}" }), "backends");
});

Deno.test("a bare python script is a backend", async () => {
  const guess = await detectKind(dir({ "main.py": "", "utils.py": "" }));
  assertEquals(guess?.kind, "backends");
  assertEquals(guess?.reason, "a python script");
});

Deno.test("a python dependency file is a backend even beside index.html", async () => {
  const guess = await detectKind(dir({
    "requirements.txt": "flask\n",
    "app.py": "",
    "index.html": "<html></html>",
  }));
  assertEquals(guess?.kind, "backends");
  assertEquals(guess?.reason, "a python dependency file");
});

Deno.test("a stray python script does not turn a static site into a backend", async () => {
  const guess = await detectKind(dir({
    "build.py": "",
    "index.html": "<html></html>",
  }));
  assertEquals(guess?.kind, "frontends");
});

Deno.test("a server dependency identifies a backend", async () => {
  for (const dep of ["express", "fastify", "hono", "@nestjs/core"]) {
    const guess = await detectKind(dir({
      "package.json": pkg({ dependencies: { [dep]: "1.0.0" } }),
    }));
    assertEquals(guess?.kind, "backends", dep);
    assertEquals(guess?.reason, `${dep} in package.json`);
  }
});

Deno.test("a start script identifies a backend when nothing else does", async () => {
  const guess = await detectKind(dir({
    "package.json": pkg({
      scripts: { build: "tsc", start: "node dist/main.js" },
    }),
  }));
  assertEquals(guess?.kind, "backends");
  assertEquals(guess?.reason, "a start script in package.json");
});

Deno.test("a start script running a server file outranks a frontend beside it", async () => {
  const guess = await detectKind(dir({
    "index.html": "<html></html>",
    "server.js": "",
    "vite.config.js": "",
    "package.json": pkg({
      scripts: { dev: "vite", start: "node server.js" },
      devDependencies: { vite: "5.0.0" },
    }),
  }));
  assertEquals(guess?.kind, "backends");
  assertEquals(guess?.reason, "the start script runs server.js");
});

Deno.test("a start script naming a file that is not there is no server signal", async () => {
  assertEquals(
    await kindOf({
      "vite.config.js": "",
      "package.json": pkg({ scripts: { start: "node dist/server.js" } }),
    }),
    "frontends",
  );
});

Deno.test("a Bun server with no start script still detects as a backend", async () => {
  assertEquals(
    await kindOf({
      "bun.lock": "",
      "package.json": pkg({ dependencies: { hono: "4.0.0" } }),
      "index.ts": "",
    }),
    "backends",
  );
});

Deno.test("a bound directory is never re-guessed from its files", async () => {
  const guess = await detectKind(dir({
    "deno.json": "{}",
    "pbc.json": JSON.stringify({
      projectId: "p1",
      kind: "frontends",
      environments: { production: { id: "f1", name: "web" } },
    }),
  }));
  assertEquals(guess?.kind, "frontends");
  assertEquals(guess?.reason, "pbc.json binds this directory");
});

Deno.test("a subdirectory of a bound project detects the binding above it", async () => {
  const root = dir({
    "pbc.json": JSON.stringify({
      projectId: "p1",
      kind: "backends",
      environments: { production: { id: "b1", name: "api" } },
    }),
    "src/index.html": "<html></html>",
  });
  assertEquals((await detectKind(join(root, "src")))?.kind, "backends");
});

Deno.test("a pbc.json holding a kind but no project is still authoritative", async () => {
  const guess = await detectKind(dir({
    "deno.json": "{}",
    "pbc.json": JSON.stringify({ kind: "frontends" }),
  }));
  assertEquals(guess?.kind, "frontends");
});

Deno.test("a pbc.json with no kind does not stop detection", async () => {
  assertEquals(
    await kindOf({
      "pbc.json": JSON.stringify({ pocketbaseVersion: "0.34.2" }),
      "vite.config.ts": "",
    }),
    "frontends",
  );
});

Deno.test("an empty directory detects nothing rather than guessing", async () => {
  assertEquals(await detectKind(dir()), null);
});

Deno.test("a bare source tree with no manifest detects nothing", async () => {
  assertEquals(
    await kindOf({ "main.go": "package main", "README.md": "#" }),
    null,
  );
});

Deno.test("a package.json with neither script nor known dependency detects nothing", async () => {
  assertEquals(await kindOf({ "package.json": pkg({}) }), null);
});

Deno.test("an unreadable package.json is treated as absent", async () => {
  assertEquals(await kindOf({ "package.json": "{ not json" }), null);
});

Deno.test("every kind has a label and the command group that deploys it", () => {
  assertEquals(kindDisplay("pocketbases"), "PocketBase instance");
  assertEquals(kindCommand("pocketbases"), "pocketbase");
  assertEquals(kindDisplay("frontends"), "website");
  assertEquals(kindCommand("frontends"), "website");
  assertEquals(kindDisplay("backends"), "service");
  assertEquals(kindCommand("backends"), "service");
});

Deno.test("a start script too long to be a command is skipped without scanning it", async () => {
  const root = dir({
    "package.json": pkg({ scripts: { start: `${"node ".repeat(8_000)}x` } }),
    "x": "",
  });
  const started = performance.now();
  await detectKind(root);
  assertEquals(performance.now() - started < 100, true);
});
