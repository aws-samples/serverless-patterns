# Pulled from Amazon ECR Public rather than Docker Hub, so the build isn't
# subject to Docker Hub's anonymous pull rate limits.
FROM public.ecr.aws/docker/library/node:24-alpine

WORKDIR /app

# Install dependencies in their own layer so it stays cached when only the
# worker code changes.
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY worker.mjs ./

# Run as the unprivileged user the Node.js image already provides. The worker
# only needs to read its own queue, so it never needs root.
USER node

CMD ["node", "worker.mjs"]
