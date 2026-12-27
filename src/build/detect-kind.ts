import { join } from "@std/path";
import type { ResourceKind } from "../clients/types.ts";
import { linkFileName, readLinkFile, readOwnLinkFile } from "../config.ts";
import {
  exists,
  findConfig,
  hasPythonManifestIn,
  hasPythonProject,
} from "./detect.ts";
import { readNextOutput } from "./next-config.ts";
import { KINDS } from "../kinds.ts";

export type KindGuess = {
  kind: ResourceKind;
  reason: string;
  earlierKind?: ResourceKind;
};

export function kindDisplay(kind: ResourceKind): string {
  return KINDS[kind].display;
}

export function kindCommand(kind: ResourceKind): string {
  return KINDS[kind].noun;
}

const PB_DIRS = ["pb_hooks", "pb_migrations", "pb_public"];

const ASTRO = "astro";
const ASTRO_CONFIG_STEM = "astro.config";

const FRONTEND_CONFIG_STEMS = [
  "vite.config",
  "svelte.config",
  "vue.config",
];

const FRONTEND_CONFIG_FILES = ["angular.json"];

const SERVER_DEPS = [
  "express",
  "fastify",
  "hono",
  "koa",
  "@nestjs/core",
  "@hapi/hapi",
  "restify",
  "polka",
  "h3",
  "@trpc/server",
  "socket.io",
  "apollo-server",
  "@apollo/server",
];

const FRONTEND_DEPS = [
  "react-scripts",
  "vite",
  "@angular/core",
  "parcel",
];

const INDEX_HTML_DIRS = ["", "public", "dist", "build", "out"];

const SERVER_START_SCRIPT =
  /(?:^|[\s;&|])(?:node|nodemon|tsx|ts-node|bun)\s+(?:\S+\s+)*?([\w./-]+\.[cm]?[jt]s)(?=\s|$)/;
const MAX_START_SCRIPT_CHARS = 1000;
const ASTRO_NODE_ADAPTER = "@astrojs/node";
const RUNS_PACKAGE_SCRIPT = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)$/;
const STARTS_ASTRO =
  /^(?:(?:npx|bunx|npm|pnpm|yarn|bun|node|exec|dlx|run|cross-env|--\S*|\w+=\S*)\s+)*(?:\S*\/)?astro(?:\.m?js)?(?:\s[^&|]*)?$/;
const STARTS_SERVER =
  /(?:^|[\s"'])(?:node|nodemon|tsx|ts-node|deno|pm2|python3?|uvicorn|gunicorn|hypercorn|flask)\s|\.(?:[cm]?[jt]s|py|sh)(?=["'\s]|$)/;

type PackageJson = {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

async function readPackageJson(cwd: string): Promise<PackageJson | null> {
  try {
    const parsed = JSON.parse(
      await Deno.readTextFile(join(cwd, "package.json")),
    );
    return parsed && typeof parsed === "object" ? parsed as PackageJson : null;
  } catch {
    return null;
  }
}

function dependsOn(pkg: PackageJson, names: string[]): string | undefined {
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  return names.find((n) => all[n] !== undefined);
}

function hasScript(pkg: PackageJson, name: string): boolean {
  const script = pkg.scripts?.[name];
  return typeof script === "string" && script.length > 0;
}

async function startedServerFile(
  cwd: string,
  pkg: PackageJson,
): Promise<string | undefined> {
  const start = pkg.scripts?.start;
  if (typeof start !== "string" || start.length > MAX_START_SCRIPT_CHARS) {
    return undefined;
  }
  const file = start.match(SERVER_START_SCRIPT)?.[1]?.replace(/^\.\//, "");
  return file && await exists(join(cwd, file)) ? file : undefined;
}

function lastCommand(script: unknown): string {
  if (typeof script !== "string" || script.length > MAX_START_SCRIPT_CHARS) {
    return "";
  }
  return script.split(/&&|;/).pop()?.trim() ?? "";
}

function astroRunsOwnServer(pkg: PackageJson): boolean {
  if (!hasScript(pkg, "start")) return false;
  if (dependsOn(pkg, [ASTRO_NODE_ADAPTER])) return true;
  const start = lastCommand(pkg.scripts?.start);
  const named = start.match(RUNS_PACKAGE_SCRIPT)?.[1];
  const command = named ? lastCommand(pkg.scripts?.[named]) : start;
  if (STARTS_ASTRO.test(command)) return false;
  return STARTS_SERVER.test(command) ||
    dependsOn(pkg, SERVER_DEPS) !== undefined;
}

function withoutAstro(pkg: PackageJson): PackageJson {
  const { [ASTRO]: _dependency, ...dependencies } = pkg.dependencies ?? {};
  const { [ASTRO]: _devDependency, ...devDependencies } = pkg.devDependencies ??
    {};
  return { ...pkg, dependencies, devDependencies };
}

async function astroKind(
  cwd: string,
  pkg: PackageJson,
  evidence: string,
): Promise<KindGuess> {
  const guess: KindGuess = astroRunsOwnServer(pkg)
    ? { kind: "backends", reason: `the start script beside ${evidence}` }
    : { kind: "frontends", reason: evidence };
  const earlierKind = (await detectProjectKind(cwd, withoutAstro(pkg)))?.kind;
  return earlierKind && earlierKind !== guess.kind
    ? { ...guess, earlierKind }
    : guess;
}

async function boundKind(cwd: string): Promise<KindGuess | null> {
  const linked = (await readLinkFile(cwd))?.kind ??
    (await readOwnLinkFile(cwd)).kind;
  return linked
    ? {
      kind: linked,
      reason: `${await linkFileName(cwd)} binds this directory`,
    }
    : null;
}

export async function detectKind(cwd: string): Promise<KindGuess | null> {
  return await boundKind(cwd) ?? await detectContentKind(cwd);
}

export async function detectContentKind(
  cwd: string,
): Promise<KindGuess | null> {
  for (const dir of PB_DIRS) {
    if (await exists(join(cwd, dir))) {
      return { kind: "pocketbases", reason: `${dir}/` };
    }
  }

  const next = await readNextOutput(cwd);
  if (next) {
    return next.output === "export"
      ? { kind: "frontends", reason: `${next.file} sets output: "export"` }
      : { kind: "backends", reason: next.file };
  }

  const pkg = await readPackageJson(cwd);
  const astroConfig = pkg ? await findConfig(cwd, ASTRO_CONFIG_STEM) : null;
  return pkg && astroConfig
    ? await astroKind(cwd, pkg, astroConfig)
    : await detectProjectKind(cwd, pkg);
}

async function detectProjectKind(
  cwd: string,
  pkg: PackageJson | null,
): Promise<KindGuess | null> {
  const serverFile = pkg ? await startedServerFile(cwd, pkg) : undefined;
  if (serverFile) {
    return { kind: "backends", reason: `the start script runs ${serverFile}` };
  }

  for (const stem of FRONTEND_CONFIG_STEMS) {
    const file = await findConfig(cwd, stem);
    if (file) return { kind: "frontends", reason: file };
  }
  for (const file of FRONTEND_CONFIG_FILES) {
    if (await exists(join(cwd, file))) {
      return { kind: "frontends", reason: file };
    }
  }

  for (const file of ["deno.json", "deno.jsonc"]) {
    if (await exists(join(cwd, file))) {
      return { kind: "backends", reason: file };
    }
  }

  if (pkg) {
    const server = dependsOn(pkg, SERVER_DEPS);
    if (server) {
      return { kind: "backends", reason: `${server} in package.json` };
    }
    const frontend = dependsOn(pkg, FRONTEND_DEPS);
    if (frontend) {
      return { kind: "frontends", reason: `${frontend} in package.json` };
    }
    if (dependsOn(pkg, [ASTRO])) {
      return await astroKind(cwd, pkg, `${ASTRO} in package.json`);
    }
    if (hasScript(pkg, "start")) {
      return { kind: "backends", reason: "a start script in package.json" };
    }
    if (hasScript(pkg, "build")) {
      return { kind: "frontends", reason: "a build script in package.json" };
    }
  }

  if (await hasPythonManifestIn(cwd)) {
    return { kind: "backends", reason: "a python dependency file" };
  }

  for (const dir of INDEX_HTML_DIRS) {
    if (await exists(join(cwd, dir, "index.html"))) {
      return {
        kind: "frontends",
        reason: dir ? `${dir}/index.html` : "index.html",
      };
    }
  }

  if (await hasPythonProject(cwd)) {
    return { kind: "backends", reason: "a python script" };
  }

  return null;
}
