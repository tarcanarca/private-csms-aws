# One Dockerfile for every deployable: docker build --build-arg APP=charging-control .
# APP is the directory under apps/: ocpp-gateway | charging-control | charging-event-processor | command-reconciliation-coordinator
# (the coordinator's ECR repository and ECS service are named comm-recon-coordinator; see the ci.yml matrix)
FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY apps apps
COPY packages packages
RUN npm ci --ignore-scripts
RUN npx tsc -b
RUN npm prune --omit=dev --ignore-scripts

FROM node:22-alpine
ARG APP
ENV NODE_ENV=production APP=${APP}
WORKDIR /repo
COPY --from=build --chown=node:node /repo /repo
USER node
# exec so Node is PID 1's child-less process and receives SIGTERM (graceful drain on ECS stop)
CMD ["sh", "-c", "exec node apps/${APP}/dist/main.js"]
