# OpenClaw on Lambda MicroVMs — EFS-persisted state variant (arm64).
# The entrypoint runs as root so efs-monitor.sh can mount the tenant's EFS directory
# (needs ALL os capabilities at image level). The OpenClaw gateway runs as 'node'.
# Pinned: from 2026.8.1 the image no longer bundles the duckduckgo web search plugin that openclaw.json uses.
FROM ghcr.io/openclaw/openclaw:2026.7.35-slim@sha256:8dc86a49392f4af8f7bc1db0cccced7f06d2f2d425585a408d6a43510a3bc706

USER root
RUN apt-get update && apt-get install -y --no-install-recommends nfs-common \
    && rm -rf /var/lib/apt/lists/*

COPY openclaw.json hooks.py start.sh efs-monitor.sh gw-bridge.cjs materialize-models.mjs /opt/poc/
RUN chmod +x /opt/poc/start.sh /opt/poc/efs-monitor.sh \
    && mkdir -p /home/node/.openclaw /mnt/tenant \
    && cp /opt/poc/openclaw.json /home/node/.openclaw/openclaw.json \
    && HOME=/home/node node /app/openclaw.mjs plugins install @openclaw/amazon-bedrock-provider \
    && chown -R node:node /home/node \
    # The plugin tree (~9,500 files) is image-owned, like the config: move it out of the
    # state dir and leave a symlink, so tenant state on EFS holds one link instead of a
    # copy that is slow to seed over NFS. OpenClaw blocks plugins owned by anyone other
    # than root or the gateway's user ("suspicious ownership" guard); keep the tree
    # root:root so the 'node' gateway can load it but not change it.
    && mv /home/node/.openclaw/npm /opt/openclaw-npm \
    && chown -R root:root /opt/openclaw-npm \
    && ln -s /opt/openclaw-npm /home/node/.openclaw/npm

ENV HOME=/home/node
EXPOSE 18789 8080
ENTRYPOINT ["tini", "-s", "--"]
CMD ["/opt/poc/start.sh"]
