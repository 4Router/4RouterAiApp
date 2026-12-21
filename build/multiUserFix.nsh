; setInstallModePerUser from electron-builder 25.1.8 (templates/nsis/multiUser.nsh)
; with the per-user Programs lookup from electron-builder #9769: copy the
; Shell's string with a bounded lstrcpynW instead of a fixed-size read, and free
; it even when the call fails. Included by customWelcomePage in installer.nsh.
!macro setInstallModePerUser
  StrCpy $installMode CurrentUser
  SetShellVarContext current

  # сhecks registry for previous installation path
  ReadRegStr $perUserInstallationFolder HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $perUserInstallationFolder != ""
    StrCpy $INSTDIR $perUserInstallationFolder
  ${else}
    StrCpy $0 "$LocalAppData\Programs"

    Push $1
    Push $2
    # UserProgramFiles is the per-user install root and can be a non-default location
    StrCpy $2 0
    System::Call 'SHELL32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i ${KF_FLAG_CREATE}, p 0, *p .r2)i.r1'
    ${If} $1 == 0
      System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'
    ${endif}
    # SHGetKnownFolderPath may return allocated memory even on failure
    ${If} $2 != 0
      System::Call 'OLE32::CoTaskMemFree(p r2)'
    ${endif}
    Pop $2
    Pop $1

    StrCpy $INSTDIR "$0\${APP_FILENAME}"
  ${endif}

  # allow /D switch to override installation path https://github.com/electron-userland/electron-builder/issues/1551
  ${StdUtils.GetParameter} $R0 "D" ""
  ${If} $R0 != ""
    StrCpy $INSTDIR $R0
  ${endif}
!macroend
