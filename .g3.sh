#!/bin/bash
cd /home/past9/agent-desktop-wt/echo1205
echo "=== live tests ==="
ls apps/desktop/test | grep -i -E "live|voice|call"
echo "=== package version ==="
grep -m2 '"version"' package.json apps/desktop/package.json 2>/dev/null
echo "=== version refs ==="
grep -rn "0\.2\.160" --include=*.json --include=*.ts --include=*.yml . 2>/dev/null | grep -v node_modules | grep -v package-lock | head -10
echo "=== logger in main ==="
ls apps/desktop/src/main | head -40
grep -rn "console.log" apps/desktop/src/main/voice/*.ts | head -5
echo "=== gh ==="
which gh git node npm; gh --version 2>/dev/null | head -2
echo "=== vitest config ==="
sed -n '1,40p' vitest.config.ts
