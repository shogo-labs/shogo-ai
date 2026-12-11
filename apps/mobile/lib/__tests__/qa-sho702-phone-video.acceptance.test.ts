// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-702 acceptance — an ordinary phone video reaches the composer, at the
 * quality it was shot.
 *
 * Russell's report was "I should be able to upload videos on mobile", and after
 * the first attempt he was explicit: no downscaling, a 500 MB file limit across
 * the app, and the real iOS bug is that the picker does not let him select a
 * video at all.
 *
 * So these drive the real picker module against the real ceiling: both pickers
 * ask for videos *and* let iOS fetch an iCloud-only asset, nothing forces a
 * transcode, a 60 s 4K original attaches untouched, and only a file past the
 * 500 MB ceiling is refused — before any upload starts.
 */

// @ts-ignore Bun resolves this module at test runtime; app tsconfig does not include Bun ambient types.
import { beforeEach, describe, expect, mock, test } from "bun:test"

const MB = 1024 * 1024

interface PickerOptions {
  mediaTypes?: unknown
  allowsMultipleSelection?: boolean
  selectionLimit?: number
  base64?: boolean
  shouldDownloadFromNetwork?: boolean
  videoExportPreset?: number
}

let libraryOptions: PickerOptions | null = null
let cameraOptions: PickerOptions | null = null
const libraryLaunches: PickerOptions[] = []
const cameraLaunches: PickerOptions[] = []
let libraryResult: unknown = { canceled: true, assets: [] }
let cameraResult: unknown = { canceled: true, assets: [] }
let libraryError: Error | null = null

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
  launchImageLibraryAsync: async (options: PickerOptions) => {
    libraryOptions = options
    libraryLaunches.push(options)
    if (libraryError) throw libraryError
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

/** A 60 s 4K iPhone clip as it comes off the phone: ~300 MB, no transcode. */
const FOUR_K_MINUTE_BYTES = 300 * MB

function videoAsset(overrides: Record<string, unknown> = {}) {
  return {
    uri: "file:///var/mobile/tmp/IMG_1234.MOV",
    type: "video",
    fileName: "IMG_1234.MOV",
    fileSize: FOUR_K_MINUTE_BYTES,
    mimeType: "video/quicktime",
    width: 3840,
    height: 2160,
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
  libraryError = null
})

describe("SHO-702 AC1 — a video can be selected, iCloud-only or not", () => {
  test("the library picker asks for videos and for iOS to fetch the asset", async () => {
    runAction("library")
    await settle()

    expect(libraryOptions?.mediaTypes).toEqual(["images", "videos"])
    // Without this an asset the phone has offloaded (the default "Optimize
    // iPhone Storage") fails inside the picker and looks unselectable.
    expect(libraryOptions?.shouldDownloadFromNetwork).toBe(true)
  })

  test("the camera picker does the same", async () => {
    runAction("camera")
    await settle()

    expect(cameraOptions?.mediaTypes).toEqual(["images", "videos"])
    expect(cameraOptions?.shouldDownloadFromNetwork).toBe(true)
  })

  test("a pick that fails explains itself instead of showing the bridge error", async () => {
    libraryError = new Error(
      "Calling the 'launchImageLibraryAsync' function has failed → Caused by: FailedToReadVideoSizeException",
    )

    const { files, errors } = runAction("library")
    await settle()

    expect(files).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("open it once in Photos so it downloads from iCloud")
  })
})

describe("SHO-702 AC2 — a minute of 4K video attaches at full quality", () => {
  test("nothing forces a transcode and the original is accepted", async () => {
    libraryResult = { canceled: false, assets: [videoAsset()] }

    const { files, errors } = runAction("library")
    await settle()

    expect(errors).toEqual([])
    expect(libraryOptions?.videoExportPreset).toBeUndefined()
    expect(files).toHaveLength(1)
    expect(files[0]!.size).toBe(FOUR_K_MINUTE_BYTES)
    expect(files[0]!.name).toBe("IMG_1234.MOV")
    expect(files[0]!.type).toBe("video/quicktime")
    // Streamed from disk, never base64: a 300 MB string would be a second copy.
    expect(files[0]!.dataUrl).toBe("")
    expect(files[0]!.uri).toBe("file:///var/mobile/tmp/IMG_1234.MOV")
  })

  test("the file's own container wins the name, not the asset's stale report", async () => {
    libraryResult = {
      canceled: false,
      assets: [
        videoAsset({
          fileName: "IMG_1234.MOV",
          uri: "file:///var/mobile/tmp/IMG_1234.mp4",
          mimeType: "video/quicktime",
        }),
      ],
    }

    const { files } = runAction("library")
    await settle()

    expect(files[0]!.name).toBe("IMG_1234.mp4")
    expect(files[0]!.type).toBe("video/mp4")
  })

  test("the composer's ceiling is the 500 MB the API enforces", () => {
    expect(TEAM_CHAT_CAP).toBe(500 * MB)
  })
})

describe("SHO-702 AC3 — a recorded clip attaches the same way", () => {
  test("the camera lands the recording in the composer, untranscoded", async () => {
    cameraResult = {
      canceled: false,
      assets: [
        videoAsset({
          uri: "file:///var/mobile/tmp/recording.MOV",
          fileName: null,
          fileSize: 120 * MB,
          duration: 20_000,
        }),
      ],
    }

    const { files, errors } = runAction("camera")
    await settle()

    expect(errors).toEqual([])
    expect(cameraOptions?.videoExportPreset).toBeUndefined()
    expect(files).toHaveLength(1)
    expect(files[0]!.type).toBe("video/quicktime")
    expect(files[0]!.size).toBe(120 * MB)
    // A capture has no name of its own, so the composer gives it one.
    expect(files[0]!.name).toMatch(/^video_.*\.MOV$/)
  })
})

describe("SHO-702 AC4 — over the ceiling says so, and nothing crashes", () => {
  test("a file past 500 MB is refused before any upload starts", async () => {
    libraryResult = {
      canceled: false,
      assets: [videoAsset({ fileSize: 520 * MB, duration: 120_000 })],
    }

    const { files, errors } = runAction("library")
    await settle()

    expect(files).toEqual([])
    expect(errors).toEqual(["Each file must be under 500 MB."])
    // Refused at pick time — one launch, no retry loop re-opening the picker.
    expect(libraryLaunches).toHaveLength(1)
  })

  test("exactly 500 MB is still accepted", async () => {
    libraryResult = { canceled: false, assets: [videoAsset({ fileSize: 500 * MB })] }

    const { files, errors } = runAction("library")
    await settle()

    expect(errors).toEqual([])
    expect(files).toHaveLength(1)
  })
})
