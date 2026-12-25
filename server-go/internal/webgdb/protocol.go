package webgdb

import "encoding/json"

// ProtocolVersion is the version of the browser <-> server WebSocket
// protocol. It is independent of the MCP protocol revision.
const ProtocolVersion = 1

// Wire message types used on the browser <-> server WebSocket.
const (
	messageWelcome  = "welcome"
	messageHello    = "hello"
	messageState    = "state"
	messageRequest  = "request"
	messageResponse = "response"
)

// browser -> server messages

type helloMessage struct {
	Type     string          `json:"type"`
	Protocol int             `json:"protocol"`
	Client   *browserClient  `json:"client,omitempty"`
	State    json.RawMessage `json:"state,omitempty"`
}

type browserClient struct {
	Name    string `json:"name,omitempty"`
	Version string `json:"version,omitempty"`
}

type stateMessage struct {
	Type  string          `json:"type"`
	State json.RawMessage `json:"state"`
}

type responseMessage struct {
	Type   string         `json:"type"`
	ID     string         `json:"id"`
	OK     bool           `json:"ok"`
	Result *commandResult `json:"result,omitempty"`
	Error  *wireError     `json:"error,omitempty"`
}

type wireError struct {
	Message string `json:"message"`
}

// server -> browser messages

type welcomeMessage struct {
	Type      string `json:"type"`
	Protocol  int    `json:"protocol"`
	SessionID string `json:"sessionId"`
}

type requestMessage struct {
	Type   string          `json:"type"`
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

const methodGDBCommand = "gdb.command"

type gdbCommandParams struct {
	Command        string  `json:"command"`
	TimeoutSeconds float64 `json:"timeoutSeconds,omitempty"`
}

type commandResult struct {
	Output string          `json:"output"`
	State  json.RawMessage `json:"state,omitempty"`
}
