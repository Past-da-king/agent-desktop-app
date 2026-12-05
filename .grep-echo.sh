#!/bin/bash
cd /home/past9/agent-desktop-wt/echo1205
grep -rn --include=*.ts --include=*.tsx -iE "echoCancellation|selfHeard|echoGuard|ownVoice|barge|selfspeech|self_heard" apps packages | head -60
echo "=== speaker/live renderer ==="
ls apps/desktop/src/renderer/voice/
echo "=== test dir ==="
ls apps/desktop/test | head -60
