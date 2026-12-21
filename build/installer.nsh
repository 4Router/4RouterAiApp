; electron-builder include script (nsis.include in package.json).
;
; Install for the current user only. The app updates Claude Code and Codex in
; place under resources\bundled-tools and never runs elevated, so under
; Program Files every tool update fails with EPERM. %LOCALAPPDATA%\Programs is
; owned by the user. A machine-wide install is still possible with /allusers.

; electron-builder 25's setInstallModePerUser copies the per-user Programs path
; with a fixed 8192-character read from the Shell's much shorter string, which
; can run into unmapped memory and crash the installer at startup (fixed in
; electron-builder #9769, app-builder-lib 26.12.0). The hooks below run it at
; startup even when an older machine-wide install exists, so swap in that fix.
; customWelcomePage is the only hook between multiUser.nsh, which defines the
; macro, and the install-mode page that uses it; it adds no page. Drop this
; (and multiUserFix.nsh) once electron-builder ships the fix.
!macro customWelcomePage
  !macroundef setInstallModePerUser
  !include "multiUserFix.nsh"
!macroend

; Skip the "only me / all users" page and take "only me".
!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    StrCpy $isForceCurrentInstall "1"
  !endif
!macroend

; Silent runs never reach that page, and initMultiUser has already chosen
; per-machine if an older machine-wide install exists — switch back.
!macro customInit
  ${IfNot} ${isForAllUsers}
    StrCpy $hasPerMachineInstallation "0"
    !insertmacro setInstallModePerUser
  ${EndIf}
!macroend

; electron-builder only removes an old version installed in the same mode, so
; a machine-wide copy from an earlier installer would stay behind next to the
; new one. Offer to remove it. --updated keeps the user's settings and login.
!macro customInstall
  ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $R1 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $R0 != ""
  ${AndIf} $R1 != ""
  ${AndIf} $R0 != $INSTDIR
    ${If} ${Cmd} `MessageBox MB_YESNO|MB_ICONQUESTION "检测到旧版 4RouterAi 安装在「所有用户」目录：$\r$\n$R0$\r$\n$\r$\n新版已安装到当前用户目录，应用内更新 Claude Code 和 Codex 不再需要管理员权限。$\r$\n$\r$\n是否卸载旧版？需要管理员确认一次，设置和登录信息会保留。" /SD IDNO IDYES`
      ; Start it elevated ourselves: left to elevate on its own, the old
      ; uninstaller relaunches itself and exits at once, so there would be
      ; nothing to wait for. Run a renamed copy, like electron-builder's own
      ; uninstallOldVersion: under its own name its app-running check can
      ; match itself ("Uninstall 4RouterAi.exe") and abort.
      !insertmacro GetInQuotes $R2 "$R1"
      InitPluginsDir
      CopyFiles /SILENT "$R2" "$PLUGINSDIR\old-uninstaller.exe"
      ExecShellWait "runas" "$PLUGINSDIR\old-uninstaller.exe" "/allusers /S /KEEP_APP_DATA --updated _?=$R0"
      ; Judge by the registry: a declined UAC prompt is not an error code.
      ClearErrors
      ReadRegStr $R2 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $R2 != ""
        ; Not Settings > Apps: without --updated the old uninstaller also
        ; deletes %APPDATA%\4RouterAi, which the new copy uses too.
        MessageBox MB_OK|MB_ICONINFORMATION "旧版没有卸载，仍在 $R0。下次运行 4RouterAi 安装程序（包括应用内更新）时会再次询问。$\r$\n$\r$\n请不要在「设置 → 应用」里卸载旧版：那样会同时删除设置和登录信息。" /SD IDOK
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
