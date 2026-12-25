package webgdb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

const (
	wsReadLimit    = 16 << 20
	wsReadTimeout  = 90 * time.Second
	wsWriteTimeout = 15 * time.Second
	wsPingInterval = 30 * time.Second
)

var (
	// ErrSessionNotFound is returned when a caller names a debug session that
	// is not connected to this server.
	ErrSessionNotFound = errors.New("debug session not found")
	// ErrSessionNotReady is returned before the browser finished its hello
	// handshake.
	ErrSessionNotReady = errors.New("debug session is still connecting")
	// ErrSessionClosed is returned when the browser disconnects while a
	// command is waiting for its response.
	ErrSessionClosed = errors.New("debug session disconnected")
	// ErrCommandTimeout is returned when GDB does not answer before the
	// command deadline.
	ErrCommandTimeout = errors.New("timed out waiting for GDB")
)

// SessionNotFoundError is returned for a UUID that is not connected. It
// deliberately does not enumerate other active sessions: a session UUID is a
// per-user capability and must come from the browser user.
type SessionNotFoundError struct {
	ID string
}

func (e *SessionNotFoundError) Error() string {
	return fmt.Sprintf("no debug session %q; use the UUID shown in the browser's MCP 会话 window", e.ID)
}

func (e *SessionNotFoundError) Unwrap() error { return ErrSessionNotFound }

// CommandError is an error reported by the browser-side GDB.
type CommandError struct {
	Message string
}

func (e *CommandError) Error() string { return e.Message }

// SessionInfo is the JSON-friendly view of a browser debug session.
type SessionInfo struct {
	SessionID      string          `json:"session_id"`
	Ready          bool            `json:"ready"`
	ConnectedAt    time.Time       `json:"connected_at"`
	LastSeen       time.Time       `json:"last_seen"`
	RemoteAddr     string          `json:"remote_addr,omitempty"`
	Protocol       int             `json:"protocol,omitempty"`
	BrowserName    string          `json:"browser_name,omitempty"`
	BrowserVersion string          `json:"browser_version,omitempty"`
	State          json.RawMessage `json:"state,omitempty"`
}

// Hub owns every MCP <-> GDB/MI3 browser session connected over WebSocket.
// The WebSocket carries MCP tool calls and page state, not GDB RSP.
type Hub struct {
	log      *slog.Logger
	mu       sync.RWMutex
	sessions map[string]*session
}

func NewHub(logger *slog.Logger) *Hub {
	if logger == nil {
		logger = slog.Default()
	}
	return &Hub{
		log:      logger,
		sessions: make(map[string]*session),
	}
}

// session is one browser connection and its generated debug session UUID.
type session struct {
	id          string
	hub         *Hub
	conn        *websocket.Conn
	remoteAddr  string
	connectedAt time.Time
	writeMu     sync.Mutex

	mu        sync.RWMutex
	ready     bool
	protocol  int
	client    browserClient
	state     json.RawMessage
	lastSeen  time.Time
	pending   map[string]chan *responseMessage
	done      chan struct{}
	closeOnce sync.Once
}

var wsUpgrader = websocket.Upgrader{
	ReadBufferSize:   4096,
	WriteBufferSize:  4096,
	HandshakeTimeout: 10 * time.Second,
	// The browser bridge is same-origin; the upgrader's default CheckOrigin
	// enforces that.
}

// ServeWS upgrades a browser connection, assigns the debug session UUID, and
// serves that session until it disconnects.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	conn, err := wsUpgrader.Upgrade(w, r, nil)
	if err != nil {
		h.log.Debug("websocket upgrade failed", "remote", r.RemoteAddr, "error", err)
		return
	}
	now := time.Now()
	s := &session{
		id:          uuid.NewString(),
		hub:         h,
		conn:        conn,
		remoteAddr:  r.RemoteAddr,
		connectedAt: now,
		lastSeen:    now,
		state:       json.RawMessage("{}"),
		pending:     make(map[string]chan *responseMessage),
		done:        make(chan struct{}),
	}
	h.mu.Lock()
	h.sessions[s.id] = s
	h.mu.Unlock()

	h.log.Info("browser debug session connected", "session_id", s.id, "remote", s.remoteAddr)
	defer func() {
		s.markClosed()
		h.mu.Lock()
		if h.sessions[s.id] == s {
			delete(h.sessions, s.id)
		}
		h.mu.Unlock()
		_ = conn.Close()
		h.log.Info("browser debug session disconnected", "session_id", s.id)
	}()

	if err := s.writeJSON(welcomeMessage{
		Type:      messageWelcome,
		Protocol:  ProtocolVersion,
		SessionID: s.id,
	}); err != nil {
		return
	}

	stopPing := make(chan struct{})
	defer close(stopPing)
	go s.pingLoop(stopPing)
	s.readLoop()
}

func (s *session) pingLoop(stop <-chan struct{}) {
	ticker := time.NewTicker(wsPingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if err := s.conn.WriteControl(
				websocket.PingMessage,
				nil,
				time.Now().Add(10*time.Second),
			); err != nil {
				_ = s.conn.Close()
				return
			}
		case <-stop:
			return
		case <-s.done:
			return
		}
	}
}

func (s *session) readLoop() {
	s.conn.SetReadLimit(wsReadLimit)
	_ = s.conn.SetReadDeadline(time.Now().Add(wsReadTimeout))
	s.conn.SetPongHandler(func(string) error {
		s.touch()
		return s.conn.SetReadDeadline(time.Now().Add(wsReadTimeout))
	})
	for {
		_, data, err := s.conn.ReadMessage()
		if err != nil {
			return
		}
		s.touch()
		_ = s.conn.SetReadDeadline(time.Now().Add(wsReadTimeout))
		s.handleMessage(data)
	}
}

func (s *session) handleMessage(data []byte) {
	var envelope struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &envelope); err != nil {
		s.hub.log.Warn("invalid browser message", "session_id", s.id, "error", err)
		return
	}
	switch envelope.Type {
	case messageHello:
		var msg helloMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			s.hub.log.Warn("invalid hello message", "session_id", s.id, "error", err)
			return
		}
		if msg.Protocol != ProtocolVersion {
			s.hub.log.Warn(
				"unsupported browser protocol",
				"session_id", s.id,
				"protocol", msg.Protocol,
				"expected", ProtocolVersion,
			)
			_ = s.conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "unsupported protocol"),
				time.Now().Add(time.Second),
			)
			_ = s.conn.Close()
			return
		}
		if len(msg.State) > 0 {
			s.updateState(msg.State)
		}
		s.mu.Lock()
		s.ready = true
		s.protocol = msg.Protocol
		if msg.Client != nil {
			s.client = *msg.Client
		}
		s.mu.Unlock()
		s.hub.log.Info("browser debug session ready", "session_id", s.id)
	case messageState:
		var msg stateMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			s.hub.log.Warn("invalid state message", "session_id", s.id, "error", err)
			return
		}
		if len(msg.State) > 0 {
			s.updateState(msg.State)
		}
	case messageResponse:
		var msg responseMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			s.hub.log.Warn("invalid response message", "session_id", s.id, "error", err)
			return
		}
		if msg.ID == "" {
			return
		}
		s.mu.Lock()
		waiter := s.pending[msg.ID]
		delete(s.pending, msg.ID)
		s.mu.Unlock()
		if waiter == nil {
			s.hub.log.Debug("response for unknown request", "session_id", s.id, "request_id", msg.ID)
			return
		}
		waiter <- &msg
	default:
		s.hub.log.Debug("ignoring browser message", "session_id", s.id, "type", envelope.Type)
	}
}

func (s *session) updateState(raw json.RawMessage) {
	var parsed BrowserState
	parseErr := json.Unmarshal(raw, &parsed)
	if parseErr != nil {
		s.hub.log.Warn("invalid browser state", "session_id", s.id, "error", parseErr)
		return
	}
	copied := append(json.RawMessage(nil), raw...)
	s.mu.Lock()
	s.state = copied
	s.lastSeen = time.Now()
	s.mu.Unlock()
}

func (s *session) touch() {
	s.mu.Lock()
	s.lastSeen = time.Now()
	s.mu.Unlock()
}

func (s *session) writeJSON(v any) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_ = s.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
	return s.conn.WriteJSON(v)
}

func (s *session) markClosed() {
	s.closeOnce.Do(func() {
		close(s.done)
	})
	s.mu.Lock()
	s.ready = false
	s.pending = make(map[string]chan *responseMessage)
	s.mu.Unlock()
}

func (s *session) info() SessionInfo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	state := append(json.RawMessage(nil), s.state...)
	return SessionInfo{
		SessionID:      s.id,
		Ready:          s.ready,
		ConnectedAt:    s.connectedAt,
		LastSeen:       s.lastSeen,
		RemoteAddr:     s.remoteAddr,
		Protocol:       s.protocol,
		BrowserName:    s.client.Name,
		BrowserVersion: s.client.Version,
		State:          state,
	}
}

// List returns a snapshot of every connected browser session.
func (h *Hub) List() []SessionInfo {
	h.mu.RLock()
	sessions := make([]*session, 0, len(h.sessions))
	for _, s := range h.sessions {
		sessions = append(sessions, s)
	}
	h.mu.RUnlock()
	sort.Slice(sessions, func(i, j int) bool {
		return sessions[i].connectedAt.Before(sessions[j].connectedAt)
	})
	infos := make([]SessionInfo, 0, len(sessions))
	for _, s := range sessions {
		infos = append(infos, s.info())
	}
	return infos
}

// Get returns one connected browser session.
func (h *Hub) Get(id string) (SessionInfo, bool) {
	h.mu.RLock()
	s := h.sessions[id]
	h.mu.RUnlock()
	if s == nil {
		return SessionInfo{}, false
	}
	return s.info(), true
}

func (h *Hub) notFoundError(id string) *SessionNotFoundError {
	return &SessionNotFoundError{ID: id}
}

// Command sends one GDB console command to a browser session and waits for
// its output.
func (h *Hub) Command(ctx context.Context, sessionID, command string) (*commandResult, error) {
	h.mu.RLock()
	s := h.sessions[sessionID]
	h.mu.RUnlock()
	if s == nil {
		return nil, h.notFoundError(sessionID)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	select {
	case <-s.done:
		return nil, ErrSessionClosed
	default:
	}
	s.mu.RLock()
	ready := s.ready
	s.mu.RUnlock()
	if !ready {
		return nil, fmt.Errorf("%w (session %s)", ErrSessionNotReady, sessionID)
	}

	requestID := uuid.NewString()
	waiter := make(chan *responseMessage, 1)
	s.mu.Lock()
	if !s.ready {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w (session %s)", ErrSessionNotReady, sessionID)
	}
	s.pending[requestID] = waiter
	s.mu.Unlock()

	commandParams := gdbCommandParams{Command: command}
	if deadline, ok := ctx.Deadline(); ok {
		if remaining := time.Until(deadline).Seconds(); remaining > 0 {
			commandParams.TimeoutSeconds = remaining
		}
	}
	params, err := json.Marshal(commandParams)
	if err != nil {
		s.removePending(requestID)
		return nil, err
	}
	if err := s.writeJSON(requestMessage{
		Type:   messageRequest,
		ID:     requestID,
		Method: methodGDBCommand,
		Params: params,
	}); err != nil {
		s.removePending(requestID)
		return nil, fmt.Errorf("%w: %v", ErrSessionClosed, err)
	}

	select {
	case response := <-waiter:
		if response == nil {
			return nil, ErrSessionClosed
		}
		if response.Result != nil && len(response.Result.State) > 0 {
			s.updateState(response.Result.State)
		}
		if !response.OK {
			message := "GDB command failed"
			if response.Error != nil && response.Error.Message != "" {
				message = response.Error.Message
			}
			return nil, &CommandError{Message: message}
		}
		if response.Result == nil {
			return &commandResult{}, nil
		}
		return response.Result, nil
	case <-ctx.Done():
		s.removePending(requestID)
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("%w before the command finished", ErrCommandTimeout)
		}
		return nil, ctx.Err()
	case <-s.done:
		s.removePending(requestID)
		return nil, ErrSessionClosed
	}
}

func (s *session) removePending(id string) {
	s.mu.Lock()
	delete(s.pending, id)
	s.mu.Unlock()
}

// CloseAll closes every browser connection. Sessions unregister themselves
// from their read loops.
func (h *Hub) CloseAll() {
	h.mu.RLock()
	sessions := make([]*session, 0, len(h.sessions))
	for _, s := range h.sessions {
		sessions = append(sessions, s)
	}
	h.mu.RUnlock()
	for _, s := range sessions {
		_ = s.conn.Close()
	}
}
