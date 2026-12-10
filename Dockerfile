FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run release:prepare && npx svelte-kit sync && npm run build && npm run check:release

FROM node:24-alpine AS runtime
LABEL org.opencontainers.image.title="HRMS Pro" \
      org.opencontainers.image.source="https://github.com/Srabon444/hrms-pro" \
      org.opencontainers.image.licenses="LicenseRef-HRMS-Pro-Proprietary" \
      org.opencontainers.image.description="Proprietary. Running or reusing this image needs the owner's written consent; see /app/LICENSE."
WORKDIR /app
ENV NODE_ENV=production PORT=3000
RUN addgroup -S hrms && adduser -S hrms -G hrms
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/LICENSE ./LICENSE
COPY --from=build /app/src ./src
COPY --from=build /app/drizzle ./drizzle
COPY --from=build /app/drizzle-portal ./drizzle-portal
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/tsconfig.json ./tsconfig.json
USER hrms
EXPOSE 3000
CMD ["node", "build"]
