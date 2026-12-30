; VOOL Goblin v1.1.4 — Windows NSIS Installer Lifecycle Hooks (UTF-8 with BOM for makensis Unicode)
; Tips & Wows cards ($0.00 literal escaped as $$0.00 so NSIS does not expand register $0)
!macro NSIS_HOOK_PREINSTALL
  DetailPrint "★ VOOL Goblin v1.1.4 — Preparing zero-dependency local-first AI workstation..."
  DetailPrint "★ 0 npm deps (~41 MiB) · $$0.00 Local CUDA/Metal GPU or 300+ Cloud Models over Post-Quantum TLS"
  DetailPrint "★ Blind Keychain + Deletion Vault — AI never sees your keys"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "★ Registering 'vool' terminal CLI in user PATH..."
  nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$$b = ''$INSTDIR\resources\runtime\bin''; if (-not (Test-Path $$b)) { $$b = Join-Path $$env:LOCALAPPDATA ''VOOL\resources\runtime\bin'' }; $$b = $$b.TrimEnd(''\''); $$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(''Environment'', $$true); if ($$k) { $$p = [string]$$k.GetValue(''Path'', '''', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$arr = @(if ($$p) { $$p -split '';'' | ForEach-Object { $$_.Trim() } | Where-Object { $$_ -ne '''' } }); if (-not ($$arr | Where-Object { ([Environment]::ExpandEnvironmentVariables($$_).Trim(''\"'').TrimEnd(''\'')).ToLowerInvariant() -eq $$b.ToLowerInvariant() })) { $$k.SetValue(''Path'', (($$arr + $$b) -join '';''), [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close() }"'
  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=1000
  DetailPrint "★ Tip: Keep local AI models on an SSD drive for 5x faster 14s cold loads"
  DetailPrint "★ VOOL Goblin + 'vool' CLI installed cleanly — your chats, memory & Windows DPAPI credentials stay 100% local."
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "if (''$CMDLINE'' -match ''/UPDATE|/P'') { exit 0 }; $$b = ''$INSTDIR\resources\runtime\bin''.TrimEnd(''\''); $$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(''Environment'', $$true); if ($$k) { $$p = [string]$$k.GetValue(''Path'', '''', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($$p) { $$arr = @($$p -split '';'' | ForEach-Object { $$_.Trim() } | Where-Object { $$_ -ne '''' -and ([Environment]::ExpandEnvironmentVariables($$_).Trim(''\"'').TrimEnd(''\'')).ToLowerInvariant() -ne $$b.ToLowerInvariant() }); $$k.SetValue(''Path'', ($$arr -join '';''), [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close() }"'
  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=1000
!macroend
