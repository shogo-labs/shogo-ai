// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Let the app open as many connections to its own local API as it needs.
 *
 * Chromium allows six HTTP/1.1 connections per host, shared by every window.
 * Each running chat that has been opened in a project holds one for its live
 * reply, so six running chats took them all: forking, sending or opening a
 * chat then waited, with no error, until one of them finished.
 *
 * The limit protects remote servers; this one is on the same machine. A switch
 * cannot name a port, so other local servers, such as a previewed dev server,
 * are covered too. Cloud hosts keep the limit and do not need this: they are
 * reached over HTTPS, where HTTP/2 carries many requests on one connection.
 *
 * Call this before the app is ready.
 */
export const LOCAL_API_HOST = 'localhost'
/** The chat in the Shogo IDE window is served from, and calls, this address. */
export const IDE_CHAT_HOST = '127.0.0.1'

export function liftLocalConnectionLimit(commandLine: {
  appendSwitch: (name: string, value: string) => void
}): void {
  commandLine.appendSwitch('ignore-connections-limit', `${LOCAL_API_HOST},${IDE_CHAT_HOST}`)
}
