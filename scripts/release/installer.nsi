; Per-user Homegrowth Harness installer. It packages an existing verified stage.
; No C++/TypeScript builds or source changes occur on a user's PC.
!include "MUI2.nsh"
!include "x64.nsh"
!include "WinVer.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"
!ifndef HH_STAGE
  !error "Define HH_STAGE to point at the staged portable distribution"
!endif
!ifndef HH_OUTPUT
  !error "Define HH_OUTPUT to name the generated Setup executable"
!endif
!ifndef HH_VERSION
  !define HH_VERSION "0.1.0"
!endif

!define HH_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\HomegrowhHarnessPreview"
!define HH_MARKER ".homegrowh-managed-install"
!define HH_MARKER_TEXT "HomegrowhHarness:NSIS:1"
; Registry, marker, install/data paths and executable locator deliberately keep
; their legacy spelling so upgrades reuse the same installation and user data.
!define HH_STARTMENU "Homegrowth Harness Preview"
!define HH_LEGACY_STARTMENU "Homegrowh Harness Preview"
Var DBDir
Var DBField
Var DBCatalogLabel
Var WorkspaceDBDir
Var WorkspaceDBField
Var WorkspaceDBLabel
Var UpdateMode

Unicode true
Name "Homegrowth Harness"
BrandingText "Homegrowth Harness - Internal release (unsigned)"
!ifdef HH_FILE_VERSION
VIProductVersion "${HH_FILE_VERSION}"
VIAddVersionKey "ProductName" "Homegrowth Harness"
VIAddVersionKey "ProductVersion" "${HH_VERSION}"
VIAddVersionKey "FileVersion" "${HH_VERSION}"
VIAddVersionKey "FileDescription" "Homegrowth Harness internal offline Setup"
VIAddVersionKey "LegalCopyright" "Homegrowth Harness contributors"
!endif
OutFile "${HH_OUTPUT}"
; MUI2 applies its own default resource icon unless these two MUI defines
; are supplied before the page macros. The plain NSIS Icon directive alone
; does not override MUI2's executable icon.
!define MUI_ICON "${HH_STAGE}\resources\app\host\desktop\homegrowth_harness.ico"
!define MUI_UNICON "${HH_STAGE}\resources\app\host\desktop\homegrowth_harness.ico"
; The first public preview defaults to a distinct folder, so it cannot
; overwrite the developer-installed CMake runtime under Homegrowh Harness.
InstallDir "$LOCALAPPDATA\Programs\Homegrowh Harness Preview"
InstallDirRegKey HKCU "${HH_UNINSTALL_KEY}" "InstallLocation"
RequestExecutionLevel user
AllowRootDirInstall false
; zlib prioritizes predictable build times over the smallest possible
; download. This does not change installed payload or runtime behavior.
SetCompressor /SOLID zlib
ShowInstDetails show
ShowUninstDetails show

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TEXT "This wizard installs Homegrowth Harness for your Windows account. Administrator access is not required.$\r$\n$\r$\nAll application runtimes and shipped extensions are included. No developer tools are required. MCP connections start empty; add your own servers in the application.$\r$\n$\r$\nClose Homegrowth Harness before installing or updating."
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipPageOnUpdate
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "Select the folder where Homegrowth Harness will be installed. You can type a path or click Browse. Existing projects and the development runtime are protected."
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Installation folder"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryPageLeave
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipPageOnUpdate
!insertmacro MUI_PAGE_DIRECTORY
Page custom DatabasePageCreate DatabasePageLeave
Page custom WorkspaceDatabasePageCreate WorkspaceDatabasePageLeave
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipPageOnUpdate
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\app\Homegrowh Harness.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Launch Homegrowth Harness"
!define MUI_FINISHPAGE_TEXT "Homegrowth Harness has been installed.$\r$\n$\r$\nShipped extensions are preinstalled on first launch. Configure your model account and add MCP connections inside the app. No personal accounts or MCP servers are bundled."
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipPageOnUpdate
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Vietnamese"

Function .onInit
  StrCpy $UpdateMode "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/UPDATE" $R1
  IfErrors +2
    StrCpy $UpdateMode "1"
  StrCpy $DBDir "$LOCALAPPDATA\Homegrowh Harness\data"
  ; An update must display the existing selection, not silently point the
  ; user's conversations back to the new-install default directory.
  IfFileExists "$INSTDIR\app\resources\app\configs\conversation.toml" 0 databaseSelected
  ClearErrors
  FileOpen $R0 "$INSTDIR\app\resources\app\configs\conversation.toml" r
  IfErrors databaseSelected
  FileRead $R0 $R1
  FileRead $R0 $R1
  FileClose $R0
  StrCpy $R2 $R1 28
  StrCmp $R2 "conversation_db_directory = " 0 databaseSelected
  StrCpy $R3 $R1 1 28
  StrCmp $R3 '$\"' 0 databaseSelected
  StrCpy $R2 ""
  StrCpy $R3 29
  readDatabasePath:
    StrCpy $R4 $R1 1 $R3
    StrCmp $R4 '$\"' databasePathReady
    StrCmp $R4 "" databaseSelected
    StrCpy $R2 "$R2$R4"
    IntOp $R3 $R3 + 1
    Goto readDatabasePath
  databasePathReady:
    StrCmp $R2 "" databaseSelected
    StrCpy $DBDir $R2
  databaseSelected:
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/DBDIR=" $R1
  IfErrors +2
    StrCpy $DBDir $R1
  StrCpy $WorkspaceDBDir "$LOCALAPPDATA\Homegrowh Harness\data\chat-workspace"
  ; Preserve a previously selected absolute workspace locator. Older releases
  ; shipped a relative placeholder; their effective location was the default.
  IfFileExists "$INSTDIR\app\resources\app\configs\chat-workspace.toml" 0 workspaceDatabaseSelected
  ClearErrors
  FileOpen $R0 "$INSTDIR\app\resources\app\configs\chat-workspace.toml" r
  IfErrors workspaceDatabaseSelected
  workspaceReadLine:
    ClearErrors
    FileRead $R0 $R1
    IfErrors workspaceReadDone
    StrLen $R2 "workspace_db_directory = "
    StrCpy $R3 $R1 $R2
    StrCmp $R3 "workspace_db_directory = " 0 workspaceReadLine
    StrCpy $R3 $R1 1 $R2
    StrCmp $R3 '$\"' 0 workspaceReadDone
    IntOp $R2 $R2 + 1
    StrCpy $R3 ""
  workspaceReadPath:
    StrCpy $R4 $R1 1 $R2
    StrCmp $R4 '$\"' workspacePathReady
    StrCmp $R4 "" workspaceReadDone
    StrCpy $R3 "$R3$R4"
    IntOp $R2 $R2 + 1
    Goto workspaceReadPath
  workspacePathReady:
    StrCpy $R4 $R3 2 1
    StrCmp $R4 ":/" workspaceAbsolute
    StrCmp $R4 ":\" 0 workspaceReadDone
  workspaceAbsolute:
    StrCpy $WorkspaceDBDir $R3
  workspaceReadDone:
    FileClose $R0
  workspaceDatabaseSelected:
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/WORKSPACEDBDIR=" $R1
  IfErrors +2
    StrCpy $WorkspaceDBDir $R1
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "This package requires 64-bit Windows (x64)." /SD IDOK
    SetErrorLevel 1633
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP|MB_OK "This package requires Windows 10 or Windows 11." /SD IDOK
    SetErrorLevel 1633
    Abort
  ${EndIf}
FunctionEnd

; An update shows the ordinary NSIS install-progress window but never asks for
; install path, data directory, component choice, or another launch decision.
Function SkipPageOnUpdate
  StrCmp $UpdateMode "1" 0 +2
    Abort
FunctionEnd

; Only the managed 'app' subtree is recursively removed by the uninstaller.
; Other files in a user-selected parent folder are left untouched.
Function ValidateInstallDirectory
  ClearErrors
  StrCmp "$INSTDIR" "" invalid
  ; NSIS GetFullPathName requires an existing path portion, so it rejects
  ; nested NEW destinations. Win32 canonicalization works before creation.
  StrCpy $1 "$INSTDIR" 2 1
  StrCmp "$1" ":\" 0 invalid
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .r0, p 0) i .r1'
  StrCmp $1 0 invalid
  IntCmp $1 ${NSIS_MAX_STRLEN} invalid +1 invalid
  StrCpy $INSTDIR "$0"
  !ifdef HH_MAX_INSTALLDIR
    StrLen $1 "$INSTDIR"
    IntCmp $1 ${HH_MAX_INSTALLDIR} pathLengthOK pathLengthOK invalid
    pathLengthOK:
  !endif
  ; Reject drive roots, existing source checkouts and the old CMake runtime.
  StrCpy $1 "$INSTDIR" 3
  StrCmp "$INSTDIR" "$1" invalid
  StrCmp "$INSTDIR" "$WINDIR" invalid
  StrCmp "$INSTDIR" "$SYSDIR" invalid
  StrCmp "$INSTDIR" "$PROGRAMFILES" invalid
  StrCmp "$INSTDIR" "$PROGRAMFILES64" invalid
  StrCmp "$INSTDIR" "$LOCALAPPDATA\Programs\Homegrowh Harness" invalid
  IfFileExists "$INSTDIR\CMakeLists.txt" invalid
  IfFileExists "$INSTDIR\.git\*.*" invalid
  IfFileExists "$INSTDIR\Homegrowh Harness.exe" invalid

  ; Existing distribution files can be overwritten only if this exact
  ; installer previously wrote the matching installation marker.
  IfFileExists "$INSTDIR\${HH_MARKER}" checkMarker
  ; An unattended update may only target an existing managed installation.
  StrCmp $UpdateMode "1" invalid
  IfFileExists "$INSTDIR\app\*.*" invalid
  IfFileExists "$INSTDIR\app\." invalid
  IfFileExists "$INSTDIR\Uninstall.exe" invalid
  ClearErrors
  Return

  checkMarker:
    ClearErrors
    FileOpen $2 "$INSTDIR\${HH_MARKER}" r
    IfErrors invalid
    FileRead $2 $3
    FileClose $2
    StrCmp "$3" "${HH_MARKER_TEXT}" 0 invalid
    ClearErrors
    Return
  invalid:
    SetErrors
FunctionEnd

Function DirectoryPageLeave
  Call ValidateInstallDirectory
  IfErrors 0 +3
    MessageBox MB_ICONSTOP "Choose a shorter, writable local installation folder. The selected path is too long, protected, or contains files not managed by this Setup."
    Abort
FunctionEnd

Function DatabasePageCreate
  StrCmp $UpdateMode "1" 0 +2
    Abort
  !insertmacro MUI_HEADER_TEXT "Session Backend - Database" "Select the SQLite storage directory for Session Backend."
  nsDialogs::Create 1018
  Pop $0
  StrCmp $0 "error" 0 +2
    Abort
  ${NSD_CreateLabel} 0 0 100% 26u "Session Backend stores its conversation databases and catalog here. This location is independent of the application installation folder."
  Pop $0
  ${NSD_CreateLabel} 0 32u 100% 10u "Session Backend DB directory:"
  Pop $0
  ${NSD_CreateDirRequest} 0 45u 78% 13u "$DBDir"
  Pop $DBField
  ${NSD_OnChange} $DBField DatabasePathChanged
  ${NSD_CreateBrowseButton} 80% 45u 20% 13u "Browse..."
  Pop $0
  ${NSD_OnClick} $0 BrowseDatabase
  ${NSD_CreateLabel} 0 67u 100% 27u ""
  Pop $DBCatalogLabel
  Call RefreshDatabasePreview
  ${NSD_CreateLabel} 0 101u 100% 36u "Existing databases are reused at the selected location. Choosing another folder does not move or delete your previous databases. Automatic updates keep the saved location."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function RefreshDatabasePreview
  ${NSD_GetText} $DBField $DBDir
  ${NSD_SetText} $DBCatalogLabel "Catalog file: $DBDir\catalog.sqlite"
FunctionEnd

Function DatabasePathChanged
  Pop $0
  Call RefreshDatabasePreview
FunctionEnd

Function BrowseDatabase
  Pop $0
  ${NSD_GetText} $DBField $DBDir
  nsDialogs::SelectFolderDialog "Select conversation database folder" "$DBDir"
  Pop $0
  StrCmp $0 "error" doneBrowse
  StrCpy $DBDir $0
  ${NSD_SetText} $DBField "$DBDir"
  Call RefreshDatabasePreview
  doneBrowse:
FunctionEnd

Function ValidateDatabaseDirectory
  ClearErrors
  StrCmp "$DBDir" "" invalidDatabase
  ; conversation.toml stores portable paths with forward slashes (D:/data).
  ; Browse returns backslashes (D:\data). Both are valid absolute Windows
  ; drive paths and must pass the same canonicalization below.
  StrCpy $1 "$DBDir" 2 1
  StrCmp "$1" ":\" databaseDrivePath
  StrCmp "$1" ":/" databaseDrivePath invalidDatabase
  databaseDrivePath:
  System::Call 'kernel32::GetFullPathNameW(w "$DBDir", i ${NSIS_MAX_STRLEN}, w .r0, p 0) i .r1'
  StrCmp $1 0 invalidDatabase
  IntCmp $1 ${NSIS_MAX_STRLEN} invalidDatabase +1 invalidDatabase
  StrCpy $DBDir "$0"
  ; Never let user data live inside the installer-owned app subtree.
  StrCmp "$DBDir" "$INSTDIR\app" invalidDatabase
  StrLen $1 "$INSTDIR\app\"
  StrCpy $2 "$DBDir" $1
  StrCmp $2 "$INSTDIR\app\" invalidDatabase
  ClearErrors
  Return
  invalidDatabase:
    SetErrors
FunctionEnd

Function DatabasePageLeave
  ${NSD_GetText} $DBField $DBDir
  Call ValidateDatabaseDirectory
  IfErrors 0 +3
    MessageBox MB_ICONSTOP "Choose an absolute local database folder outside the application's managed files."
    Abort
FunctionEnd

Function WorkspaceDatabasePageCreate
  StrCmp $UpdateMode "1" 0 +2
    Abort
  !insertmacro MUI_HEADER_TEXT "Workspace Backend - Database" "Select the SQLite storage directory for Workspace Backend."
  nsDialogs::Create 1018
  Pop $0
  StrCmp $0 "error" 0 +2
    Abort
  ${NSD_CreateLabel} 0 0 100% 26u "Workspace Backend stores workspace metadata separately from Session Backend conversation history."
  Pop $0
  ${NSD_CreateLabel} 0 32u 100% 10u "Workspace Backend DB directory:"
  Pop $0
  ${NSD_CreateDirRequest} 0 45u 78% 13u "$WorkspaceDBDir"
  Pop $WorkspaceDBField
  ${NSD_OnChange} $WorkspaceDBField WorkspaceDatabasePathChanged
  ${NSD_CreateBrowseButton} 80% 45u 20% 13u "Browse..."
  Pop $0
  ${NSD_OnClick} $0 BrowseWorkspaceDatabase
  ${NSD_CreateLabel} 0 67u 100% 27u ""
  Pop $WorkspaceDBLabel
  Call RefreshWorkspaceDatabasePreview
  ${NSD_CreateLabel} 0 101u 100% 36u "Choose the existing workspace database folder to reuse its metadata. Setup does not migrate or delete old databases. Automatic updates keep both database locations."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function RefreshWorkspaceDatabasePreview
  ${NSD_GetText} $WorkspaceDBField $WorkspaceDBDir
  ${NSD_SetText} $WorkspaceDBLabel "Workspace file: $WorkspaceDBDir\workspace.sqlite"
FunctionEnd

Function WorkspaceDatabasePathChanged
  Pop $0
  Call RefreshWorkspaceDatabasePreview
FunctionEnd

Function BrowseWorkspaceDatabase
  Pop $0
  ${NSD_GetText} $WorkspaceDBField $WorkspaceDBDir
  nsDialogs::SelectFolderDialog "Select Workspace Backend database folder" "$WorkspaceDBDir"
  Pop $0
  StrCmp $0 "error" workspaceBrowseDone
  ${NSD_SetText} $WorkspaceDBField "$0"
  Call RefreshWorkspaceDatabasePreview
  workspaceBrowseDone:
FunctionEnd

Function ValidateWorkspaceDatabaseDirectory
  ; Reuse identical path canonicalization and managed-payload protection.
  Push $DBDir
  StrCpy $DBDir $WorkspaceDBDir
  Call ValidateDatabaseDirectory
  StrCpy $WorkspaceDBDir $DBDir
  Pop $DBDir
  IfErrors invalidWorkspaceDatabase
  StrCmp "$WorkspaceDBDir" "$DBDir" invalidWorkspaceDatabase
  ClearErrors
  Return
  invalidWorkspaceDatabase:
    SetErrors
FunctionEnd

Function WorkspaceDatabasePageLeave
  ${NSD_GetText} $WorkspaceDBField $WorkspaceDBDir
  Call ValidateWorkspaceDatabaseDirectory
  IfErrors 0 +3
    MessageBox MB_ICONSTOP "Choose an absolute local Workspace Backend database folder outside the managed app, different from the Session Backend database folder."
    Abort
FunctionEnd

Section "Homegrowth Harness (required)" Main
  SectionIn RO
  SetShellVarContext current
  ; Show normal install progress, then close automatically after updating.
  StrCmp $UpdateMode "1" 0 +2
    SetAutoClose true
  ; Repeat the validation for silent installs (/S), which bypass UI pages.
  Call ValidateInstallDirectory
  IfErrors 0 safeInstall
    SetErrorLevel 2
    MessageBox MB_ICONSTOP|MB_OK "The selected installation folder is too long or unsafe. Setup has not changed its contents." /SD IDOK
    Abort
  safeInstall:
  StrCmp $UpdateMode "1" databaseSafe
  Call ValidateDatabaseDirectory
  IfErrors databaseInvalid
  Call ValidateWorkspaceDatabaseDirectory
  IfErrors 0 databaseSafe
  databaseInvalid:
    SetErrorLevel 2
    MessageBox MB_ICONSTOP|MB_OK "Both database directories must be distinct absolute local paths outside the managed app." /SD IDOK
    Abort
  databaseSafe:

  ; The application lives under a dedicated directory so uninstalling does
  ; not recursively erase anything else in a user-selected parent directory.
  ; Configs stay beside the application/repo. Preserve existing choices when
  ; extracting a new release, rather than replacing them with shipped defaults.
  InitPluginsDir
  IfFileExists "$INSTDIR\app\resources\app\configs\*.*" 0 configsSaved
  CreateDirectory "$PLUGINSDIR\saved-configs"
  ClearErrors
  CopyFiles /SILENT "$INSTDIR\app\resources\app\configs\*.*" "$PLUGINSDIR\saved-configs"
  IfErrors installFailed
  configsSaved:
  SetOutPath "$INSTDIR\app"
  ClearErrors
  File /r "${HH_STAGE}\*"
  IfErrors installFailed
  IfFileExists "$PLUGINSDIR\saved-configs\*.*" 0 configsRestored
  ClearErrors
  CopyFiles /SILENT "$PLUGINSDIR\saved-configs\*.*" "$INSTDIR\app\resources\app\configs"
  IfErrors installFailed
  configsRestored:
  ; The selected database directory and relocated runtime paths are materialized
  ; by the bundled Node setup script, never guessed by Desktop runtime code.
  ; Deploy runtime to LOCALAPPDATA on both fresh installs and updates.
  ; Updates omit both database arguments to preserve the saved locators.
  StrCmp $UpdateMode "1" updateRuntime
  ; nsExec runs the same bundled Node configuration program without opening
  ; a console/Windows Terminal window over the visible NSIS progress page.
  nsExec::Exec '"$INSTDIR\app\resources\runtime\bin\node\node.exe" "$INSTDIR\app\resources\app\install-config.cjs" "$INSTDIR\app\resources\app" "$INSTDIR\app\resources\runtime" "$LOCALAPPDATA\Homegrowh Harness" "$DBDir" "$WorkspaceDBDir"'
  Pop $1
  StrCmp $1 0 configReady installFailed
  updateRuntime:
  nsExec::Exec '"$INSTDIR\app\resources\runtime\bin\node\node.exe" "$INSTDIR\app\resources\app\install-config.cjs" "$INSTDIR\app\resources\app" "$INSTDIR\app\resources\runtime" "$LOCALAPPDATA\Homegrowh Harness"'
  Pop $1
  StrCmp $1 0 configReady installFailed
  configReady:
  SetOutPath "$INSTDIR"
  FileOpen $0 "$INSTDIR\${HH_MARKER}" w
  FileWrite $0 "${HH_MARKER_TEXT}"
  FileClose $0
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Retire only our old shortcut files, never recurse through user folders.
  Delete "$SMPROGRAMS\${HH_LEGACY_STARTMENU}\Homegrowh Harness.lnk"
  Delete "$SMPROGRAMS\${HH_LEGACY_STARTMENU}\Uninstall.lnk"
  RMDir "$SMPROGRAMS\${HH_LEGACY_STARTMENU}"
  IfFileExists "$DESKTOP\Homegrowh Harness Preview.lnk" 0 legacyDesktopDone
  CreateShortCut "$DESKTOP\Homegrowth Harness Preview.lnk" "$INSTDIR\app\Homegrowh Harness.exe" "" "$INSTDIR\app\resources\app\host\desktop\homegrowth_harness.ico" 0
  Delete "$DESKTOP\Homegrowh Harness Preview.lnk"
  legacyDesktopDone:
  ClearErrors
  CreateDirectory "$SMPROGRAMS\${HH_STARTMENU}"
  CreateShortCut "$SMPROGRAMS\${HH_STARTMENU}\Homegrowth Harness.lnk" "$INSTDIR\app\Homegrowh Harness.exe" "" "$INSTDIR\app\resources\app\host\desktop\homegrowth_harness.ico" 0
  CreateShortCut "$SMPROGRAMS\${HH_STARTMENU}\Uninstall.lnk" "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "DisplayName" "Homegrowth Harness (Preview)"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "DisplayVersion" "${HH_VERSION}"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "Publisher" "Homegrowth Harness"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\app\Homegrowh Harness.exe"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  WriteRegDWORD HKCU "${HH_UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${HH_UNINSTALL_KEY}" "NoRepair" 1
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "QuietUninstallString" '$\"$INSTDIR\Uninstall.exe$\" /S'
  !ifdef HH_INSTALLED_KB
    WriteRegDWORD HKCU "${HH_UNINSTALL_KEY}" "EstimatedSize" ${HH_INSTALLED_KB}
  !endif
  IfErrors installFailed
  Goto installDone
  installFailed:
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "Setup could not install all files. Close Homegrowth Harness and retry. The installation is incomplete." /SD IDOK
    Abort
  installDone:
SectionEnd

Section /o "Desktop shortcut" DesktopShortcut
  SetShellVarContext current
  CreateShortCut "$DESKTOP\Homegrowth Harness Preview.lnk" "$INSTDIR\app\Homegrowh Harness.exe" "" "$INSTDIR\app\resources\app\host\desktop\homegrowth_harness.ico" 0
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${Main} "Application, bundled runtimes and preinstalled extensions. MCP server list starts empty."
  !insertmacro MUI_DESCRIPTION_TEXT ${DesktopShortcut} "Add a shortcut on your desktop. A Start menu shortcut is always created."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Function un.onInit
  ; An uninstaller copied to an arbitrary directory must NEVER be able to
  ; recursively delete that directory. Require our exact owned marker first.
  IfFileExists "$INSTDIR\${HH_MARKER}" 0 reject
  FileOpen $0 "$INSTDIR\${HH_MARKER}" r
  IfErrors reject
  FileRead $0 $1
  FileClose $0
  StrCmp "$1" "${HH_MARKER_TEXT}" 0 reject
  StrCmp "$INSTDIR" "$LOCALAPPDATA\Programs\Homegrowh Harness" reject
  GetFullPathName $2 "$INSTDIR"
  StrCpy $3 "$2" 3
  StrCmp "$2" "$3" reject
  Return
  reject:
    MessageBox MB_ICONSTOP|MB_OK "Cannot verify this Homegrowth Harness installation. No files will be removed." /SD IDOK
    Abort
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\${HH_STARTMENU}\Homegrowth Harness.lnk"
  Delete "$SMPROGRAMS\${HH_STARTMENU}\Uninstall.lnk"
  RMDir "$SMPROGRAMS\${HH_STARTMENU}"
  ; Keep repo-local configs (including database selection) after uninstall.
  IfFileExists "$INSTDIR\app\resources\app\configs\*.*" 0 uninstallConfigsSaved
  CreateDirectory "$INSTDIR\configs"
  ClearErrors
  CopyFiles /SILENT "$INSTDIR\app\resources\app\configs\*.*" "$INSTDIR\configs"
  IfErrors 0 uninstallConfigsSaved
    SetErrorLevel 1
    Abort
  uninstallConfigsSaved:
  ; Remove owned payload first; do not report success while locked files remain.
  ClearErrors
  RMDir /r "$INSTDIR\app"
  IfErrors 0 +4
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "Some application files are in use. Close Homegrowth Harness and run Uninstall again. User data has not been removed." /SD IDOK
    Abort
  Delete "$DESKTOP\Homegrowth Harness Preview.lnk"
  Delete "$DESKTOP\Homegrowh Harness Preview.lnk"
  DeleteRegKey HKCU "${HH_UNINSTALL_KEY}"
  Delete "$INSTDIR\${HH_MARKER}"
  Delete "$INSTDIR\Uninstall.exe"
  ; RMDir without /r leaves any unrelated user files intact.
  RMDir "$INSTDIR"
SectionEnd
