// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-630 — a `file://` share is read from the machine that minted it.
 *
 * The rule, in one table: a phone and a browser never have the file; the
 * desktop has it only for the workspaces it hosts, and relays every other one
 * to the cloud. Windows drive paths are absolute too.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { sharedFileAgentBase, sharedFileIsRemote, sharedFileRoute } from "../shared-file-url";
import { _resetWorkspaceRouteForTests, setCloudWorkspacesState } from "../workspace-route";

const API = "http://localhost:8002";
const AGENT = `${API}/api/workspaces/ws-1/agent-proxy`;

/** The desktop knows this workspace lives in the cloud, so it relays its calls. */
function desktopRelaying(id = "ws-1") {
  setCloudWorkspacesState({
    signedIn: true,
    cloudUrl: "https://studio.shogo.ai",
    reachable: true,
    user: null,
    workspaces: [{ id, name: "Team", slug: "team", kind: "team" }],
  });
}

afterEach(() => {
  setCloudWorkspacesState({
    signedIn: false,
    cloudUrl: null,
    reachable: true,
    user: null,
    workspaces: [],
  });
  _resetWorkspaceRouteForTests();
});

function local(href: string, path?: string | null) {
  return { kind: "local" as const, href, path };
}

const MAC_PATH = "/Users/me/Library/Application Support/Shogo/out/photo.png";
const WIN_PATH = "C:/Users/russell/Pictures/clip.mp4";

describe("sharedFileIsRemote", () => {
  test("a phone or a browser never has the file", () => {
    expect(sharedFileIsRemote({ localMode: false })).toBe(true);
    expect(sharedFileIsRemote({})).toBe(true);
  });

  test("a local build has the workspaces it hosts, and relays the rest", () => {
    expect(sharedFileIsRemote({ localMode: true, cloudWorkspace: false })).toBe(false);
    expect(sharedFileIsRemote({ localMode: true, cloudWorkspace: true })).toBe(true);
  });

  test("a local-mode build with no desktop bridge still has the file (SHO-492)", () => {
    // The web build served by this machine's own API: no `window.shogoDesktop`,
    // but `/api/local-files` is answered by the disk the link names. Calling
    // "no bridge" remote sent this build to an agent route nothing served.
    expect(sharedFileIsRemote({ localMode: true })).toBe(false);
  });
});

describe("sharedFileAgentBase", () => {
  test("prefers the chat's own runtime", () => {
    expect(sharedFileAgentBase({ agentUrl: `${AGENT}/`, workspaceId: "ws-9", apiUrl: API })).toBe(AGENT);
  });

  test("derives the workspace's agent proxy when the chat has no runtime", () => {
    expect(sharedFileAgentBase({ workspaceId: "ws-1", apiUrl: API })).toBe(AGENT);
  });

  test("nothing to derive from answers null", () => {
    expect(sharedFileAgentBase({ apiUrl: API })).toBeNull();
    expect(sharedFileAgentBase({})).toBeNull();
  });
});

describe("sharedFileRoute", () => {
  const route = local(`/api/local-files?path=${encodeURIComponent(MAC_PATH)}`, MAC_PATH);

  test("a phone reads a Mac path from the workspace runtime", () => {
    expect(sharedFileRoute(route, { agentUrl: AGENT, localMode: false })).toEqual({
      url: `${AGENT}/agent/workspace/download//Users/me/Library/Application%20Support/Shogo/out/photo.png`,
      remote: true,
    });
  });

  test("a browser with no agentUrl still reaches the workspace's own proxy", () => {
    expect(sharedFileRoute(route, { workspaceId: "ws-1", localMode: false, apiUrl: API })).toEqual({
      url: `${AGENT}/agent/workspace/download//Users/me/Library/Application%20Support/Shogo/out/photo.png`,
      remote: true,
    });
  });

  test("the desktop relays a cloud workspace's file through /api/cloud/<ws>", () => {
    desktopRelaying("ws-1");
    const resolved = sharedFileRoute(route, {
      workspaceId: "ws-1",
      localMode: true,
      cloudWorkspace: true,
      apiUrl: API,
    });
    expect(resolved?.remote).toBe(true);
    expect(resolved?.url).toBe(
      `${API}/api/cloud/ws-1/workspaces/ws-1/agent-proxy/agent/workspace/download//Users/me/Library/Application%20Support/Shogo/out/photo.png`,
    );
  });

  test("a local-mode build without a bridge keeps its own /api/local-files", () => {
    // `e2e/local/chat-local-file-links` renders exactly this shape (SHO-492):
    // local-mode web, no bridge, a workspace this machine hosts.
    expect(
      sharedFileRoute(route, { workspaceId: "local-1", localMode: true, apiUrl: API }),
    ).toEqual({ url: `${API}/api/local-files?path=${encodeURIComponent(MAC_PATH)}`, remote: false });
  });

  test("the desktop keeps its own /api/local-files for a workspace it hosts", () => {
    expect(
      sharedFileRoute(route, { workspaceId: "local-1", localMode: true, cloudWorkspace: false, apiUrl: API }),
    ).toEqual({ url: `${API}/api/local-files?path=${encodeURIComponent(MAC_PATH)}`, remote: false });
  });

  test("a Windows path from a Windows host is a drive path, not a doubled separator", () => {
    const win = local(`/api/local-files?path=${encodeURIComponent(WIN_PATH)}`, WIN_PATH);
    expect(sharedFileRoute(win, { agentUrl: AGENT, localMode: false })?.url).toBe(
      `${AGENT}/agent/workspace/download/C%3A/Users/russell/Pictures/clip.mp4`,
    );
    desktopRelaying("ws-1");
    expect(
      sharedFileRoute(win, {
        workspaceId: "ws-1",
        localMode: true,
        cloudWorkspace: true,
        apiUrl: API,
      })?.url,
    ).toBe(
      `${API}/api/cloud/ws-1/workspaces/ws-1/agent-proxy/agent/workspace/download/C%3A/Users/russell/Pictures/clip.mp4`,
    );
  });

  test("backslashes are one path space", () => {
    const win = local(`/api/local-files?path=${encodeURIComponent("C:\\Users\\me\\a b.png")}`);
    expect(sharedFileRoute(win, { agentUrl: AGENT, localMode: false })?.url).toBe(
      `${AGENT}/agent/workspace/download/C%3A/Users/me/a%20b.png`,
    );
  });

  test("a file:// href resolves the same as the rewritten /api/local-files one", () => {
    expect(sharedFileRoute(local(`file://${MAC_PATH}`), { agentUrl: AGENT, localMode: false })?.url).toBe(
      `${AGENT}/agent/workspace/download//Users/me/Library/Application%20Support/Shogo/out/photo.png`,
    );
  });

  test("a remote file with nothing to fetch it from has no route", () => {
    expect(sharedFileRoute(route, { localMode: false })).toBeNull();
  });

  test("a share token or a stored attachment is not this resolver's job", () => {
    expect(sharedFileRoute({ kind: "share", href: "/api/f/tok" }, { localMode: false })).toBeNull();
    expect(
      sharedFileRoute({ kind: "stored", href: "/api/chat-attachments/k/a.png" }, { localMode: false }),
    ).toBeNull();
  });
});
