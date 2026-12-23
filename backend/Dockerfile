FROM oven/bun:1.5-alpine AS build

WORKDIR /app

COPY common ./common
COPY backend ./backend

WORKDIR /app/backend

RUN bun install --frozen-lockfile
# Ahead-of-time compile to a native executable. Type errors fail this step.
# It only builds for the platform it runs on, so this Alpine (musl) stage matches the runtime below.
RUN bun compile --outfile=tabApp ./index.ts

FROM alpine:3 AS prod

# Bun executables built against musl need the C++ runtime
RUN apk add --no-cache libstdc++ libgcc

WORKDIR /app

COPY --from=build /app/backend/tabApp ./tabApp
# postgres-migrations reads ./migrations from disk at startup (fs.readdir), so it can't be embedded.
# Any other file the backend reads at runtime must be copied here too.
COPY --from=build /app/backend/migrations ./migrations

EXPOSE 3000

CMD ["./tabApp"]
