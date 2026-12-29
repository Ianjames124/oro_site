// Where private masterlist files may be. Real lists must never end up in Git, so inside the project only the
// ignored folder private-masterlist/ is accepted. The fictional template may be checked, never imported.
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = realpathSync.native(join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."));
export const PRIVATE_FOLDER = join(PROJECT_ROOT, "private-masterlist");
export const REPORT_FOLDER = join(PRIVATE_FOLDER, "reports");
export const TEMPLATE = join(PROJECT_ROOT, "docs", "masterlist-import-template.csv");

const inside = (folder: string, file: string) => {
  const path = relative(folder, file);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/** Why this file must not be used, or null. Follows links, so a shortcut cannot hide where the file really is. */
export function locationProblem(file: string, apply: boolean): string | null {
  if (!existsSync(file)) return "The file was not found. Check the path given to --file.";
  const real = realpathSync.native(file);
  if (real === TEMPLATE) return apply ? "The template holds made-up people. It can be checked, but not imported." : null;
  if (inside(PROJECT_ROOT, real) && !inside(PRIVATE_FOLDER, real)) {
    return "The file is inside the project, where Git could pick it up. Move it to the private-masterlist folder.";
  }
  return null;
}
