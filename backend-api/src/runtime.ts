/**
 * Running as a standalone binary (a Node.js single executable application built by scripts/build-binary.mjs)
 * instead of from the source tree. In a binary the web app and the migrations are embedded in the executable,
 * under the asset prefixes `web/` and `migrations/`.
 */
import sea from 'node:sea';

export const isBinary: boolean = sea.isSea();

/** Names of the embedded files under `prefix` (e.g. `web/`), relative to it. Empty when not a binary. */
export function embeddedNames(prefix: string): string[] {
  if (!isBinary) return [];
  return sea
    .getAssetKeys()
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length));
}

/** An embedded file's contents (zero-copy view of the executable's data). */
export function readEmbedded(key: string): Buffer {
  return Buffer.from(sea.getRawAsset(key));
}

/** The embedded files under `prefix`, keyed by their name relative to it. */
export function embeddedFiles(prefix: string): Map<string, Buffer> {
  return new Map(embeddedNames(prefix).map((name) => [name, readEmbedded(prefix + name)]));
}
