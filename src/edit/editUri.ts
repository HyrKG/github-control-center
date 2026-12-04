export const EDIT_URI_SCHEME = "ghcc-edit";
export const EDIT_BASE_URI_SCHEME = "ghcc-edit-base";

export interface IEditFileRef {
  prId: string;
  repo: string;
  headRepo: string;
  prNumber: number;
  path: string;
}

export function normalizeEditPath(rawPath: string): string {
  const stripped = rawPath.replace(/^\/+/, "");
  const segments = stripped.split("/");
  if (!stripped || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid repository file path: ${rawPath}`);
  }
  return segments.join("/");
}

export function editFileKey(prId: string, path: string): string {
  return `${prId}\0${normalizeEditPath(path)}`;
}

export function encodeEditUriParts(ref: IEditFileRef): { path: string; query: string } {
  const normalizedPath = normalizeEditPath(ref.path);
  const query = new URLSearchParams({
    prId: ref.prId,
    repo: ref.repo,
    headRepo: ref.headRepo,
    number: String(ref.prNumber),
  }).toString();
  return { path: `/${normalizedPath}`, query };
}

export function decodeEditUriParts(path: string, query: string): IEditFileRef {
  const params = new URLSearchParams(query);
  const prId = params.get("prId");
  const repo = params.get("repo");
  const headRepo = params.get("headRepo");
  const prNumberRaw = params.get("number");
  const prNumber = prNumberRaw ? Number(prNumberRaw) : NaN;
  if (!prId || !repo || !headRepo || !Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Malformed ${EDIT_URI_SCHEME} uri query: ${query}`);
  }
  return {
    prId,
    repo,
    headRepo,
    prNumber,
    path: normalizeEditPath(path),
  };
}
