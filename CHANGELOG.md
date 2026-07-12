# Changelog

All notable changes to the Klikor Bridge extension are documented here.

## 1.0.0

Initial release.

- WebSocket client that connects to Klikor's desktop app (`ws://127.0.0.1:48969`
  by default) and executes `ExecuteCommandMessage`, `ExecuteTerminalCommandMessage`,
  `CreateTerminalMessage`, `InsertSnippetMessage`, and `OpenFolderMessage`.
- Reports active-window state via `ChangeActiveSessionMessage` on focus and on
  status bar click; reflects Klikor's `ActiveSessionChangedMessage` broadcasts.
- Single self-rescheduling reconnect (5s) on disconnect — replaces the
  timer-stacking behavior of the abandoned `nicollasr.vscode-streamdeck`
  extension it replaces.
- Status bar indicator: `$(plug) Klikor: Off` / `$(check) Klikor` /
  `$(star-full) Klikor`.
- Settings: `klikor.serverHost`, `klikor.serverPort` — changing either
  reconnects immediately.
