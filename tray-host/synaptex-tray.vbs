' Synaptex tray launcher (M2 T8).
'
' Starts tray-host\synaptex-tray.ps1 hidden (no console window).
' ASCII-only on purpose: Windows Script Host reads .vbs as ANSI unless the file
' is UTF-16, so keeping this file pure ASCII avoids mojibake in error messages.
' Invariant: this script only starts the .ps1 file; it does no file/registry/network work.
Option Explicit

Dim fso, sh, here, ps1, cmd

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = fso.BuildPath(here, "synaptex-tray.ps1")

If Not fso.FileExists(ps1) Then
  MsgBox "synaptex-tray.ps1 not found:" & vbCrLf & ps1, vbCritical, "Synaptex"
  WScript.Quit 1
End If

' Run from the repository root so that dist/src/server/main.js resolves.
sh.CurrentDirectory = fso.GetParentFolderName(here)

' 0 = hidden window, False = do not wait. -ExecutionPolicy Bypass applies to this
' process only (machine/user policy is not modified). -NonInteractive prevents a
' hidden session from blocking on an interactive prompt.
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """"

sh.Run cmd, 0, False
WScript.Quit 0
