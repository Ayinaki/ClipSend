; Explorer's Send To menu is a folder of shortcuts. The app already accepts
; file paths from a second launch, so a shortcut here makes that delivery route
; discoverable without a custom shell extension.
;
; "Compress with ClipSend" is a shell verb under SystemFileAssociations, one per
; video extension, so it shows in the main right-click menu instead of inside
; Open with. SystemFileAssociations carries verbs only: it never claims a default
; handler, so whichever app opens these files stays the one Windows uses.
;
; HKCU because the installer is per-user by default: the write needs no
; elevation, and the uninstaller removes exactly what it added. Player runs the
; verb once per selected file with "%1"; the app batches launches that arrive
; within 250 ms, so a multi-select still becomes one merge.

!macro clipsendWriteVerb ext
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\${ext}\shell\ClipSendCompress" "MUIVerb" "Compress with ClipSend"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\${ext}\shell\ClipSendCompress" "Icon" "$\"$INSTDIR\ClipSend.exe$\",0"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\${ext}\shell\ClipSendCompress" "MultiSelectModel" "Player"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\${ext}\shell\ClipSendCompress\command" "" "$\"$INSTDIR\ClipSend.exe$\" $\"%1$\""
!macroend

!macro clipsendDeleteVerb ext
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\${ext}\shell\ClipSendCompress"
!macroend

!macro customInstall
  CreateDirectory "$APPDATA\Microsoft\Windows\SendTo"
  CreateShortCut "$APPDATA\Microsoft\Windows\SendTo\ClipSend.lnk" "$INSTDIR\ClipSend.exe" "" "$INSTDIR\ClipSend.exe" 0
  !insertmacro clipsendWriteVerb ".mp4"
  !insertmacro clipsendWriteVerb ".mkv"
  !insertmacro clipsendWriteVerb ".mov"
  !insertmacro clipsendWriteVerb ".avi"
  !insertmacro clipsendWriteVerb ".webm"
!macroend

!macro customUnInstall
  Delete "$APPDATA\Microsoft\Windows\SendTo\ClipSend.lnk"
  !insertmacro clipsendDeleteVerb ".mp4"
  !insertmacro clipsendDeleteVerb ".mkv"
  !insertmacro clipsendDeleteVerb ".mov"
  !insertmacro clipsendDeleteVerb ".avi"
  !insertmacro clipsendDeleteVerb ".webm"
!macroend
