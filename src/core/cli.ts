import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function isDirectCliInvocation(
  metaUrl: string,
  entrypoint: string | undefined = process.argv[1],
): boolean {
  if (!entrypoint) {
    return false;
  }
  try {
    return pathToFileURL(realpathSync(entrypoint)).href === metaUrl;
  }
  catch {
    return false;
  }
}
