/**
 * Which changed file the agent just wrote.
 *
 * The code pane flips to its change view when the agent edits (Zed opens the
 * change view the same way). The signal is the agent stream's own tool event,
 * not the file watcher: the watcher reports the user's own saves too, and
 * taking the pane away on every save would fight the editor.
 */

/** The tools that write a file the change view can show a patch for (legacy names included). */
const EDIT_TOOLS = new Set(["Write", "Edit", "write_file", "edit_file"]);

/**
 * The project-relative path a successful `Write` / `Edit` call wrote, or null
 * when the call changes no file in this project (another tool, an absolute
 * path outside the working directory, a relative path escaping it).
 *
 * Both spellings the tool accepts are read: `file_path` is the schema's field,
 * `path` the fallback the backend's own path resolver takes.
 */
export function agentEditedPath(workdir: string, name: string, input: unknown): string | null {
  if (!EDIT_TOOLS.has(name)) return null;
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  const raw = typeof record.file_path === "string" ? record.file_path : record.path;
  if (typeof raw !== "string") return null;
  const path = raw.trim();
  if (path === "") return null;
  const root = workdir.replace(/\/+$/, "");
  if (path.startsWith("/")) {
    if (!path.startsWith(`${root}/`)) return null;
    return relativePath(path.slice(root.length + 1));
  }
  return relativePath(path);
}

/** The path with `.` / empty segments dropped and `..` resolved; null when it leaves the project. */
function relativePath(path: string): string | null {
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join("/") : null;
}
