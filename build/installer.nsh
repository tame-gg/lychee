# Custom NSIS hooks, picked up automatically by electron-builder from build/installer.nsh.

# Replaces electron-builder's default finish page (assistedInstaller.nsh) to add a
# "Create a desktop shortcut" checkbox, checked by default. The install step has already created
# the shortcut (createDesktopShortcut in electron-builder.yml), so the checkbox only decides whether
# it stays: unchecked deletes it, checked recreates it if an earlier install left it missing.
# Silent installs and auto-updates skip this page and keep the default behaviour.
!macro customFinishPage
  # Same "Run Lychee" checkbox as the default finish page.
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif

  # MUI only offers a "Show Readme" checkbox here; we relabel it and point it at our function.
  !define MUI_FINISHPAGE_SHOWREADME ""
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "Create a desktop shortcut"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "CreateDesktopShortcut"
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE "RemoveDesktopShortcutIfUnchecked"

  !insertmacro MUI_PAGE_FINISH

  # Defined after MUI_PAGE_FINISH because that is what declares $mui.FinishPage.ShowReadme.

  # Called by the finish page only when the checkbox is checked.
  Function CreateDesktopShortcut
    ${ifNot} ${FileExists} "$newDesktopLink"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${endIf}
  FunctionEnd

  # Runs when the user clicks Finish, before the checkbox actions above.
  Function RemoveDesktopShortcutIfUnchecked
    ${NSD_GetState} $mui.FinishPage.ShowReadme $0
    ${if} $0 <> ${BST_CHECKED}
      WinShell::UninstShortcut "$newDesktopLink"
      Delete "$newDesktopLink"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${endIf}
  FunctionEnd
!macroend

# Removes the network helper's system-wide copy when Lychee is uninstalled. Turning on "Combine
# connections" copies lychee-netd.exe, wintun.dll and its license to
# %ProgramFiles%\Lychee Network Helper and registers the on-demand task \Lychee\lychee-netd-<SID>
# for each account that uses it (src/main/network/merge/windowsInstall.ts). Neither is under
# $INSTDIR, so the uninstaller removes them itself, with one UAC prompt: every account's task, any
# helper still running from the folder, then the folder. The prompt names Windows PowerShell, not
# Lychee, so the progress page says first what it is for.
#
# Updates run the old version's uninstaller with --updated and keep both: the new version checks
# the copy against its own and asks to update it. Silent uninstalls keep them too, because a
# prompt nobody sees would only stall the uninstall. Declining the prompt leaves them in place,
# and the progress page says so.
#
# The command is WINDOWS_REMOVE_ALL_SCRIPT from windowsInstall.ts, encoded for -EncodedCommand;
# e2e/windowsInstall.spec.ts checks that the two match. Decoded, it is:
#   $env:PSModulePath="$PSHOME\Modules"
#   $d=(gp HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion).ProgramW6432Dir+'\Lychee Network Helper'
#   Get-ScheduledTask lychee-netd-* \Lychee\|Unregister-ScheduledTask -Confirm:0
#   gwmi Win32_Process -Filter "Name='lychee-netd.exe'"|?{$_.ExecutablePath -like "$d\*"}|%{spps $_.ProcessId -Force}
#   sleep 1
#   rm $d -Recurse -Force
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ${ifNot} ${Silent}
      ${if} ${FileExists} "$PROGRAMFILES64\Lychee Network Helper\*.*"
        DetailPrint "Removing Lychee's network helper from $PROGRAMFILES64\Lychee Network Helper. Windows asks for permission to do this."
        ExecShellWait "runas" "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand JABlAG4AdgA6AFAAUwBNAG8AZAB1AGwAZQBQAGEAdABoAD0AIgAkAFAAUwBIAE8ATQBFAFwATQBvAGQAdQBsAGUAcwAiAAoAJABkAD0AKABnAHAAIABIAEsATABNADoAXABTAE8ARgBUAFcAQQBSAEUAXABNAGkAYwByAG8AcwBvAGYAdABcAFcAaQBuAGQAbwB3AHMAXABDAHUAcgByAGUAbgB0AFYAZQByAHMAaQBvAG4AKQAuAFAAcgBvAGcAcgBhAG0AVwA2ADQAMwAyAEQAaQByACsAJwBcAEwAeQBjAGgAZQBlACAATgBlAHQAdwBvAHIAawAgAEgAZQBsAHAAZQByACcACgBHAGUAdAAtAFMAYwBoAGUAZAB1AGwAZQBkAFQAYQBzAGsAIABsAHkAYwBoAGUAZQAtAG4AZQB0AGQALQAqACAAXABMAHkAYwBoAGUAZQBcAHwAVQBuAHIAZQBnAGkAcwB0AGUAcgAtAFMAYwBoAGUAZAB1AGwAZQBkAFQAYQBzAGsAIAAtAEMAbwBuAGYAaQByAG0AOgAwAAoAZwB3AG0AaQAgAFcAaQBuADMAMgBfAFAAcgBvAGMAZQBzAHMAIAAtAEYAaQBsAHQAZQByACAAIgBOAGEAbQBlAD0AJwBsAHkAYwBoAGUAZQAtAG4AZQB0AGQALgBlAHgAZQAnACIAfAA/AHsAJABfAC4ARQB4AGUAYwB1AHQAYQBiAGwAZQBQAGEAdABoACAALQBsAGkAawBlACAAIgAkAGQAXAAqACIAfQB8ACUAewBzAHAAcABzACAAJABfAC4AUAByAG8AYwBlAHMAcwBJAGQAIAAtAEYAbwByAGMAZQB9AAoAcwBsAGUAZQBwACAAMQAKAHIAbQAgACQAZAAgAC0AUgBlAGMAdQByAHMAZQAgAC0ARgBvAHIAYwBlAA==" SW_HIDE
        ${if} ${FileExists} "$PROGRAMFILES64\Lychee Network Helper\*.*"
          DetailPrint "Lychee's network helper was left in $PROGRAMFILES64\Lychee Network Helper."
        ${endIf}
      ${endIf}
    ${endIf}
  ${endIf}
!macroend
