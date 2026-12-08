Option Explicit
Dim fso, sh, base, edge, url, win
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

base = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = base

' start backend silently (returns immediately if already running)
sh.Run "cmd /c """ & base & "\desktop-start.bat""", 0, False
WScript.Sleep 1800

url = "http://127.0.0.1:3000/?desktop=1"
edge = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe"
If Not fso.FileExists(edge) Then edge = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Microsoft\Edge\Application\msedge.exe"
If Not fso.FileExists(edge) Then edge = "C:\Program Files\Google\Chrome\Application\chrome.exe"

If fso.FileExists(edge) Then
  win = """" & edge & """ --app=" & url & " --window-size=1360,840 --window-position=60,24 --user-data-dir=""" & base & "\.appdata"""
  sh.Run win, 1, False
Else
  sh.Run url, 1, False
End If
