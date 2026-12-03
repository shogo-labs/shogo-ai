// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The `?tab=data&move=…` deep link into Settings → Backup & export → Move
 * workspace (SHO-678).
 *
 * The project menu's "Move to a cloud workspace…" is the caller; parsing lives
 * here so the mapping from query params to the section's initial state is one
 * pure function a test can hold to (and the screen can never start a move on
 * its own — it only preselects).
 */

export type WorkspaceMoveDirection = "desktop_to_cloud" | "cloud_to_desktop";

export interface WorkspaceMoveInitial {
  direction: WorkspaceMoveDirection;
  destination: "new" | "existing";
  /** The project the menu was opened on, when the link names one. */
  projectIds: string[];
}

type Params = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * `undefined` when the link is not a move link, so the section keeps its
 * ordinary defaults.
 */
export function parseWorkspaceMoveParams(
  params: Params | undefined
): WorkspaceMoveInitial | undefined {
  const move = first(params?.move);
  if (move !== "desktop_to_cloud" && move !== "cloud_to_desktop") return undefined;

  const project = first(params?.project);
  const destination = first(params?.destination);

  return {
    direction: move,
    destination: destination === "new" ? "new" : "existing",
    projectIds: project ? [project] : [],
  };
}

/** The link the project menu opens. */
export function projectMoveEntryHref(projectId: string): string {
  const query = [
    "tab=data",
    "move=desktop_to_cloud",
    "destination=existing",
    `project=${encodeURIComponent(projectId)}`,
  ].join("&");
  return `/(app)/settings?${query}`;
}

/**
 * "Move to a cloud workspace…" only makes sense where the move can run: the
 * Electron shell (a cloud → desktop or desktop → cloud move is driven from the
 * machine), on a workspace that lives on this machine, signed in to Shogo Cloud
 * (otherwise there is no destination to move into).
 */
export function showsMoveProjectEntry({
  isDesktop,
  signedIn,
  activeWorkspaceIsCloud,
}: {
  isDesktop: boolean;
  signedIn: boolean;
  activeWorkspaceIsCloud: boolean;
}): boolean {
  return isDesktop && signedIn && !activeWorkspaceIsCloud;
}
