package control

import (
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const pipePrefix = `\\.\pipe\lychee-netd-`

var (
	modkernel32                  = windows.NewLazySystemDLL("kernel32.dll")
	procGetNamedPipeClientProcID = modkernel32.NewProc("GetNamedPipeClientProcessId")
	modadvapi32                  = windows.NewLazySystemDLL("advapi32.dll")
	procCheckTokenMembership     = modadvapi32.NewProc("CheckTokenMembership")
)

func Listen(path string) (*Transport, int, error) {
	if code, err := requireElevatedAdmin(); err != nil {
		return nil, code, err
	}
	sid, err := ownUserSID()
	if err != nil {
		return nil, ExitRefused, err
	}
	want := pipePrefix + sid.String()
	if path != want {
		return nil, ExitRefused, fmt.Errorf("pipe name must be %s", want)
	}
	return listenPipe(path, sid)
}

// listenPipe creates the first instance of the pipe at path, owned by sid and
// open only to sid and SYSTEM. Listen calls it once the token and the name
// have passed their checks. Tests call it directly with a private name, so
// they need neither elevation nor the user's real pipe name.
func listenPipe(path string, sid *windows.SID) (*Transport, int, error) {
	sddl := fmt.Sprintf("O:%sD:P(A;;GRGW;;;%s)(A;;GA;;;SY)", sid.String(), sid.String())
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, ExitTransport, err
	}
	sa := &windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	first, err := createPipeInstance(path, sa, true)
	if err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY) {
			return nil, ExitTransport, fmt.Errorf("pipe name already in use: %w", err)
		}
		return nil, ExitTransport, err
	}
	ln := &pipeListener{path: path, sa: sa, next: first}
	sidStr := sid.String()
	return &Transport{
		Listener:  ln,
		Auth:      AuthInfo{Model: "windows_pipe_sid", Privilege: "elevated", SID: &sidStr},
		PeerCheck: pipePeerCheck(sid),
		cleanup:   func() { ln.Close() },
	}, ExitOK, nil
}

func requireElevatedAdmin() (int, error) {
	token := windows.GetCurrentProcessToken()
	if !token.IsElevated() {
		return ExitNeedsAdmin, errors.New("the network helper needs an elevated administrator token")
	}
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return ExitNeedsAdmin, err
	}
	var isMember int32
	r, _, e := procCheckTokenMembership.Call(0, uintptr(unsafe.Pointer(admins)), uintptr(unsafe.Pointer(&isMember)))
	if r == 0 {
		return ExitNeedsAdmin, e
	}
	if isMember == 0 {
		return ExitNeedsAdmin, errors.New("the helper's token is not a member of Administrators")
	}
	return ExitOK, nil
}

func ownUserSID() (*windows.SID, error) {
	token := windows.GetCurrentProcessToken()
	u, err := token.GetTokenUser()
	if err != nil {
		return nil, err
	}
	return u.User.Sid, nil
}

func createPipeInstance(path string, sa *windows.SecurityAttributes, first bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return windows.InvalidHandle, err
	}
	openMode := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		openMode |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	pipeMode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	h, err := windows.CreateNamedPipe(name, openMode, pipeMode, PendingConns, 65536, 65536, 0, sa)
	if err != nil {
		return windows.InvalidHandle, err
	}
	return h, nil
}

// pipeListener accepts clients on a named pipe. l.next is the instance that
// waits for the next client, or InvalidHandle when the last Accept could not
// create one. Only Close closes l.next; Accept never closes an instance,
// because the first one carries FILE_FLAG_FIRST_PIPE_INSTANCE and closing it
// could free the name for someone else. An instance Accept returns belongs
// to its pipeConn.
type pipeListener struct {
	mu     sync.Mutex
	path   string
	sa     *windows.SecurityAttributes
	next   windows.Handle
	closed bool
}

// errClientGone means a client opened the pending instance and closed it
// again before ConnectNamedPipe completed. The instance is still ours and
// only needs DisconnectNamedPipe before it can wait for the next client.
var errClientGone = errors.New("pipe client closed before it was accepted")

// pipeRetryDelay is how long Accept waits before trying again to create an
// instance when every instance the cap allows is connected.
const pipeRetryDelay = 100 * time.Millisecond

// Accept waits for a client on l.next and returns that instance as a
// connection. Before it returns, it takes the instance out of l.next and
// creates the next one, so a connected instance is never handed out twice.
// A client that closes before it is accepted only resets the instance.
// Accept returns net.ErrClosed once Close has run. Any other error is
// returned after the instance is reset; the instance stays in l.next and
// the next call waits on it again.
func (l *pipeListener) Accept() (net.Conn, error) {
	for {
		h, err := l.pending()
		if errors.Is(err, windows.ERROR_PIPE_BUSY) {
			time.Sleep(pipeRetryDelay)
			continue
		}
		if err != nil {
			return nil, err
		}

		// Close may close h while connectPipe runs. The wait then ends with
		// an error, and Accept sees closed before it touches h again.
		err = connectPipe(h)

		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, net.ErrClosed
		}
		if err != nil {
			// Reset h so it can wait for the next client. An instance that
			// is already disconnected needs no reset. If the reset fails,
			// return rather than retry at once, so a stuck instance cannot
			// spin this loop.
			reset := windows.DisconnectNamedPipe(h)
			l.mu.Unlock()
			if reset != nil && !errors.Is(reset, windows.ERROR_PIPE_NOT_CONNECTED) {
				return nil, fmt.Errorf("reset pipe instance after %v: %w", err, reset)
			}
			if errors.Is(err, errClientGone) {
				continue
			}
			return nil, err
		}
		l.next = windows.InvalidHandle
		if nh, err := createPipeInstance(l.path, l.sa, false); err == nil {
			l.next = nh
		}
		l.mu.Unlock()
		return newPipeConn(h), nil
	}
}

// pending returns the instance that waits for the next client, creating it
// first if the last Accept could not. At the instance cap the error is
// ERROR_PIPE_BUSY.
func (l *pipeListener) pending() (windows.Handle, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return windows.InvalidHandle, net.ErrClosed
	}
	if l.next == windows.InvalidHandle {
		h, err := createPipeInstance(l.path, l.sa, false)
		if err != nil {
			return windows.InvalidHandle, err
		}
		l.next = h
	}
	return l.next, nil
}

func (l *pipeListener) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil
	}
	l.closed = true
	if l.next != windows.InvalidHandle {
		windows.CancelIoEx(l.next, nil)
		windows.CloseHandle(l.next)
		l.next = windows.InvalidHandle
	}
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr(l.path) }

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

// connectPipe waits until a client is connected to the instance h. It
// returns errClientGone when a client opened h and closed it again first.
func connectPipe(h windows.Handle) error {
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(ev)
	ov := &windows.Overlapped{HEvent: ev}
	err = windows.ConnectNamedPipe(h, ov)
	switch {
	case err == nil || errors.Is(err, windows.ERROR_PIPE_CONNECTED):
		return nil
	case errors.Is(err, windows.ERROR_NO_DATA):
		return errClientGone
	case !errors.Is(err, windows.ERROR_IO_PENDING):
		return err
	}
	if _, err := windows.WaitForSingleObject(ev, windows.INFINITE); err != nil {
		return err
	}
	var transferred uint32
	err = windows.GetOverlappedResult(h, ov, &transferred, false)
	if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_NO_DATA) {
		return errClientGone
	}
	return err
}

type pipeConn struct {
	h      windows.Handle
	mu     sync.Mutex
	closed bool
	rdDead time.Time
	wrDead time.Time
}

func newPipeConn(h windows.Handle) *pipeConn { return &pipeConn{h: h} }

func (c *pipeConn) handle() windows.Handle { return c.h }

func (c *pipeConn) op(p []byte, write bool, deadline time.Time) (int, error) {
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ev)
	ov := &windows.Overlapped{HEvent: ev}
	var done uint32
	if write {
		err = windows.WriteFile(c.h, p, &done, ov)
	} else {
		err = windows.ReadFile(c.h, p, &done, ov)
	}
	if err != nil && errors.Is(err, windows.ERROR_IO_PENDING) {
		timeout := uint32(windows.INFINITE)
		if !deadline.IsZero() {
			ms := time.Until(deadline).Milliseconds()
			if ms <= 0 {
				return c.cancel(ov, &done)
			}
			timeout = uint32(ms)
		}
		s, werr := windows.WaitForSingleObject(ev, timeout)
		if werr != nil {
			return 0, werr
		}
		if s == uint32(windows.WAIT_TIMEOUT) {
			return c.cancel(ov, &done)
		}
		err = windows.GetOverlappedResult(c.h, ov, &done, false)
	}
	if err != nil {
		return int(done), err
	}
	return int(done), nil
}

// cancel stops a request that ran past its deadline. The kernel writes to ov
// and the buffer until the request completes, so cancel waits for that
// before returning. A request that completed before the cancel took effect
// keeps its result.
func (c *pipeConn) cancel(ov *windows.Overlapped, done *uint32) (int, error) {
	windows.CancelIoEx(c.h, ov)
	err := windows.GetOverlappedResult(c.h, ov, done, true)
	if errors.Is(err, windows.ERROR_OPERATION_ABORTED) {
		return int(*done), timeoutError{}
	}
	return int(*done), err
}

func (c *pipeConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	d := c.rdDead
	c.mu.Unlock()
	n, err := c.op(p, false, d)
	if err != nil && n == 0 {
		return 0, err
	}
	return n, err
}

func (c *pipeConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	d := c.wrDead
	c.mu.Unlock()
	return c.op(p, true, d)
}

// closeFlushWait bounds how long Close waits for the client to read what was
// written last.
const closeFlushWait = 2 * time.Second

func (c *pipeConn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	windows.CancelIoEx(c.h, nil)
	// DisconnectNamedPipe discards whatever the client has not read yet, such as
	// the answer to quit written just before the helper exits. FlushFileBuffers
	// waits until the client has read it. It returns at once when the client is
	// gone, and a client that stopped reading is waited for only closeFlushWait:
	// DisconnectNamedPipe then closes its end, which ends the flush too.
	flushed := make(chan struct{})
	go func() {
		windows.FlushFileBuffers(c.h)
		close(flushed)
	}()
	select {
	case <-flushed:
	case <-time.After(closeFlushWait):
	}
	windows.DisconnectNamedPipe(c.h)
	<-flushed
	return windows.CloseHandle(c.h)
}

func (c *pipeConn) LocalAddr() net.Addr  { return pipeAddr("lychee-netd") }
func (c *pipeConn) RemoteAddr() net.Addr { return pipeAddr("client") }

func (c *pipeConn) SetDeadline(t time.Time) error {
	c.SetReadDeadline(t)
	c.SetWriteDeadline(t)
	return nil
}

func (c *pipeConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.rdDead = t
	c.mu.Unlock()
	return nil
}

func (c *pipeConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.wrDead = t
	c.mu.Unlock()
	return nil
}

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }

func pipePeerCheck(authSID *windows.SID) func(net.Conn) (PeerInfo, error) {
	return func(nc net.Conn) (PeerInfo, error) {
		pc, ok := nc.(*pipeConn)
		if !ok {
			return PeerInfo{}, errors.New("not a pipe connection")
		}
		var pid uint32
		r, _, e := procGetNamedPipeClientProcID.Call(uintptr(pc.handle()), uintptr(unsafe.Pointer(&pid)))
		if r == 0 {
			return PeerInfo{}, e
		}
		proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
		if err != nil {
			return PeerInfo{PID: int(pid)}, err
		}
		defer windows.CloseHandle(proc)
		var token windows.Token
		if err := windows.OpenProcessToken(proc, windows.TOKEN_QUERY, &token); err != nil {
			return PeerInfo{PID: int(pid)}, err
		}
		defer token.Close()
		u, err := token.GetTokenUser()
		if err != nil {
			return PeerInfo{PID: int(pid)}, err
		}
		info := PeerInfo{PID: int(pid), SID: u.User.Sid.String()}
		if !windows.EqualSid(u.User.Sid, authSID) {
			return info, fmt.Errorf("client sid %s is not authorized", info.SID)
		}
		return info, nil
	}
}

func CheckPrivilege() (int, error) {
	return requireElevatedAdmin()
}

func SelfCheck(io.Writer) (int, error) { return ExitOK, nil }
