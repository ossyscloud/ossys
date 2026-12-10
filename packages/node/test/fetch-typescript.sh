#!/bin/sh
# Fetches TypeScript's npm package into .cache/node/typescript, for the tsc test in node.test.ts (a test input:
# never in the repository). Run: sh packages/node/test/fetch-typescript.sh
set -e
cd "$(dirname "$0")/../../.."
mkdir -p .cache/node/typescript
cd .cache/node/typescript
rm -rf package typescript-*.tgz
npm pack --silent typescript@5.9.3 >/dev/null
tar -xzf typescript-5.9.3.tgz
rm typescript-5.9.3.tgz
echo "TypeScript $(node -p 'require("./package/package.json").version') in .cache/node/typescript/package"
