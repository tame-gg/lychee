//go:build linux || darwin

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/tame-gg/lychee/native/netd/internal/control"
)

// serveChildEnv makes the test binary run serveInChild instead of the tests.
// TestServeOutlivesLycheesStderr sets it for its child process.
const serveChildEnv = "LYCHEE_NETD_TEST_SERVE"

// childGrace replaces the 10 s grace period in the child, to keep the test
// short.
const childGrace = 2 * time.Second

func TestMain(m *testing.M) {
	if sock := os.Getenv(serveChildEnv); sock != "" {
		os.Exit(serveInChild(sock))
	}
	os.Exit(m.Run())
}

// serveInChild runs serve as the helper would, with fakes only where the real
// thing needs root or touches the system: preflight, the engine's discovery
// and capture adapter, and the control path's checks. The control server,
// its stderr and the signal handling are the real ones. It prints how often
// the engine was turned off and what SIGPIPE does to a command the helper
// runs, then returns serve's exit code.
func serveInChild(sock string) int {
	systemPreflight = (&fakePreflight{}).deps()
	var offs atomic.Int32
	newEngine = func() helperEngine {
		return &countingEngine{realEngine: newTestEngine(&fakeNet{}), offs: &offs}
	}
	listen = func(path string) (*control.Transport, int, error) {
		ln, err := net.Listen("unix", path)
		if err != nil {
			return nil, control.ExitTransport, err
		}
		uid := os.Getuid()
		return &control.Transport{
			Listener:  ln,
			Auth:      control.AuthInfo{Model: "unix_peer_uid", Privilege: "user", UID: &uid},
			PeerCheck: func(net.Conn) (control.PeerInfo, error) { return control.PeerInfo{UID: uid}, nil },
		}, control.ExitOK, nil
	}
	newClock = func() control.Clock { return shortGraceClock{} }
	code := serve([]string{"--control", sock})
	fmt.Printf("off %d\n", offs.Load())
	fmt.Printf("command %s\n", sigpipeInCommand())
	return code
}

// sigpipeInCommand runs yes with its stdout on a pipe, closes the pipe's read
// end and says how yes ended. With SIGPIPE at its default disposition it is
// killed by the signal; had the helper ignored SIGPIPE, yes would inherit
// that and exit with a write error instead.
func sigpipeInCommand() string {
	r, w, err := os.Pipe()
	if err != nil {
		return err.Error()
	}
	cmd := exec.Command("yes")
	cmd.Stdout = w
	if err := cmd.Start(); err != nil {
		return err.Error()
	}
	w.Close()
	bufio.NewReader(r).ReadString('\n')
	r.Close()
	err = cmd.Wait()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		if ws, ok := exit.Sys().(syscall.WaitStatus); ok && ws.Signaled() && ws.Signal() == syscall.SIGPIPE {
			return "killed by SIGPIPE"
		}
	}
	return fmt.Sprintf("ended with %v", err)
}

// countingEngine counts Off calls. Its warm does nothing, because the real
// one creates a utun on macOS.
type countingEngine struct {
	*realEngine
	offs *atomic.Int32
}

func (e *countingEngine) Off() error {
	e.offs.Add(1)
	return e.realEngine.Off()
}

func (e *countingEngine) warm() {}

// shortGraceClock is the real clock with the grace period cut to childGrace.
type shortGraceClock struct{}

func (shortGraceClock) Now() time.Time { return time.Now() }

func (shortGraceClock) After(d time.Duration) <-chan time.Time {
	if d == control.GracePeriod {
		d = childGrace
	}
	return time.After(d)
}

// TestServeOutlivesLycheesStderr runs serve in a child process whose stderr
// is a pipe, as it is when Lychee launches the helper, and then makes Lychee
// die: the pipe's read end and the session's socket close together. The
// helper writes its disconnect line to the dead pipe. It must survive that,
// take a reconnect within the grace period as the same instance, and once
// the grace period runs out shut down in order and exit 0, rather than be
// killed by SIGPIPE on the first write.
func TestServeOutlivesLycheesStderr(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// t.TempDir lives under $TMPDIR, which on macOS can push a socket path
	// past the 104-byte sun_path limit.
	dir, err := os.MkdirTemp("/tmp", "netd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s")

	stderr, childStderr, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stderr.Close()
	var stdout bytes.Buffer
	cmd := exec.Command(exe, "-test.run", "^$")
	cmd.Env = append(os.Environ(), serveChildEnv+"="+sock)
	cmd.Stdout = &stdout
	cmd.Stderr = childStderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	childStderr.Close()
	child := &childProcess{done: make(chan struct{})}
	go func() {
		child.err = cmd.Wait()
		close(child.done)
	}()
	t.Cleanup(func() {
		cmd.Process.Kill()
		<-child.done
	})

	// Read the helper's stderr, as Lychee does, until it is listening.
	stderr.SetReadDeadline(time.Now().Add(10 * time.Second))
	lines := bufio.NewReader(stderr)
	for {
		line, err := lines.ReadString('\n')
		if err != nil {
			t.Fatalf("the helper never said it was listening: %v; exit: %s", err, child.wait())
		}
		if strings.HasPrefix(line, "listening on ") {
			break
		}
	}

	first, res, refused := helloOver(t, sock)
	if res == nil {
		t.Fatalf("the first hello failed (%q); exit: %s", refused, child.wait())
	}
	instance := res["instance"]

	// Lychee dies: its end of the helper's stderr goes, and so does its socket.
	stderr.Close()
	first.Close()

	// The helper has now written its disconnect line to the dead pipe. A
	// reconnect within the grace period must find the same instance. Until
	// the helper has dropped the old session it answers busy.
	var again net.Conn
	deadline := time.Now().Add(childGrace)
	for {
		conn, res, refused := helloOver(t, sock)
		if res != nil {
			again = conn
			if res["instance"] != instance || res["session"] != json.Number("2") {
				t.Fatalf("reattached to instance %v session %v, want instance %v session 2", res["instance"], res["session"], instance)
			}
			break
		}
		if refused != "busy" || time.Now().After(deadline) {
			t.Fatalf("the helper did not take a reconnect within the grace period after its stderr pipe broke (%q); exit: %s", refused, child.wait())
		}
		time.Sleep(20 * time.Millisecond)
	}

	closed := time.Now()
	again.Close()
	select {
	case <-child.done:
	case <-time.After(childGrace + 10*time.Second):
		t.Fatal("the helper did not exit after the grace period")
	}
	if took := time.Since(closed); took < childGrace {
		t.Fatalf("the helper exited %v after the client went, before the grace period of %v ran out", took, childGrace)
	}
	if child.err != nil {
		t.Fatalf("the helper did not exit cleanly: %v", child.err)
	}
	out := stdout.String()
	if !strings.Contains(out, "off 1\n") {
		t.Fatalf("the helper exited without turning the engine off once; child stdout: %q", out)
	}
	// The commands the helper runs, such as route and ifconfig, must still
	// get the default SIGPIPE disposition.
	if !strings.Contains(out, "command killed by SIGPIPE\n") {
		t.Fatalf("a command run by the helper was not killed by SIGPIPE; child stdout: %q", out)
	}
}

type childProcess struct {
	done chan struct{}
	err  error
}

// wait returns how the child exited, or says that it is still running.
func (c *childProcess) wait() string {
	select {
	case <-c.done:
		if c.err == nil {
			return "exit 0"
		}
		return c.err.Error()
	case <-time.After(3 * time.Second):
		return "still running"
	}
}

// helloOver connects to sock and says hello. It returns the connection and
// the hello result, or the error code of a refusal such as busy. Both are
// empty when the helper cannot be reached or closes without an answer.
func helloOver(t *testing.T, sock string) (net.Conn, map[string]any, string) {
	t.Helper()
	conn, err := net.DialTimeout("unix", sock, 3*time.Second)
	if err != nil {
		return nil, nil, ""
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := fmt.Fprint(conn, `{"id":1,"cmd":"hello","args":{"protocol":[1],"client":"lychee","client_version":"0.2.0"}}`+"\n"); err != nil {
		conn.Close()
		return nil, nil, ""
	}
	line, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil && len(line) == 0 {
		conn.Close()
		if errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatal("the helper did not answer hello")
		}
		return nil, nil, ""
	}
	var resp struct {
		OK     bool           `json:"ok"`
		Result map[string]any `json:"result"`
		Error  struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	dec := json.NewDecoder(bytes.NewReader(line))
	dec.UseNumber()
	if err := dec.Decode(&resp); err != nil {
		t.Fatalf("bad hello response %q: %v", line, err)
	}
	if !resp.OK {
		conn.Close()
		return nil, nil, resp.Error.Code
	}
	conn.SetDeadline(time.Time{})
	return conn, resp.Result, ""
}
