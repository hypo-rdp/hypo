; HYPO NSIS Installer Custom Hook — Display Name Page
; Prompts for the user's HYPO display name during installation and writes UTF-16LE to
; %APPDATA%\HYPO\installer_nickname.txt, which HYPO imports on first launch into settings.json.

!macro NSIS_HOOK_PREFINISHPAGE
  Var HypoUserPage
  Var HypoUserLabel
  Var HypoUserInput
  Var HypoUserHint
  Var HypoUserName
  Var HypoDefaultUser

  Page custom HypoUsernamePageCreate HypoUsernamePageLeave

  Function HypoUsernamePageCreate
    ${If} $PassiveMode == 1
      Abort
    ${EndIf}

    !insertmacro MUI_HEADER_TEXT "Display Name" "Enter the username you want to appear as in HYPO."

    nsDialogs::Create 1018
    Pop $HypoUserPage
    ${If} $HypoUserPage == error
      Abort
    ${EndIf}

    ${If} $HypoUserName == ""
      ReadEnvStr $HypoDefaultUser USERNAME
      StrCpy $HypoUserName $HypoDefaultUser
    ${EndIf}

    ${NSD_CreateLabel} 0 10u 100% 14u "Your display name visible to other peers in rooms and chat:"
    Pop $HypoUserLabel

    ${NSD_CreateText} 0 28u 100% 14u "$HypoUserName"
    Pop $HypoUserInput
    SendMessage $HypoUserInput ${EM_SETLIMITTEXT} 32 0

    ${NSD_CreateLabel} 0 50u 100% 28u "This name is saved locally. You can change it anytime from Settings inside HYPO."
    Pop $HypoUserHint

    nsDialogs::Show
  FunctionEnd

  Function HypoUsernamePageLeave
    ${NSD_GetText} $HypoUserInput $HypoUserName
    ${If} $HypoUserName != ""
      CreateDirectory "$APPDATA\HYPO"
      FileOpen $0 "$APPDATA\HYPO\installer_nickname.txt" w
      ${If} $0 != ""
        FileWriteUTF16LE $0 "$HypoUserName"
        FileClose $0
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend
