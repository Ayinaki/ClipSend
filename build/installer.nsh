; Explorer's Send To menu is a folder of shortcuts. The app already accepts
; file paths from a second launch, so a shortcut here makes that delivery route
; discoverable without a custom shell extension.
!macro customInstall
  CreateDirectory "$APPDATA\Microsoft\Windows\SendTo"
  CreateShortCut "$APPDATA\Microsoft\Windows\SendTo\ClipSend.lnk" "$INSTDIR\ClipSend.exe" "" "$INSTDIR\ClipSend.exe" 0
!macroend

!macro customUnInstall
  Delete "$APPDATA\Microsoft\Windows\SendTo\ClipSend.lnk"
!macroend
