package webgdb

import "encoding/json"

// BrowserState is the subset of the browser debugger state that this server
// understands. The browser may send additional fields; they are retained in
// the raw state returned to MCP clients.
type BrowserState struct {
	Generation                int             `json:"generation"`
	Starting                  bool            `json:"starting"`
	GDBReady                  bool            `json:"gdbReady"`
	GDBExited                 bool            `json:"gdbExited"`
	GDBFailed                 bool            `json:"gdbFailed"`
	Running                   bool            `json:"running"`
	TargetMode                string          `json:"targetMode"`
	TargetAttached            bool            `json:"targetAttached"`
	TargetOperationInProgress bool            `json:"targetOperationInProgress"`
	SetupPending              int             `json:"setupPending"`
	Program                   *string         `json:"program"`
	ProgramLoaded             bool            `json:"programLoaded"`
	Coredump                  json.RawMessage `json:"coredump"`
	Script                    json.RawMessage `json:"script"`
	ConsoleEnabled            bool            `json:"consoleEnabled"`
}

// ReadyForCommands reports whether the browser GDB console can accept a
// command right now.
func (s BrowserState) ReadyForCommands() bool {
	return s.GDBReady &&
		!s.Starting &&
		!s.GDBExited &&
		!s.GDBFailed &&
		!s.Running &&
		s.SetupPending == 0 &&
		!s.TargetOperationInProgress
}
