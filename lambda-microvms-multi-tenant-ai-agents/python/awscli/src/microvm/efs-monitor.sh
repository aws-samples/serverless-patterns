#!/usr/bin/env bash
# Tenant-aware persistent EFS mount daemon.
# Stays COMPLETELY quiet during image build (hard-NFS against unreachable IP
# wedges the snapshot). Waits until the orchestrator injects a tenant id via
# the sidecar (POST /tenant -> /var/run/tenant-id), then mounts ONLY this
# tenant's directory (/tenants/<id>) over the state dir, then bounces the gateway.
# The EFS root is never mounted in the VM. add-tenant.sh creates /tenants/<id>
# beforehand through the stack's tenant-init function.
STATE_DIR=/home/node/.openclaw
STAGE_DIR=/mnt/tenant
MARKER=/var/run/efs-mounted
TENANT_FILE=/var/run/tenant-id
# Mount target: prefer the EFS DNS name (regional, resolves to the AZ mount-target
# IP inside the VPC) built from EFS_ID; fall back to an explicit EFS_MOUNT_IP.
if [ -n "${EFS_ID:-}" ]; then
  EFS_HOST="${EFS_ID}.efs.${AWS_REGION:-us-east-1}.amazonaws.com"
elif [ -n "${EFS_MOUNT_IP:-}" ]; then
  EFS_HOST="${EFS_MOUNT_IP}"
else
  echo "[efs-monitor] need EFS_ID or EFS_MOUNT_IP"; exit 1
fi

mkdir -p "$STAGE_DIR"
until [ -s "$TENANT_FILE" ]; do sleep 2; done
TENANT=$(tr -cd 'a-zA-Z0-9_-' < "$TENANT_FILE")
echo "[efs-monitor] tenant '$TENANT' assigned; mount target ${EFS_HOST}:/tenants/${TENANT}; starting mount attempts"

while true; do
  if [ ! -f "$MARKER" ]; then
    # Mount the tenant's directory only. It fails with "No such file or directory"
    # until add-tenant.sh has created /tenants/<id>.
    if timeout 15 mount -t nfs4 -o nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=150,retrans=2 \
         "${EFS_HOST}:/tenants/${TENANT}" "$STAGE_DIR" 2>/tmp/efs-mount.err; then
      echo "[efs-monitor] tenant dir mounted from ${EFS_HOST} at $(date -u +%FT%TZ)"
      TDIR="$STAGE_DIR"
      if [ ! -f "$TDIR/openclaw.json" ]; then
        echo "[efs-monitor] tenant $TENANT first generation: seeding from local state"
        cp -a "$STATE_DIR/." "$TDIR/"
      else
        echo "[efs-monitor] tenant $TENANT has prior state - adopting it"
      fi
      # Config is image-owned; only agent state persists across generations. Without
      # this, a stale EFS openclaw.json shadows every config change shipped in the image.
      # Also drop OpenClaw's backups: its watchdog restores .last-good over any config
      # that lacks the meta stamp (missing-meta-vs-last-good), undoing the overwrite.
      cp /opt/poc/openclaw.json "$TDIR/openclaw.json"
      rm -f "$TDIR/openclaw.json.last-good" "$TDIR/openclaw.json.bak"
      # Materialize live Bedrock model discovery into the config (~1.3-3.3s once
      # per cold start). The gateway's image guard and models list only read the
      # explicit models array, never the plugin's live catalog — so we bake the
      # discovered catalog (with correct text+image modalities) in here. On any
      # failure the static seed list shipped in the image stays as fallback.
      node /opt/poc/materialize-models.mjs "$TDIR/openclaw.json" || true
      # Clear per-session /model pins on cold start. A pin to a since-retired Bedrock
      # model fails every turn INCLUDING the /model command that would clear it,
      # permanently deadlocking the session. Cold start (reap -> relaunch) is the safe
      # reset point: the gateway isn't running against this dir yet. Pins still
      # survive suspend/resume; they only reset when the tenant went fully cold.
      python3 - "$TDIR/agents/main/sessions/sessions.json" <<'HEAL' 2>/dev/null || true
import json, sys
p = sys.argv[1]
try:
    d = json.load(open(p))
except Exception:
    sys.exit(0)
changed = False
for k, e in d.items():
    if not isinstance(e, dict) or not e.get("modelOverride"):
        continue
    print(f"[efs-monitor] clearing model pin on {k}: {e['modelOverride']}")
    for f in ("providerOverride", "modelOverride", "modelOverrideSource",
              "model", "modelProvider"):
        e.pop(f, None)
    changed = True
if changed:
    json.dump(d, open(p, "w"), indent=1)
HEAL
      # Plugins are image-owned (see Dockerfile): npm is a symlink to /opt/openclaw-npm.
      # Tenant dirs seeded by older images hold a full copy; replace it with the link.
      if [ ! -L "$TDIR/npm" ]; then
        rm -rf "$TDIR/npm"
        ln -s /opt/openclaw-npm "$TDIR/npm"
      fi
      # The gateway runs as the non-root 'node' user, so it must own the state. Only
      # touch files whose owner is wrong: each chown over NFS is a round trip.
      find "$TDIR" ! -user node -exec chown -h node:node {} +
      # Bind the tenant dir over the state dir, then drop the staging mount so the
      # tenant's directory is the only EFS path visible in the VM.
      mount --bind "$TDIR" "$STATE_DIR"
      umount "$STAGE_DIR"
      # Restart the gateway against the EFS-backed state dir. It renames its process
      # to 'openclaw-gateway' once started, so match both names. Wait for the old
      # process to exit before setting the marker: the orchestrator treats marker +
      # healthy gateway as ready, and must not see the old gateway's health.
      echo "[efs-monitor] state dir now EFS-backed for tenant $TENANT; restarting gateway"
      GW='openclaw\.mjs gateway|^openclaw-gateway'
      OLD=$(pgrep -f "$GW")
      [ -n "$OLD" ] && kill $OLD
      for pid in $OLD; do
        for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
      done
      touch "$MARKER"
    fi
  fi
  sleep 5
done
