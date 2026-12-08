!macro FindYouTubeTool executable output
  SearchPath ${output} "${executable}.exe"
  ${if} ${output} == ""
  ${andIf} ${FileExists} "$LOCALAPPDATA\Microsoft\WinGet\Links\${executable}.exe"
    StrCpy ${output} "$LOCALAPPDATA\Microsoft\WinGet\Links\${executable}.exe"
  ${endIf}
!macroend

!macro InstallYouTubeTool package
  DetailPrint "Installing ${package} for YouTube import..."
  nsExec::ExecToLog '"$LOCALAPPDATA\Microsoft\WindowsApps\winget.exe" install --id ${package} --exact --source winget --scope user --no-upgrade --silent --accept-source-agreements --accept-package-agreements --disable-interactivity'
  Pop $0
  ; WinGet returns 0x8A150061 if the package is already installed.
  ${if} $0 != "0"
  ${andIf} $0 != "-1978335135"
    StrCpy $3 "1"
  ${endIf}
!macroend

!macro customInstall
  Push $0
  Push $1
  Push $3
  StrCpy $3 "0"

  !insertmacro FindYouTubeTool "yt-dlp" $0
  ${if} $0 == ""
    !insertmacro InstallYouTubeTool "yt-dlp.yt-dlp"
  ${endIf}

  !insertmacro FindYouTubeTool "deno" $0
  ${if} $0 == ""
    !insertmacro InstallYouTubeTool "DenoLand.Deno"
  ${endIf}

  !insertmacro FindYouTubeTool "ffmpeg" $0
  !insertmacro FindYouTubeTool "ffprobe" $1
  ${if} $0 == ""
  ${orIf} $1 == ""
    !insertmacro InstallYouTubeTool "Gyan.FFmpeg"
  ${endIf}

  ${if} $3 == "1"
  ${andIfNot} ${Silent}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Some YouTube import tools could not be installed. LoopPartner can still open. Check your internet connection and Windows App Installer (WinGet), then run this setup again."
  ${endIf}
  Pop $3
  Pop $1
  Pop $0
!macroend
