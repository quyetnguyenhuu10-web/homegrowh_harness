; Per-user Homegrowh Harness installer. It packages an existing verified stage.
; No C++/TypeScript builds or source changes occur on a user's PC.
!include "MUI2.nsh"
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
!define HH_STARTMENU "Homegrowh Harness Preview"

Unicode true
Name "Homegrowh Harness"
OutFile "${HH_OUTPUT}"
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
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "Select the folder where Homegrowh Harness will be installed. You can type a path or click Browse. Existing projects and the development runtime are protected."
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Installation folder"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryPageLeave
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Only the managed 'app' subtree is recursively removed by the uninstaller.
; Other files in a user-selected parent folder are left untouched.
Function ValidateInstallDirectory
  ClearErrors
  StrCmp "$INSTDIR" "" invalid
  GetFullPathName $0 "$INSTDIR"
  IfErrors invalid
  StrCpy $INSTDIR "$0"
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
    MessageBox MB_ICONSTOP "Choose another installation folder. This directory is protected or contains an installation not managed by this Setup."
    Abort
FunctionEnd

Section "Homegrowh Harness" Main
  SetShellVarContext current
  ; Repeat the validation for silent installs (/S), which bypass UI pages.
  Call ValidateInstallDirectory
  IfErrors 0 +3
    MessageBox MB_ICONSTOP "The selected installation folder is unsafe. Setup will not overwrite its contents."
    Abort

  ; The application lives under a dedicated directory so uninstalling does
  ; not recursively erase anything else in a user-selected parent directory.
  SetOutPath "$INSTDIR\app"
  File /r "${HH_STAGE}\*"
  SetOutPath "$INSTDIR"
  FileOpen $0 "$INSTDIR\${HH_MARKER}" w
  FileWrite $0 "${HH_MARKER_TEXT}"
  FileClose $0
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateDirectory "$SMPROGRAMS\${HH_STARTMENU}"
  CreateShortCut "$SMPROGRAMS\${HH_STARTMENU}\Homegrowh Harness.lnk" "$INSTDIR\app\Homegrowh Harness.exe"
  CreateShortCut "$SMPROGRAMS\${HH_STARTMENU}\Uninstall.lnk" "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "DisplayName" "Homegrowh Harness (Preview)"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "DisplayVersion" "${HH_VERSION}"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "Publisher" "Homegrowh Harness"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\app\Homegrowh Harness.exe"
  WriteRegStr HKCU "${HH_UNINSTALL_KEY}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  WriteRegDWORD HKCU "${HH_UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${HH_UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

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
    MessageBox MB_ICONSTOP "Cannot verify this Homegrowh Harness installation. No files will be removed."
    Abort
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\${HH_STARTMENU}\Homegrowh Harness.lnk"
  Delete "$SMPROGRAMS\${HH_STARTMENU}\Uninstall.lnk"
  RMDir "$SMPROGRAMS\${HH_STARTMENU}"
  DeleteRegKey HKCU "${HH_UNINSTALL_KEY}"
  RMDir /r "$INSTDIR\app"
  Delete "$INSTDIR\${HH_MARKER}"
  Delete "$INSTDIR\Uninstall.exe"
  ; RMDir without /r leaves any unrelated user files intact.
  RMDir "$INSTDIR"
SectionEnd
