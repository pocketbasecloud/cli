import { assert } from "@std/assert";
import { COMPILE_PERMISSIONS } from "../../../scripts/release.ts";

Deno.test("compiled binaries may read the hostname that names a device login", () => {
  assert(COMPILE_PERMISSIONS.includes("--allow-sys=hostname"));
});
