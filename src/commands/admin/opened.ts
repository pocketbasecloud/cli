import type { IAdminClient } from "../../clients/admin.ts";
import { envVar } from "../../config.ts";
import {
  type AccessCollection,
  newlyPublic,
  type PublicAccess,
} from "../../public-access.ts";

const CHECK_TIMEOUT_MS = 3_000;
const OFF_VALUES = ["false", "0", "off"];
const NOT_CHECKED: PublicAccess = { checked: false, findings: [] };

export type CollectionChange = Record<string, unknown> & { key?: string };

export function publicAccessLines(access: PublicAccess | undefined): string[] {
  if (!access) return [];
  if (!access.checked) {
    return [
      "Whether this opens data to anyone on the internet could not be checked.",
    ];
  }
  return access.findings.map((finding) => `Warning: ${finding.message}`);
}

function applied(
  before: AccessCollection[],
  changes: CollectionChange[],
): AccessCollection[] {
  const after = [...before];
  for (const { key, ...change } of changes) {
    const names = [key, change.id, change.name].filter(Boolean);
    const index = after.findIndex((each) =>
      names.includes(each.id) || names.includes(each.name)
    );
    const merged = { ...after[index], ...change } as AccessCollection;
    if (index < 0) after.push(merged);
    else after[index] = merged;
  }
  return after;
}

export async function warnIfOpened(
  client: Pick<IAdminClient, "listCollections">,
  changes: CollectionChange[],
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<PublicAccess | undefined> {
  const setting = envVar("PUBLIC_ACCESS_CHECK")?.toLowerCase() ?? "";
  if (OFF_VALUES.includes(setting)) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<PublicAccess>((resolve) => {
    timer = setTimeout(() => resolve(NOT_CHECKED), timeoutMs);
  });
  const compared = (async () => {
    const before = await client.listCollections();
    return {
      checked: true,
      findings: newlyPublic(before, applied(before, changes)),
    };
  })().catch(() => NOT_CHECKED);
  const access = await Promise.race([compared, timedOut]);
  clearTimeout(timer);
  for (const line of publicAccessLines(access)) console.error(line);
  return access;
}
