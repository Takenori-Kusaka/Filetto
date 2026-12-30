# Filetto のコンテナ(ADR-0006 決定3)。使い方は docs/setup.md
FROM node:26-slim AS build
WORKDIR /app
# onnxruntime-node の導入の処理が、使わない GPU 用の部品を取りに行かないようにする
ENV ONNXRUNTIME_NODE_INSTALL=skip
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY config ./config
COPY src ./src
COPY web ./web
COPY scripts/licenses ./scripts/licenses
RUN npm run build && npm run build:web
# サーバーの実行に要る依存だけを残す。packages/ の部品は画面へまとめ済みで、その依存(Svelte・Vue など)はサーバーでは使わない
# --legacy-peer-deps が無いと、npm が Fluent UI の peer の組み合わせを解き直し、終わらない
RUN npm pkg delete workspaces && npm prune --omit=dev --legacy-peer-deps
# 条文の見つからない部品が在れば、ここで作成が失敗する
RUN node scripts/licenses/collect.mjs node_modules THIRD_PARTY_LICENSES.txt

FROM node:26-slim
# ca-certificates: モデルを取得するときの TLS の検証に使う(slim には無い)
# libreoffice・fonts-noto-cjk: Office 文書を PDF に変換して見せる(ADR-0012 決定2)。条文と著作権表示は /usr/share/doc/<パッケージ>/copyright に入る
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    FILETTO_HOST=0.0.0.0 \
    FILETTO_PORT=8787 \
    FILETTO_SOURCE_PATH=/data/files \
    FILETTO_TRASH_PATH=/data/trash \
    FILETTO_LORE_PATH=/state/lore \
    FILETTO_DERIVED_PATH=/state/derived
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/config ./config
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY --from=build /app/THIRD_PARTY_LICENSES.txt ./
COPY LICENSE NOTICE ./
RUN mkdir -p /state && chown node:node /state
USER node
VOLUME ["/state"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.FILETTO_PORT+(process.env.FILETTO_BASE_PATH??'')+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
