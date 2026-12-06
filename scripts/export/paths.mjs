// Where the export keeps its own files, repo-relative (LIN-4752). Both are read from the source commit,
// never the working tree; `--refresh-lock` writes the lock into the working tree for review.
export const MANIFEST_PATH = 'scripts/export/manifest.json';
export const LOCK_PATH = 'scripts/export/in.lock';
export const DEFAULT_SOURCE = 'origin/main';
