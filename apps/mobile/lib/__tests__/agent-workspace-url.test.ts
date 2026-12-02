// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from "bun:test";
import { buildAgentWorkspaceAbsoluteUrl, buildAgentWorkspaceUrl } from "../agent-workspace-url";

describe("buildAgentWorkspaceUrl", () => {
  test("encodes each workspace path segment without encoding separators", () => {
    expect(
      buildAgentWorkspaceUrl(
        "https://agent.example/api/",
        "images/My generated image #1.png",
      ),
    ).toBe(
      "https://agent.example/api/agent/workspace/download/images/My%20generated%20image%20%231.png",
    );
  });

  test("normalizes empty path separators", () => {
    expect(
      buildAgentWorkspaceUrl("https://agent.example", "/images/a.png/"),
    ).toBe("https://agent.example/agent/workspace/download/images/a.png");
  });
});

describe("buildAgentWorkspaceAbsoluteUrl (SHO-625)", () => {
  test("keeps the path absolute with the doubled separator the route strips", () => {
    // `/agent/workspace/download/` + `/Users/…` — the runtime removes only
    // `/agent/workspace/download/`, so the file stays an absolute in-root path
    // instead of becoming `<root>/Users/…`.
    expect(
      buildAgentWorkspaceAbsoluteUrl(
        "https://api.test/api/workspaces/ws-1/agent-proxy/",
        "/Users/me/Application Support/photo #1.png",
      ),
    ).toBe(
      "https://api.test/api/workspaces/ws-1/agent-proxy/agent/workspace/download//Users/me/Application%20Support/photo%20%231.png",
    );
  });
});

describe("buildAgentWorkspaceAbsoluteUrl — a Windows host (SHO-630)", () => {
  test("a drive path carries its own anchor: no doubled separator", () => {
    // `//C:/…` would resolve to `\\C:\…` on win32 — a path no runtime can open.
    // The drive letter is the anchor, and `:` is encoded so the route still
    // reads one segment.
    expect(
      buildAgentWorkspaceAbsoluteUrl(
        "https://api.test/api/workspaces/ws-1/agent-proxy",
        "C:/Users/Russell/My Pictures/clip 1.mp4",
      ),
    ).toBe(
      "https://api.test/api/workspaces/ws-1/agent-proxy/agent/workspace/download/C%3A/Users/Russell/My%20Pictures/clip%201.mp4",
    );
  });

  test("backslashes are normalised to the URL's separators", () => {
    expect(
      buildAgentWorkspaceAbsoluteUrl("https://api.test/a", "C:\\Users\\me\\out.png"),
    ).toBe("https://api.test/a/agent/workspace/download/C%3A/Users/me/out.png");
  });
});
