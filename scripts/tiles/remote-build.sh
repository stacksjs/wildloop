#!/usr/bin/env bash
# Runs ON the temporary build server that scripts/tiles/build-planet.ts rents.
#
# Builds the OpenMapTiles-schema planet with planetiler, checks it with ts-maps'
# own PMTiles reader and decoder, uploads it to R2 under a dated key, and only
# then publishes tiles.json pointing at it.
#
# Nothing waits on this machine. It reports to the bucket instead: a heartbeat,
# independent of this script, writes _builds/<version>/status.json every five
# minutes with the state, the log's tail and the machine's disk and memory.
# The hourly `check` job reads that through tiles.wildloop.org. The machine
# terminates itself once it has reported a final state (EC2 is told to treat
# a shutdown as termination), and the check terminates it if it never does.
#
# Expects /root/tiles/tiles.env (written over SSH, never in user data) with:
#   R2_ENDPOINT R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET
#   TILES_PUBLIC_URL VERSION TS_MAPS_VERSION [SMOKE] [OSM_URL]
set -euo pipefail

cd /root/tiles
set -a
# shellcheck disable=SC1091
source ./tiles.env
set +a
: "${TS_MAPS_VERSION:?TS_MAPS_VERSION must be set: the launcher passes the version package.json pins}"
echo $$ > build.pid

# The step this build is on, in the log and in /root/tiles/STEP, which report.ts puts in
# the status record: a failure says where it happened after the machine is gone.
step() {
  echo "==> $1"
  echo "$1" > /root/tiles/STEP 2>/dev/null || true
}

# Whatever happens, this machine is gone within twelve hours: a shutdown from
# inside terminates it. The check job terminates it far sooner.
shutdown -P +720 >/dev/null 2>&1 || true

# Packages first: Bun's installer needs unzip, which the cloud image lacks, and
# apt is locked until cloud-init has finished its own first-boot run. Until Bun
# is in, this machine cannot report; the check job allows it an hour of
# silence for exactly this stretch.
step "packages"
cloud-init status --wait >/dev/null 2>&1 || true
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq unzip curl mdadm openjdk-21-jre-headless >/dev/null
if ! command -v bun >/dev/null; then
  curl -fsSL https://bun.sh/install | bash >/dev/null
fi
export PATH="$HOME/.bun/bin:$PATH"
BUN="$(command -v bun)"

# The work goes on the instance's own NVMe drives: the planet download,
# planetiler's node map and feature storage, and the archive are several
# hundred gigabytes together, and the node map is read at random billions of
# times. Two drives are striped into one. A machine without instance storage
# works on its root disk.
mapfile -t drives < <(lsblk -dn -o NAME,MODEL | awk '/Instance Storage/ { print "/dev/" $1 }')
if [ "${#drives[@]}" -ge 2 ]; then
  mdadm --create /dev/md0 --level=0 --raid-devices="${#drives[@]}" "${drives[@]}" --force --run >/dev/null 2>&1
  device=/dev/md0
elif [ "${#drives[@]}" -eq 1 ]; then
  device="${drives[0]}"
else
  device=''
fi
if [ -n "$device" ]; then
  # Ephemeral scratch NVMe: drop the 5% root-reserved blocks (~190 GB on 3.8 TB)
  # and disable write barriers for faster mmap/temp I/O.
  mkfs.ext4 -q -F -m 0 -E nodiscard "$device"
  mkdir -p /mnt/work
  mount -o noatime,nodiratime,barrier=0,commit=60 "$device" /mnt/work
  WORKDIR=/mnt/work/tiles
else
  WORKDIR=/root/tiles/work
fi
echo "==> working in $WORKDIR ($(df -h "$(dirname "$WORKDIR")" | awk 'NR==2 { print $2 }'))"
mkdir -p "$WORKDIR/tmp"
export WORKDIR

# The heartbeat outlives anything this script does, including dying: it runs
# detached, never with `set -e`, and writes only to the bucket. `auto` reports
# FAILED on its own when this script's process is gone without saying so.
setsid nohup bash -c "while true; do '$BUN' /root/tiles/report.ts auto >/dev/null 2>&1; sleep 300; done" >/dev/null 2>&1 < /dev/null &

# Absolute paths throughout: the build changes directory, and a relative
# report.ts once meant a failure after `cd "$WORKDIR"` could not be reported.
# The final record goes up before the machine shuts down, with the step and
# the log's tail: once it is gone, that record is all the check and the alert
# have. Tried three times, so one failed write to R2 does not lose it; if all
# fail, the record stays RUNNING, falls silent and fails the check anyway.
finish() {
  echo "$1" > /root/tiles/STATUS 2>/dev/null || true
  for attempt in 1 2 3; do
    if "$BUN" /root/tiles/report.ts "$1"; then
      break
    fi
    echo "status report failed (attempt $attempt)"
    sleep 10
  done
  # Reported; nothing left for this machine to do. Terminates it.
  shutdown -h +1 >/dev/null 2>&1 || true
}
trap 'echo "build failed in step \"$(cat /root/tiles/STEP 2>/dev/null)\" at line $LINENO"; finish FAILED' ERR
"$BUN" /root/tiles/report.ts RUNNING || true

# Prove the upload path before spending hours building something to upload:
# write, read back and delete a small object through R2's S3 endpoint with the
# credentials publish.ts will use. A bad key, a missing bucket or an endpoint
# this datacentre cannot reach fails here, in the first minutes.
step "R2 preflight"
"$BUN" -e '
  const s3 = new Bun.S3Client({ endpoint: process.env.R2_ENDPOINT, region: "auto", accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY, bucket: process.env.R2_BUCKET })
  const key = `_builds/${process.env.VERSION}/preflight`
  await s3.file(key).write("ok")
  if ((await s3.file(key).text()) !== "ok") throw new Error("R2 read-back mismatch")
  await s3.file(key).delete()
  console.log("R2 reachable, credentials and bucket good")
'

if [ -n "${SMOKE:-}" ]; then
  echo "==> smoke run: stopping after the preflight"
  finish DONE
  exit 0
fi

PLANETILER_VERSION=0.10.2
if [ ! -f "$WORKDIR/planetiler.jar" ]; then
  step "planetiler ${PLANETILER_VERSION} download"
  curl -fsSL -o "$WORKDIR/planetiler.jar" "https://github.com/onthegomap/planetiler/releases/download/v${PLANETILER_VERSION}/planetiler.jar"
fi

# Planetiler's planet recipes, by memory. Keep the JVM heap modest (28-32 GB on
# large builders, 3/8 of RAM on smaller machines) and pass `--nodemap-storage=mmap`
# explicitly so the ~100 GB node map lives in the OS page cache instead of
# off-heap RAM (which otherwise starves the page cache or OOMs 128 GB boxes).
#
# No --fetch-wikidata and `--languages=en`: the map's labels only ever read
# OpenStreetMap's `name` / English fallback, so dropping dozens of unused
# `name:*` tags shrinks the planet archive and every tile payload by ~10-20%.
memory=$(awk '/MemTotal/ { print int($2 / 1024 / 1024) }' /proc/meminfo)
if [ "$memory" -ge 200 ]; then
  heap=32
  storage=(--nodemap-type=array --nodemap-storage=mmap --storage=mmap)
  download_flags=(--download-threads=16 --download-chunk-size-mb=1000)
elif [ "$memory" -ge 100 ]; then
  heap=28
  storage=(--nodemap-type=sparsearray --nodemap-storage=mmap --storage=mmap)
  download_flags=(--download-threads=12 --download-chunk-size-mb=500)
else
  heap=$(( memory * 3 / 8 ))
  [ "$heap" -lt 2 ] && heap=2
  storage=(--nodemap-type=sparsearray --nodemap-storage=mmap --storage=mmap)
  download_flags=(--download-threads=4 --download-chunk-size-mb=100)
fi
osm=()
[ -n "${OSM_URL:-}" ] && osm=(--osm_url="$OSM_URL")
step "planetiler planet build (${memory}g RAM, heap ${heap}g, ${storage[*]}, work in ${WORKDIR})"
cd "$WORKDIR"
java -Xmx"${heap}g" -XX:+ExitOnOutOfMemoryError -Djava.io.tmpdir="$WORKDIR/tmp" -jar planetiler.jar \
  --area=planet --bounds=world \
  --languages=en \
  --download "${download_flags[@]}" \
  "${osm[@]}" \
  "${storage[@]}" \
  --tmpdir="$WORKDIR/tmp" \
  --output="$WORKDIR/planet.pmtiles" --force

ls -la "$WORKDIR/planet.pmtiles"

step "verify and publish"
mkdir -p /root/tiles/publish
cp /root/tiles/publish.ts /root/tiles/publish/
cd /root/tiles/publish
[ -f package.json ] || echo '{ "name": "tiles-publish", "private": true }' > package.json
# The version the repository pins (package.json), never whatever is newest.
"$BUN" add "ts-maps@${TS_MAPS_VERSION}" >/dev/null
"$BUN" publish.ts "$WORKDIR/planet.pmtiles"
cd /root/tiles

finish DONE
echo "==> done"
