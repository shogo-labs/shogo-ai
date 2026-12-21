// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * `build-runtime-rootfs.sh` must not leave a multi-GB `rootfs.tar` behind when
 * it fails (SHO-271).
 *
 * The tar was only removed on the success path at the very end of the script.
 * A failed `docker export` (disk full, image gone) or a failed extract exited
 * with `set -e` while the tar sat in `$WORKDIR` — several GB per attempt on a
 * disk that was failing precisely because it was full. This runs the real
 * script against a fake `docker` and asserts the EXIT trap cleans up.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const SCRIPT = resolve(import.meta.dir, '..', '..', 'scripts', 'metal-agent', 'build-runtime-rootfs.sh')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rootfs-script-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A `docker` that pulls and creates fine, then fails the export. */
function fakeDocker(bin: string, failOn: 'export' | 'none'): void {
  writeFileSync(
    join(bin, 'docker'),
    `#!/usr/bin/env bash
echo "$@" >> "${join(bin, 'docker.log')}"
case "$1" in
  info) exit 0 ;;
  pull) exit 0 ;;
  create) echo fake-container-id ;;
  export)
    # A partial tar, exactly what a disk-full export leaves behind. The output
    # path follows -o; writing to $3 instead littered a file called "-o" into
    # whatever directory the suite ran from.
    out=""; prev=""
    for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done
    printf 'partial' > "$out"
    ${failOn === 'export' ? 'exit 1' : 'exit 0'} ;;
  rm|rmi) exit 0 ;;
  images) exit 0 ;;
  image) exit 0 ;;
  container) exit 0 ;;
  *) exit 0 ;;
esac
`,
  )
  chmodSync(join(bin, 'docker'), 0o755)
  writeFileSync(join(bin, 'systemctl'), '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(join(bin, 'systemctl'), 0o755)
  // e2fsprogs is a hard dependency of the script and absent from a dev mac; the
  // contract tests only need the names to exist here.
  for (const t of ['mkfs.ext4', 'debugfs']) {
    writeFileSync(join(bin, t), '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(join(bin, t), 0o755)
  }
}

function run(failOn: 'export' | 'none') {
  const bin = join(dir, 'bin')
  const work = join(dir, 'work')
  mkdirSync(bin, { recursive: true })
  mkdirSync(work, { recursive: true })
  fakeDocker(bin, failOn)
  const res = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      WORKDIR: work,
      OUT: join(dir, 'img', 'rootfs.ext4'),
      RUNTIME_IMAGE: 'registry.test/shogo/shogo-runtime:staging-test',
      DOCKER_CONFIG: dir,
    },
  })
  return { res, work }
}

describe('build-runtime-rootfs.sh', () => {
  test('a failed export leaves no rootfs.tar in $WORKDIR', () => {
    const { res, work } = run('export')
    expect(res.status).not.toBe(0)
    const left = readdirSync(work)
    expect(left).not.toContain('rootfs.tar')
    // The partial tar the export wrote, and the staging image, are gone too.
    expect(left.filter((f) => f.startsWith('rootfs.ext4.new'))).toEqual([])
  })

  test('the export container carries the label image-gc prunes by', () => {
    const { res } = run('export')
    expect(res.status).not.toBe(0)
    const log = readFileSync(join(dir, 'bin', 'docker.log'), 'utf8')
    expect(log).toContain('create --label shogo-rootfs-build=1')
  })

  test('a failed export leaves no per-run build directory behind', () => {
    const { work } = run('export')
    // The tar lives in $WORKDIR/build.XXXXXX now, so a failed run must take the
    // whole directory with it rather than just the tar.
    expect(readdirSync(work).filter((f) => f.startsWith('build.'))).toEqual([])
  })
})

/**
 * The gate that decides whether an image may go live reads the ext4 file with
 * debugfs. A mountpoint cannot stand in for it — on staging (SHO-549) an image
 * with no fc-init passed the mountpoint check, shipped, and every cold boot on
 * the host panicked in the kernel with
 * `Requested init /usr/local/bin/fc-init failed (error -2)`.
 */
const FC_INIT = String.raw`#!/bin/bash
ulimit -n 1048576 2>/dev/null || ulimit -n 65536 2>/dev/null || true
printf '127.0.0.1\tlocalhost\n' >> /etc/hosts
echo 'nameserver 10.0.0.1' > /etc/resolv.conf
STACK_LOWER=""
SC_DEV=$(blkid -L shogo-stackcache 2>/dev/null || true)
WS_DEV=$(blkid -L shogo-ws)
resize2fs "$WS_DEV" >/dev/null 2>&1 || true
exec /entrypoint.sh
`

describe('build-runtime-rootfs.sh shipped-image gate', () => {
  /**
  * A fake `debugfs`: `missing` paths do not exist, `notExec` paths are present
  * but mode 0644, everything else is present and executable.
  */
  function runGate(missing: string[], notExec: string[] = []) {
    const bin = join(dir, 'bin')
    const img = join(dir, 'runtime.ext4')
    const fixture = join(dir, 'fc-init.fixture')
    const log = join(dir, 'debugfs.log')
    mkdirSync(bin, { recursive: true })
    writeFileSync(img, 'stand-in for the ext4 bytes')
    writeFileSync(fixture, FC_INIT)
    writeFileSync(
      join(bin, 'debugfs'),
      `#!/usr/bin/env bash
cmd=""; img=""
while [ $# -gt 0 ]; do
  case "$1" in
    -R) cmd="$2"; shift 2 ;;
    *) img="$1"; shift ;;
  esac
done
echo "$img|$cmd" >> "${log}"
case "$cmd" in
  "cat /usr/local/bin/fc-init") cat "${fixture}"; exit 0 ;;
  "cat /etc/gitconfig") printf '[safe]\\n\\tdirectory = *\\n'; exit 0 ;;
  stat*)
    for m in ${missing.join(' ')}; do
      [ "stat $m" = "$cmd" ] && { echo "debugfs: File not found by ext2_lookup" >&2; exit 1; }
    done
    for m in ${notExec.join(' ')}; do
      [ "stat $m" = "$cmd" ] && { echo "Inode: 4242   Type: regular    Mode:  0644   Flags: 0x0"; exit 0; }
    done
    echo "Inode: 4242   Type: regular    Mode:  0755   Flags: 0x0"
    exit 0 ;;
esac
exit 1
`,
    )
    chmodSync(join(bin, 'debugfs'), 0o755)
    const res = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, VERIFY_ROOTFS_IMAGE_ONLY: img },
    })
    return { res, log, img }
  }

  test('passes an image that carries its guest init', () => {
    const { res, log, img } = runGate([])
    expect(res.stdout).not.toContain('CONTRACT:')
    expect(res.status).toBe(0)
    // Answered from the file it was given, with nothing mounted.
    expect(readFileSync(log, 'utf8')).toContain(`${img}|stat /usr/local/bin/fc-init`)
  })

  test('refuses an image with no /usr/local/bin/fc-init', () => {
    const { res } = runGate(['/usr/local/bin/fc-init'])
    expect(res.status).not.toBe(0)
    expect(res.stdout).toContain('/usr/local/bin/fc-init missing or not executable in the staged image')
    expect(res.stdout).toContain('panics at boot')
  })

  test('refuses an image without the entrypoint or the workspace tools', () => {
    const { res } = runGate(['/entrypoint.sh', '/sbin/resize2fs', '/usr/sbin/resize2fs', '/sbin/fsfreeze', '/usr/sbin/fsfreeze'])
    expect(res.status).not.toBe(0)
    expect(res.stdout).toContain('/entrypoint.sh missing or not executable in the staged image')
    expect(res.stdout).toContain('resize2fs missing or not executable in the staged image')
    expect(res.stdout).toContain('fsfreeze missing or not executable in the staged image')
  })

  test('a present but non-executable tool is a contract failure, not a pass', () => {
    // verify_rootfs on the mount demanded -x for blkid/resize2fs/fsfreeze; a
    // presence-only image gate would let a 0644 tool through in exactly the
    // overlap case this gate exists for (QA round 1 on SHO-549).
    // Both spellings: the real image resolves /sbin to /usr/sbin, so a 0644
    // /usr/sbin/fsfreeze is 0644 through either path.
    const { res } = runGate([], ['/sbin/fsfreeze', '/usr/sbin/fsfreeze'])
    expect(res.status).not.toBe(0)
    expect(res.stdout).toContain('fsfreeze missing or not executable in the staged image')
  })
})

/**
 * STACK_CACHE=1 builds the shared read-only stack-cache drive (SHO-650) — the
 * expo-app / expo-three bun cache that used to be prewarmed into the runtime
 * image, so every VM carried ~1.5 GB of it. The drive is built beside the rootfs
 * image and paired with it by generation, so the two facts that matter are (a)
 * only /opt/stack-cache is exported and the artifact carries a `bun` tree, and
 * (b) a build that produces no cache ships nothing and leaves no `.new` file.
 */
describe('build-runtime-rootfs.sh STACK_CACHE=1', () => {
  function runStackCache(opts: { withBun?: boolean } = {}) {
    const bin = join(dir, 'bin')
    const work = join(dir, 'work')
    const img = join(dir, 'img')
    const src = join(dir, 'src', 'opt', 'stack-cache', 'bun')
    // The no-bun case still has to be a VALID tar: an image whose
    // /opt/stack-cache holds something other than the cache. (An empty stream is
    // a tar error on Linux, which would fail the pipeline instead of the check.)
    const stale = join(dir, 'stale', 'opt', 'stack-cache', 'src')
    const tar = join(dir, 'cache.tar')
    const staleTar = join(dir, 'stale.tar')
    mkdirSync(bin, { recursive: true })
    mkdirSync(work, { recursive: true })
    mkdirSync(img, { recursive: true })
    mkdirSync(src, { recursive: true })
    mkdirSync(stale, { recursive: true })
    writeFileSync(join(src, 'pkg'), 'a cached tarball')
    writeFileSync(join(stale, 'leftover'), 'build scaffolding')
    spawnSync('tar', ['-cf', tar, '-C', join(dir, 'src'), 'opt'], { encoding: 'utf8' })
    spawnSync('tar', ['-cf', staleTar, '-C', join(dir, 'stale'), 'opt'], { encoding: 'utf8' })

    writeFileSync(
      join(bin, 'docker'),
      `#!/usr/bin/env bash
echo "$@" >> "${join(bin, 'docker.log')}"
case "$1" in
  info|pull|image) exit 0 ;;
  run)
    case "$*" in
      *"--entrypoint du"*) echo "1500000000	/opt/stack-cache"; exit 0 ;;
      *"--entrypoint /bin/tar"*) cat "${opts.withBun === false ? staleTar : tar}"; exit 0 ;;
    esac
    exit 0 ;;
esac
exit 0
`,
    )
    chmodSync(join(bin, 'docker'), 0o755)
    // The loop mount / mkfs / truncate need a Linux host; the contract here is
    // what the script writes into the artifact and where it puts it.
    writeFileSync(
      join(bin, 'truncate'),
      '#!/usr/bin/env bash\nfor a in "$@"; do last="$a"; done\n: > "$last"\n',
    )
    writeFileSync(join(bin, 'mount'), '#!/usr/bin/env bash\nexit 0\n')
    writeFileSync(join(bin, 'umount'), '#!/usr/bin/env bash\nexit 0\n')
    writeFileSync(join(bin, 'mkfs.ext4'), '#!/usr/bin/env bash\nexit 0\n')
    writeFileSync(
      join(bin, 'debugfs'),
      `#!/usr/bin/env bash
echo "$@" >> "${join(bin, 'debugfs.log')}"
case "$*" in
  *"stat /bun"*) echo "Inode: 4242   Type: directory    Mode:  0755"; exit 0 ;;
esac
exit 1
`,
    )
    writeFileSync(join(bin, 'systemctl'), '#!/usr/bin/env bash\nexit 0\n')
    for (const t of ['truncate', 'mount', 'umount', 'mkfs.ext4', 'debugfs', 'systemctl']) {
      chmodSync(join(bin, t), 0o755)
    }

    const res = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        STACK_CACHE: '1',
        STACK_CACHE_IMAGE: 'registry.test/shogo/shogo-runtime:staging-stackcache-multiarch-abc',
        WORKDIR: work,
        OUT: join(img, 'rootfs.ext4'),
        DOCKER_CONFIG: dir,
      },
    })
    return { res, img, work, bin }
  }

  test('exports only /opt/stack-cache into a labelled drive beside the rootfs', () => {
    const { res, img, bin } = runStackCache()
    expect(res.status).toBe(0)
    // Built beside the rootfs image, under the name self-update.ts pairs with it.
    expect(existsSync(join(img, 'stack-cache.ext4'))).toBe(true)
    const log = readFileSync(join(bin, 'docker.log'), 'utf8')
    expect(log).toContain('pull registry.test/shogo/shogo-runtime:staging-stackcache-multiarch-abc')
    // Only that subtree is streamed out of the ~14 GB image.
    expect(log).toContain('--entrypoint /bin/tar')
    expect(log).toContain('opt/stack-cache')
    // The label is how fc-init finds the drive; device order is not a contract.
    expect(res.stdout).toContain('label shogo-stackcache')
    expect(res.stdout).toContain('METAL_STACK_CACHE=')
    // The child gets 60s (runStackCache); bun's 5s default killed it on a loaded
    // runner, so the test failed as a timeout rather than on the script's exit.
  }, 60_000)

  test('refuses to ship a drive with no bun tree, and leaves nothing behind', () => {
    const { res, img, work } = runStackCache({ withBun: false })
    expect(res.status).not.toBe(0)
    expect(res.stdout).toContain('served no /opt/stack-cache/bun')
    expect(existsSync(join(img, 'stack-cache.ext4'))).toBe(false)
    expect(readdirSync(img).filter((f) => f.startsWith('stack-cache'))).toEqual([])
    expect(readdirSync(work).filter((f) => f.startsWith('stack-cache.'))).toEqual([])
  })

  test('the shipped drive is gated with debugfs, not a mountpoint', () => {
    const { res, bin } = runStackCache()
    expect(res.status).toBe(0)
    expect(readFileSync(join(bin, 'debugfs.log'), 'utf8')).toContain('stat /bun')
  })
})

/**
 * The guest init the build script generates is where the stack cache is actually
 * merged into bun's cache — `check_fc_init` only proves the lines exist, not that
 * they do the right thing. So take the generated body, unescape it exactly as the
 * heredoc would, and RUN it against stubbed mount/blkid: the two-lowerdir overlay,
 * the branch where the workspace drive fails to mount, and the no-workspace-drive
 * branch this class has always taken (a host that silently loses the cache there
 * is exactly the regression SHO-650 could introduce).
 */
describe('generated fc-init drive + overlay behaviour', () => {
  /** The fc-init body, unescaped as bash would leave it in the guest. */
  function fcInitBody(): string {
    const script = readFileSync(SCRIPT, 'utf8')
    const start = script.indexOf('<<INIT\n')
    const end = script.indexOf('\nINIT\n', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    return script
      .slice(start + '<<INIT\n'.length, end)
      .replace(/\\\\\n/g, '\\\n')
      .replace(/\\\$/g, '$')
      .replace(/\\`/g, '`')
  }

  function runInit(opts: { workspace: boolean; stackCache: boolean; mountFails?: boolean }) {
    const log = join(dir, 'mount.log')
    const body = join(dir, 'fc-init.body')
    const runner = join(dir, 'run.sh')
    // The mount POINT has to exist for real: the init only merges the cache when
    // /opt/stack-cache/bun is there. Nothing else is mounted for real, so the
    // mount point is the one path the sandbox has to provide.
    const scRoot = join(dir, 'opt', 'stack-cache')
    mkdirSync(join(scRoot, 'bun'), { recursive: true })
    writeFileSync(body, fcInitBody().replaceAll('/opt/stack-cache', scRoot))
    writeFileSync(log, '')
    writeFileSync(
      runner,
      `#!/bin/bash
LOG="${log}"
mkdir() { :; }
rm() { :; }
ln() { :; }
chown() { :; }
umount() { :; }
mount() {
  ${opts.mountFails ? 'case "$*" in *" /data") return 1 ;; esac' : ''}
  echo "MOUNT $*" >> "$LOG"
}
blkid() {
  case "$*" in
    *shogo-ws*) ${opts.workspace ? 'echo /dev/vdws' : 'return 2'} ;;
    *shogo-stackcache*) ${opts.stackCache ? 'echo /dev/vdsc' : 'return 2'} ;;
  esac
}
. "${body}"
`,
    )
    chmodSync(runner, 0o755)
    const res = spawnSync('bash', [runner], { encoding: 'utf8', timeout: 30_000 })
    return { res, log: readFileSync(log, 'utf8') }
  }

  test('with both drives, bun cache gets TWO read-only lowerdirs and writes to the workspace drive', () => {
    const sc = join(dir, 'opt', 'stack-cache', 'bun')
    const { log } = runInit({ workspace: true, stackCache: true })
    expect(log).toContain(`lowerdir=/app/.bun/cache:${sc}`)
    expect(log).toContain('upperdir=/data/overlay/_bun_cache/upper')
    // The other caches keep a single lowerdir — only bun's is merged.
    expect(log).toContain('lowerdir=/app/.npm,upperdir=/data/overlay/_npm/upper')
    expect(log).toContain('-t ext4 -o ro,noatime /dev/vdsc')
  })

  test('without a workspace drive, the stack cache is still merged (upper on the rootfs)', () => {
    const sc = join(dir, 'opt', 'stack-cache', 'bun')
    const { log } = runInit({ workspace: false, stackCache: true })
    expect(log).toContain(`lowerdir=/app/.bun/cache:${sc}`)
    expect(log).toContain('upperdir=/app/.overlay/_bun_cache/upper')
    // No workspace drive means no drive-backed caches to overlay.
    expect(log).not.toContain('/data/overlay')
  })

  test('a workspace drive that fails to mount still merges the stack cache', () => {
    const sc = join(dir, 'opt', 'stack-cache', 'bun')
    const { log } = runInit({ workspace: true, stackCache: true, mountFails: true })
    expect(log).toContain(`lowerdir=/app/.bun/cache:${sc}`)
    expect(log).toContain('upperdir=/app/.overlay/_bun_cache/upper')
  })

  test('a host with no stack cache overlays exactly what it did before', () => {
    const { log } = runInit({ workspace: true, stackCache: false })
    expect(log).toContain('lowerdir=/app/.bun/cache,upperdir=/data/overlay/_bun_cache/upper')
    expect(log).not.toContain('stack-cache/bun')
    expect(log).toContain('lowerdir=/app/.npm')
  })

  test('no drives at all mounts no overlay', () => {
    const { log } = runInit({ workspace: false, stackCache: false })
    expect(log).not.toContain('-t overlay')
  })
})
