@echo off
rem Starts the segment replay helper with the game; it ends by itself when the game does.
rem In Steam: Momentum Mod > Properties > General > Launch options:
rem   "<this folder>\with-game.cmd" %command%
if "%~1"=="" (
  echo Steam starts this: see the launch option in this file.
  exit /b 1
)
start "Segment replays" /min /D "%~dp0..\.." cmd /c npm run -s segment-replay -- --with-game
start "" %*
