!macro customInstall
  File /oname=agent-update-relaunch.ps1 "${BUILD_RESOURCES_DIR}\agent-update-relaunch.ps1"

  # Schedule the retry in the installing user's interactive session. A WMI
  # launch can complete even when its shell cannot start a visible desktop app.
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\agent-update-relaunch.ps1" -Register'
  Pop $0

  # The app's own updater passes --updated and verifies its own restart after
  # NSIS exits. Raw /S has no launcher to do that. Let electron-builder handle
  # an explicit --force-run so it does not start twice.
  ${If} ${Silent}
  ${AndIfNot} ${isUpdated}
  ${AndIfNot} ${isForceRun}
    ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" ""
  ${EndIf}
!macroend
