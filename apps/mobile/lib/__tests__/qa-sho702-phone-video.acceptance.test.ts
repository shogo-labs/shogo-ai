// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-702 acceptance — an ordinary phone video reaches the composer.
 *
 * Russell's report was "I should be able to upload videos on mobile". The
 * picker offering videos shipped in SHO-386; what still refused a real clip
 * was its size: iOS hands over the untouched 4K/1080p original unless it is
 * asked for an export preset, and team chat is capped at 50 MB.
 *
 * These drive the real picker module against that real ceiling so the three
 * parts of the fix stay tied together: the export asked for is one whose
 * measured minute fits, the exported file attaches under its own name and
 * type, and a video that still cannot fit is refused with the ceiling message
 * before anything is uploaded.
 */

// @ts-ignore Bun resolves this module at test runtime; app tsconfig does not include Bun ambient types.
import { beforeEach, describe, expect, mock, test } from "bun:test"

const MB = 1024 * 1024

interface PickerOptions {
  mediaTypes?: unknown
  allowsMultipleSelection?: boolean
  selectionLimit?: number
  base64?: boolean
  videoExportPreset?: number
}

let libraryOptions: PickerOptions | null = null
let cameraOptions: PickerOptions | null = null
/** Every launch, so a retry after a refused export is visible. */
const libraryLaunches: PickerOptions[] = []
const cameraLaunches: PickerOptions[] = []
let libraryResult: unknown = { canceled: true, assets: [] }
let cameraResult: unknown = { canceled: true, assets: [] }

mock.module("react-native", () => ({ Platform: { OS: "ios" } }))
mock.module("expo-file-system/legacy", () => ({
  EncodingType: { Base64: "base64" },
  getInfoAsync: async (uri: string) => ({
    exists: true,
    size: 8 * MB,
    isDirectory: false,
    uri,
  }),
  readAsStringAsync: async () => "",
}))
mock.module("expo-image-picker", () => ({
  VideoExportPreset: {
    Passthrough: 0,
    LowQuality: 1,
    MediumQuality: 2,
    HighestQuality: 3,
    H264_640x480: 4,
    H264_960x540: 5,
    H264_1280x720: 6,
    H264_1920x1080: 7,
    H264_3840x2160: 8,
    HEVC_1920x1080: 9,
    HEVC_3840x2160: 10,
  },
  launchImageLibraryAsync: async (options: PickerOptions) => {
    libraryOptions = options
    libraryLaunches.push(options)
    return libraryResult
  },
  launchCameraAsync: async (options: PickerOptions) => {
    cameraOptions = options
    cameraLaunches.push(options)
    return cameraResult
  },
  requestCameraPermissionsAsync: async () => ({ granted: true }),
}))

// The preload registers a stub under the resolved module path, so the real
// module has to be requested under a specifier that never collides with it.
const realPickerPath = "../native-attachment-picker.ts?qa-sho702"
const { executeNativeAttachAction } = (await import(
  realPickerPath
)) as typeof import("../native-attachment-picker")

const { NATIVE_VIDEO_EXPORT_MB_PER_MINUTE, NATIVE_VIDEO_EXPORT_PRESET } =
  (await import("../native-media-attachment")) as typeof import("../native-media-attachment")
const { clientUploadLimit } = (await import("../upload-limits")) as typeof import(
  "../upload-limits"
)

/** What the composer actually passes the picker in a cloud team workspace. */
const TEAM_CHAT_CAP = clientUploadLimit("team-chat") ?? Infinity

type Picked = {
  id: string
  dataUrl: string
  name: string
  type: string
  size: number
  uri?: string
  previewUrl?: string
}

function runAction(action: "library" | "camera") {
  const files: Picked[] = []
  const errors: string[] = []
  executeNativeAttachAction(action, {
    currentCount: 0,
    maxFiles: 5,
    maxFileSizeBytes: TEAM_CHAT_CAP,
    onFiles: (picked) => files.push(...(picked as Picked[])),
    onError: (message) => errors.push(message),
  })
  return { files, errors }
}

/** The picker resolves over a microtask chain; let it settle. */
async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0))
}

/** A 540p H.264 export of a 60 s iPhone clip, measured at 35.6 MB (QA, #2495). */
const EXPORTED_MINUTE_BYTES = 35.6 * MB

/** The same minute before the export was asked for: 1080p, 77.1 MB. */
const UNEXPORTED_MINUTE_BYTES = 77.1 * MB

function exportedAsset(overrides: Record<string, unknown> = {}) {
  return {
    uri: "file:///var/mobile/tmp/IMG_1234.mp4",
    type: "video",
    fileName: "IMG_1234.mp4",
    fileSize: EXPORTED_MINUTE_BYTES,
    mimeType: "video/mp4",
    width: 540,
    height: 960,
    duration: 60_000,
    ...overrides,
  }
}

beforeEach(() => {
  libraryOptions = null
  cameraOptions = null
  libraryResult = { canceled: true, assets: [] }
  cameraResult = { canceled: true, assets: [] }
  libraryLaunches.length = 0
  cameraLaunches.length = 0
})

describe("SHO-702 AC1 — a minute of phone video attaches in team chat", () => {
  test("the exported file attaches with its own name, type and size", async () => {
    libraryResult = { canceled: false, assets: [exportedAsset()] }

    const { files, errors } = runAction("library")
    await settle()

    expect(errors).toEqual([])
    expect(files).toHaveLength(1)
    expect(files[0]!.name).toBe("IMG_1234.mp4")
    expect(files[0]!.type).toBe("video/mp4")
    expect(files[0]!.size).toBe(EXPORTED_MINUTE_BYTES)
    // Streamed from disk, not base64: a 35 MB string would be a second copy.
    expect(files[0]!.dataUrl).toBe("")
    expect(files[0]!.uri).toBe("file:///var/mobile/tmp/IMG_1234.mp4")
  })

  test("a transcode's own file wins the name, not the asset's stale report", async () => {
    // iOS reports the asset as `IMG_1234.MOV` / video/quicktime while writing
    // the exported `.mp4` next to it; the message carries the file that is
    // actually uploaded, since the API stores `name` as the download filename.
    libraryResult = {
      canceled: false,
      assets: [
        exportedAsset({ fileName: "IMG_1234.MOV", mimeType: "video/quicktime" }),
      ],
    }

    const { files, errors } = runAction("library")
    await settle()

    expect(errors).toEqual([])
    expect(files[0]!.name).toBe("IMG_1234.mp4")
    expect(files[0]!.type).toBe("video/mp4")
  })

  test("the export the composer asks for is the one that fits the ceiling", async () => {
    expect(TEAM_CHAT_CAP).toBe(50 * MB)

    libraryResult = { canceled: true, assets: [] }
    runAction("library")
    await settle()

    const asked = libraryOptions?.videoExportPreset
    expect(asked).toBe(NATIVE_VIDEO_EXPORT_PRESET)

    const mbPerMinute =
      NATIVE_VIDEO_EXPORT_MB_PER_MINUTE[NATIVE_VIDEO_EXPORT_PRESET]
    expect(mbPerMinute).toBeGreaterThan(0)
    expect(mbPerMinute! * MB).toBeLessThan(TEAM_CHAT_CAP)
  })

  test("the preset is load-bearing: the same minute unexported is refused", async () => {
    libraryResult = {
      canceled: false,
      assets: [exportedAsset({ fileSize: UNEXPORTED_MINUTE_BYTES })],
    }

    const { files, errors } = runAction("library")
    await settle()

    expect(files).toEqual([])
    expect(errors).toEqual(["Each file must be under 50 MB."])
    // Refused at pick time, before any upload can start — and without a
    // retry loop re-opening the picker.
    expect(libraryLaunches).toHaveLength(1)
  })
})

describe("SHO-702 AC2 — a recorded clip attaches the same way", () => {
  test("the camera records, exports, and lands in the composer", async () => {
    cameraResult = {
      canceled: false,
      assets: [
        exportedAsset({
          uri: "file:///var/mobile/tmp/recording.mp4",
          fileName: null,
          fileSize: 12 * MB,
          duration: 20_000,
        }),
      ],
    }

    const { files, errors } = runAction("camera")
    await settle()

    expect(errors).toEqual([])
    expect(cameraOptions?.videoExportPreset).toBe(NATIVE_VIDEO_EXPORT_PRESET)
    expect(files).toHaveLength(1)
    expect(files[0]!.type).toBe("video/mp4")
    expect(files[0]!.size).toBe(12 * MB)
    expect(files[0]!.uri).toBe("file:///var/mobile/tmp/recording.mp4")
  })
})

describe("SHO-702 AC3 — over the ceiling says so, and nothing crashes", () => {
  test("a two-minute export is refused with the ceiling, nothing attached", async () => {
    libraryResult = {
      canceled: false,
      assets: [exportedAsset({ fileSize: 71 * MB, duration: 120_000 })],
    }

    const { files, errors } = runAction("library")
    await settle()

    expect(files).toEqual([])
    expect(errors).toEqual(["Each file must be under 50 MB."])
  })
})
