//go:build windows

package control

import (
	"bufio"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// needsAdminEnv makes the test binary run serveChecksForTest instead of the
// tests. TestWindowsRequiresElevatedToken sets it for its child process.
const needsAdminEnv = "LYCHEE_NETD_TEST_NEEDS_ADMIN"

func TestMain(m *testing.M) {
	if os.Getenv(needsAdminEnv) != "" {
		os.Exit(serveChecksForTest())
	}
	os.Exit(m.Run())
}

func requireElevated(t *testing.T) {
	t.Helper()
	if !windows.GetCurrentProcessToken().IsElevated() {
		t.Skip("needs an elevated administrator token")
	}
}

func testPipeName() string { return pipePrefix + "test-" + rand.Text() }

// listenTestPipe creates a pipe with Listen's security descriptor and
// listener under a private name, for the test's own user. It needs no
// elevation and never touches the user's real pipe name.
func listenTestPipe(t *testing.T) (*Transport, string) {
	t.Helper()
	sid, err := ownUserSID()
	if err != nil {
		t.Fatal(err)
	}
	path := testPipeName()
	tr, code, err := listenPipe(path, sid)
	if err != nil {
		t.Fatalf("listen on %s: code %d err %v", path, code, err)
	}
	t.Cleanup(tr.Close)
	return tr, path
}

// openPipe opens the client end of path once.
func openPipe(path string) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return windows.InvalidHandle, err
	}
	return windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
}

// dialTestPipe opens the client end of path as a connection. It retries
// while no instance is listening, as a client does after WaitNamedPipe.
func dialTestPipe(t *testing.T, path string) *pipeConn {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		h, err := openPipe(path)
		if err == nil {
			c := newPipeConn(h)
			t.Cleanup(func() { c.Close() })
			return c
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) || time.Now().After(deadline) {
			t.Fatalf("open %s: %v", path, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func acceptWithin(t *testing.T, ln net.Listener) *pipeConn {
	t.Helper()
	type result struct {
		nc  net.Conn
		err error
	}
	ch := make(chan result, 1)
	go func() {
		nc, err := ln.Accept()
		ch <- result{nc, err}
	}()
	select {
	case r := <-ch:
		if r.err != nil {
			t.Fatalf("Accept: %v", r.err)
		}
		pc := r.nc.(*pipeConn)
		t.Cleanup(func() { pc.Close() })
		return pc
	case <-time.After(3 * time.Second):
		t.Fatal("Accept did not return")
		return nil
	}
}

func TestPipeNameMustMatchSID(t *testing.T) {
	_, code, err := Listen(`\\.\pipe\lychee-netd-S-1-5-18`)
	if err == nil || (code != ExitRefused && code != ExitNeedsAdmin) {
		t.Fatalf("a mismatched pipe name must be refused, got code %d err %v", code, err)
	}
}

func TestOwnPipeNameAccepted(t *testing.T) {
	sid, err := ownUserSID()
	if err != nil {
		t.Fatal(err)
	}
	want := pipePrefix + sid.String()
	if !strings.HasPrefix(want, `\\.\pipe\lychee-netd-S-1-5`) {
		t.Fatalf("unexpected pipe name %q", want)
	}
	tr, code, err := Listen(want)
	if err != nil {
		if code == ExitNeedsAdmin {
			t.Skip("not elevated")
		}
		t.Fatalf("Listen on own pipe name failed: code %d err %v", code, err)
	}
	defer tr.Close()
	if tr.Auth.Model != "windows_pipe_sid" || tr.Auth.SID == nil {
		t.Fatalf("auth wrong: %+v", tr.Auth)
	}
}

func TestElevatedTokenGate(t *testing.T) {
	code, err := requireElevatedAdmin()
	if windows.GetCurrentProcessToken().IsElevated() {
		if code != ExitOK || err != nil {
			t.Fatalf("an elevated administrator token must pass, got code %d err %v", code, err)
		}
		return
	}
	if code != ExitNeedsAdmin || err == nil {
		t.Fatalf("a token that is not elevated must give exit %d, got code %d err %v", ExitNeedsAdmin, code, err)
	}
}

// TestPipeFirstInstance pre-creates the pipe name as a squatter or a second
// helper would. The helper must exit 5 instead of adding an instance to a
// pipe it does not own.
func TestPipeFirstInstance(t *testing.T) {
	sid, err := ownUserSID()
	if err != nil {
		t.Fatal(err)
	}
	refused := func(t *testing.T, listen func() (*Transport, int, error)) {
		t.Helper()
		tr, code, err := listen()
		if tr != nil {
			tr.Close()
		}
		if err == nil || code != ExitTransport {
			t.Fatalf("a pre-created name must give exit %d, got code %d err %v", ExitTransport, code, err)
		}
	}
	t.Run("private name", func(t *testing.T) {
		path := testPipeName()
		squat, err := createPipeInstance(path, nil, true)
		if err != nil {
			t.Fatal(err)
		}
		defer windows.CloseHandle(squat)
		refused(t, func() (*Transport, int, error) { return listenPipe(path, sid) })
	})
	t.Run("Listen", func(t *testing.T) {
		requireElevated(t)
		path := pipePrefix + sid.String()
		squat, err := createPipeInstance(path, nil, true)
		if err != nil {
			t.Skipf("cannot pre-create %s, is a helper running? %v", path, err)
		}
		defer windows.CloseHandle(squat)
		refused(t, func() (*Transport, int, error) { return Listen(path) })
	})
}

// TestPipeDACL reads back the security descriptor of a created instance.
// Generic rights may be mapped when the pipe is created, so it compares the
// ACEs' SIDs rather than the SDDL text.
func TestPipeDACL(t *testing.T) {
	user, err := ownUserSID()
	if err != nil {
		t.Fatal(err)
	}
	system, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		t.Fatal(err)
	}
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		t.Fatal(err)
	}
	if user.Equals(system) {
		t.Skip("running as SYSTEM: the user ACE and the SYSTEM ACE name the same SID")
	}
	tr, _ := listenTestPipe(t)
	sd, err := windows.GetSecurityInfo(tr.Listener.(*pipeListener).next, windows.SE_KERNEL_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}

	owner, _, err := sd.Owner()
	if err != nil {
		t.Fatal(err)
	}
	if !owner.Equals(user) {
		t.Fatalf("owner is %s, want the user %s", owner, user)
	}
	control, _, err := sd.Control()
	if err != nil {
		t.Fatal(err)
	}
	if control&windows.SE_DACL_PROTECTED == 0 {
		t.Fatalf("DACL is not protected: %s", sd)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if dacl == nil {
		t.Fatal("the pipe has a NULL DACL, which grants everyone full access")
	}
	if dacl.AceCount != 2 {
		t.Fatalf("DACL has %d ACEs, want 2: %s", dacl.AceCount, sd)
	}
	var sawUser, sawSystem bool
	for i := range uint32(dacl.AceCount) {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatal(err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			t.Fatalf("ACE %d has type %d, want an allow ACE: %s", i, ace.Header.AceType, sd)
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			t.Fatalf("ACE %d is inherited: %s", i, sd)
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		switch {
		case sid.Equals(user):
			sawUser = true
			if ace.Mask&(windows.GENERIC_ALL|windows.WRITE_DAC|windows.WRITE_OWNER|windows.DELETE) != 0 {
				t.Fatalf("the user's ACE lets them change or delete the pipe: mask %#x", ace.Mask)
			}
		case sid.Equals(system):
			sawSystem = true
		case sid.Equals(admins):
			t.Fatalf("DACL has a BUILTIN\\Administrators ACE: %s", sd)
		default:
			t.Fatalf("DACL has an ACE for %s: %s", sid, sd)
		}
	}
	if !sawUser || !sawSystem {
		t.Fatalf("DACL must name the user and SYSTEM once each: %s", sd)
	}
}

// TestPipeClientSidCheck dials the pipe from this process. The peer check
// must accept it and report this process and user.
func TestPipeClientSidCheck(t *testing.T) {
	tr, path := listenTestPipe(t)
	dialTestPipe(t, path)
	nc := acceptWithin(t, tr.Listener)
	info, err := tr.PeerCheck(nc)
	if err != nil {
		t.Fatalf("the peer check refused this process: %v", err)
	}
	if info.PID != os.Getpid() || info.SID != *tr.Auth.SID {
		t.Fatalf("peer is pid %d sid %s, want pid %d sid %s", info.PID, info.SID, os.Getpid(), *tr.Auth.SID)
	}
}

func TestConnectPipeReportsClientGone(t *testing.T) {
	tr, path := listenTestPipe(t)
	h, err := openPipe(path)
	if err != nil {
		t.Fatal(err)
	}
	windows.CloseHandle(h)
	if err := connectPipe(tr.Listener.(*pipeListener).next); !errors.Is(err, errClientGone) {
		t.Fatalf("connect after the client closed gave %v, want errClientGone", err)
	}
}

// TestPipeClientClosesBeforeAccept opens and closes the pipe before the
// server's first ConnectNamedPipe, as Lychee's server check can. The
// listener must keep the instance and the name, and the real client that
// follows must complete hello through the server.
func TestPipeClientClosesBeforeAccept(t *testing.T) {
	tr, path := listenTestPipe(t)
	h, err := openPipe(path)
	if err != nil {
		t.Fatal(err)
	}
	windows.CloseHandle(h)

	srv := New(Config{
		Listener:  tr.Listener,
		PeerCheck: tr.PeerCheck,
		Clock:     newFakeClock(),
		Engine:    newFakeEngine(),
		Version:   "0.2.0",
		Auth:      tr.Auth,
		Capture:   CaptureStatus{Available: true},
	})
	go srv.Serve()
	t.Cleanup(srv.Shutdown)

	pc := dialTestPipe(t, path)
	c := &client{t: t, conn: pc, r: bufio.NewReader(pc)}
	result, _ := c.hello()["result"].(map[string]any)
	auth, _ := result["auth"].(map[string]any)
	if auth["authorized_sid"] != *tr.Auth.SID {
		t.Fatalf("hello auth is %v, want authorized_sid %s", auth, *tr.Auth.SID)
	}
}

// TestPipeCapNoDuplicateHandle connects as many clients as the instance cap
// allows. Accept must then wait for an instance to close rather than hand out
// a connected one again.
func TestPipeCapNoDuplicateHandle(t *testing.T) {
	tr, path := listenTestPipe(t)
	accepted := make(chan *pipeConn, 2*PendingConns)
	acceptErr := make(chan error, 1)
	go func() {
		for {
			nc, err := tr.Listener.Accept()
			if err != nil {
				acceptErr <- err
				return
			}
			accepted <- nc.(*pipeConn)
		}
	}()

	live := map[windows.Handle]*pipeConn{}
	t.Cleanup(func() {
		for _, pc := range live {
			pc.Close()
		}
	})
	next := func(i int) *pipeConn {
		t.Helper()
		select {
		case pc := <-accepted:
			if _, dup := live[pc.h]; dup {
				t.Fatalf("Accept returned handle %#x a second time", pc.h)
			}
			live[pc.h] = pc
			return pc
		case err := <-acceptErr:
			t.Fatalf("Accept for client %d: %v", i, err)
		case <-time.After(3 * time.Second):
			t.Fatalf("Accept did not return for client %d", i)
		}
		return nil
	}
	for i := 1; i <= PendingConns; i++ {
		dialTestPipe(t, path)
		next(i)
	}

	select {
	case pc := <-accepted:
		t.Fatalf("Accept returned handle %#x while every instance was connected", pc.h)
	case err := <-acceptErr:
		t.Fatalf("Accept at the cap: %v", err)
	case <-time.After(500 * time.Millisecond):
	}
	if h, err := openPipe(path); err == nil {
		windows.CloseHandle(h)
		t.Fatal("a client connected past the instance cap")
	} else if !errors.Is(err, windows.ERROR_PIPE_BUSY) {
		t.Fatalf("a client past the cap got %v, want ERROR_PIPE_BUSY", err)
	}

	// Free one instance. Accept creates a new one, and the next client gets
	// a handle that no live connection holds, paired with that client.
	for h, pc := range live {
		delete(live, h)
		pc.Close()
		break
	}
	cl := dialTestPipe(t, path)
	srvConn := next(PendingConns + 1)
	if _, err := cl.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	srvConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	buf := make([]byte, 4)
	if n, err := srvConn.Read(buf); err != nil || string(buf[:n]) != "ping" {
		t.Fatalf("read %q, %v from the new instance, want ping", buf[:n], err)
	}

	tr.Close()
	select {
	case err := <-acceptErr:
		if !errors.Is(err, net.ErrClosed) {
			t.Fatalf("Accept after Close gave %v, want net.ErrClosed", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Accept did not return after Close")
	}
}

func TestPipeCloseUnblocksAccept(t *testing.T) {
	tr, _ := listenTestPipe(t)
	acceptErr := make(chan error, 1)
	go func() {
		_, err := tr.Listener.Accept()
		acceptErr <- err
	}()
	time.Sleep(50 * time.Millisecond)
	tr.Close()
	select {
	case err := <-acceptErr:
		if !errors.Is(err, net.ErrClosed) {
			t.Fatalf("Accept after Close gave %v, want net.ErrClosed", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Accept did not return after Close")
	}
}

// TestPipeReadDeadline lets a read run past its deadline, then checks that
// the connection still delivers the next bytes in full.
func TestPipeReadDeadline(t *testing.T) {
	tr, path := listenTestPipe(t)
	cl := dialTestPipe(t, path)
	srvConn := acceptWithin(t, tr.Listener)

	srvConn.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	buf := make([]byte, 4)
	n, err := srvConn.Read(buf)
	var ne net.Error
	if n != 0 || !errors.As(err, &ne) || !ne.Timeout() {
		t.Fatalf("read past the deadline gave %d, %v, want a timeout", n, err)
	}

	if _, err := cl.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	srvConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	n, err = srvConn.Read(buf)
	if err != nil || string(buf[:n]) != "ping" {
		t.Fatalf("read %q, %v after a timed-out read, want ping", buf[:n], err)
	}
}

var procCreateRestrictedToken = modadvapi32.NewProc("CreateRestrictedToken")

const disableMaxPrivilege = 0x1

// restrictedToken returns a restricted copy of this process's token:
// DISABLE_MAX_PRIVILEGE removes every privilege but SeChangeNotifyPrivilege,
// and BUILTIN\Administrators becomes deny-only. To the helper this looks like
// the limited token a standard user gets.
func restrictedToken(t *testing.T) windows.Token {
	t.Helper()
	var self windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(),
		windows.TOKEN_DUPLICATE|windows.TOKEN_QUERY|windows.TOKEN_ASSIGN_PRIMARY, &self); err != nil {
		t.Fatal(err)
	}
	defer self.Close()
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		t.Fatal(err)
	}
	disable := []windows.SIDAndAttributes{{Sid: admins}}
	var tok windows.Token
	r, _, e := procCreateRestrictedToken.Call(uintptr(self), disableMaxPrivilege,
		uintptr(len(disable)), uintptr(unsafe.Pointer(&disable[0])), 0, 0, 0, 0, uintptr(unsafe.Pointer(&tok)))
	if r == 0 {
		t.Fatalf("CreateRestrictedToken: %v", e)
	}
	t.Cleanup(func() { tok.Close() })
	return tok
}

// pipeNameFree reports whether no pipe called path exists, by creating its
// first instance and closing it again. It never connects to a pipe.
func pipeNameFree(path string) bool {
	h, err := createPipeInstance(path, nil, true)
	if err != nil {
		return false
	}
	windows.CloseHandle(h)
	return true
}

// serveChecksForTest is the child of TestWindowsRequiresElevatedToken. It
// runs serve's first steps, the privilege check and then Listen on the
// user's pipe name, prints what each returned and whether the pipe exists,
// and exits with the privilege check's code.
func serveChecksForTest() int {
	code, err := CheckPrivilege()
	fmt.Printf("check=%d err=%v\n", code, err)
	sid, err := ownUserSID()
	if err != nil {
		fmt.Println("sid:", err)
		return 1
	}
	path := pipePrefix + sid.String()
	tr, lcode, lerr := Listen(path)
	fmt.Printf("listen=%d err=%v\n", lcode, lerr)
	created := tr != nil || !pipeNameFree(path)
	if tr != nil {
		tr.Close()
	}
	fmt.Printf("pipe=%t\n", created)
	return code
}

// TestWindowsRequiresElevatedToken runs this binary under a restricted
// token. serve's checks must exit 6 before the pipe is created.
func TestWindowsRequiresElevatedToken(t *testing.T) {
	sid, err := ownUserSID()
	if err != nil {
		t.Fatal(err)
	}
	nameFree := pipeNameFree(pipePrefix + sid.String())
	if !nameFree {
		t.Log("this user's pipe already exists, so the child's pipe check is skipped")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^$")
	cmd.Env = append(os.Environ(), needsAdminEnv+"=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Token: syscall.Token(restrictedToken(t))}
	out, err := cmd.CombinedOutput()
	code := 0
	if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatalf("start the child under a restricted token: %v", err)
	}
	if code != ExitNeedsAdmin {
		t.Fatalf("serve's checks under a restricted token exited %d, want %d\n%s", code, ExitNeedsAdmin, out)
	}
	if !strings.Contains(string(out), fmt.Sprintf("listen=%d ", ExitNeedsAdmin)) {
		t.Fatalf("Listen under a restricted token did not refuse with exit %d\n%s", ExitNeedsAdmin, out)
	}
	if nameFree && !strings.Contains(string(out), "pipe=false") {
		t.Fatalf("the pipe exists after serve's checks refused the token\n%s", out)
	}
}

// The last frame written before Close reaches a client that reads it after
// Close began, as the answer to quit does while the helper shuts down.
func TestPipeCloseKeepsUnreadData(t *testing.T) {
	tr, path := listenTestPipe(t)
	cl := dialTestPipe(t, path)
	srvConn := acceptWithin(t, tr.Listener)

	if _, err := srvConn.Write([]byte("bye\n")); err != nil {
		t.Fatal(err)
	}
	closed := make(chan error, 1)
	go func() { closed <- srvConn.Close() }()
	time.Sleep(200 * time.Millisecond)

	cl.SetReadDeadline(time.Now().Add(3 * time.Second))
	buf := make([]byte, 16)
	n, err := cl.Read(buf)
	if string(buf[:n]) != "bye\n" {
		t.Fatalf("client read %q, %v after the server closed, want bye", buf[:n], err)
	}
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("Close did not return after the client read")
	}
}

// A client that never reads does not hold Close up for longer than
// closeFlushWait.
func TestPipeCloseDoesNotWaitForAStuckClient(t *testing.T) {
	tr, path := listenTestPipe(t)
	dialTestPipe(t, path)
	srvConn := acceptWithin(t, tr.Listener)

	if _, err := srvConn.Write([]byte("unread\n")); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	srvConn.Close()
	if took := time.Since(start); took > closeFlushWait+time.Second {
		t.Fatalf("Close took %v with a client that does not read", took)
	}
}
