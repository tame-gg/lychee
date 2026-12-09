//go:build linux || darwin

package control

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/tame-gg/lychee/native/netd/internal/platform"
)

// The tests from here to TestRealPeerCheckAcceptsSelf call the helpers that
// the Linux and macOS transports share, so they run on both without root.
// The tests that go through the Linux Listen come after them.

// socketTempDir returns a new directory under /tmp. t.TempDir lives under
// $TMPDIR, which on macOS is long enough to push a socket path past the
// 104-byte sun_path limit.
func socketTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "netd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

// bindDeadSocket leaves a socket file at path that nobody listens on, as a
// helper that crashed would.
func bindDeadSocket(t *testing.T, path string) {
	t.Helper()
	fd, err := unix.Socket(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if err := unix.Bind(fd, &unix.SockaddrUnix{Name: path}); err != nil {
		t.Fatal(err)
	}
}

func mustStillExist(t *testing.T, path, what string) {
	t.Helper()
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("%s must not be unlinked: %v", what, err)
	}
}

func TestSocketModeAndOwner(t *testing.T) {
	uid := os.Getuid()
	// As root the helper also chowns the socket to the authorized uid. Our
	// own uid stands in for it, which needs no privilege.
	for _, root := range []bool{false, true} {
		path := filepath.Join(socketTempDir(t), "netd.sock")
		ln, _, code, err := createUnixSocket(path, root, uid)
		if err != nil {
			t.Fatalf("root=%v: createUnixSocket failed (code %d): %v", root, code, err)
		}
		t.Cleanup(func() { ln.Close() })
		fi, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode()&os.ModeSocket == 0 || fi.Mode().Perm() != 0o600 {
			t.Fatalf("root=%v: mode = %v, want a socket with mode 0600", root, fi.Mode())
		}
		if st, ok := fi.Sys().(*syscall.Stat_t); !ok || int(st.Uid) != uid {
			t.Fatalf("root=%v: socket not owned by uid %d: %+v", root, uid, fi.Sys())
		}
		c, err := net.Dial("unix", path)
		if err != nil {
			t.Fatalf("root=%v: the socket should accept connections: %v", root, err)
		}
		c.Close()
	}
}

func TestRefusesSymlinkPath(t *testing.T) {
	uid := os.Getuid()
	dir := socketTempDir(t)
	// The link points at a stale socket of ours. Following it would replace
	// that socket, returning ExitOK and unlinking the path.
	target := filepath.Join(dir, "stale.sock")
	bindDeadSocket(t, target)
	path := filepath.Join(dir, "netd.sock")
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	if code, err := handleStalePath(path, uid, false); err == nil || code != ExitRefused {
		t.Fatalf("a symlink at the control path should be refused (exit 3), got code %d err %v", code, err)
	}
	mustStillExist(t, path, "the symlink")
	mustStillExist(t, target, "the symlink's target")

	plain := filepath.Join(dir, "plain")
	if err := os.Mkdir(plain, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := lstatDir(plain, uid, false); err != nil {
		t.Fatalf("a 0700 directory of ours should pass: %v", err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(plain, link); err != nil {
		t.Fatal(err)
	}
	if err := lstatDir(link, uid, false); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("a symlink to that directory should be refused, got %v", err)
	}
}

func TestRefusesRegularFile(t *testing.T) {
	uid := os.Getuid()
	path := filepath.Join(socketTempDir(t), "netd.sock")
	if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, err := handleStalePath(path, uid, false); err == nil || code != ExitRefused {
		t.Fatalf("a regular file at the control path should be refused (exit 3), got code %d err %v", code, err)
	}
	mustStillExist(t, path, "the regular file")
	if err := lstatDir(path, uid, false); err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("a regular file should fail the directory check, got %v", err)
	}
}

// TestRefusesForeignSocket passes another uid as the expected owner, which
// stands in for a socket made by another user: a test without root cannot
// create one. If ownership were not checked first, the dead socket would be
// replaced and the live one would give exit 4.
func TestRefusesForeignSocket(t *testing.T) {
	other := os.Getuid() + 1

	path := filepath.Join(socketTempDir(t), "netd.sock")
	bindDeadSocket(t, path)
	if code, err := handleStalePath(path, other, false); err == nil || code != ExitRefused {
		t.Fatalf("a dead socket owned by another uid should be refused (exit 3), got code %d err %v", code, err)
	}
	mustStillExist(t, path, "a dead socket owned by another uid")

	path = filepath.Join(socketTempDir(t), "netd.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if code, err := handleStalePath(path, other, false); err == nil || code != ExitRefused {
		t.Fatalf("a live socket owned by another uid should be refused (exit 3), got code %d err %v", code, err)
	}
	mustStillExist(t, path, "a live socket owned by another uid")
}

func TestStaleSocketReplaced(t *testing.T) {
	uid := os.Getuid()
	path := filepath.Join(socketTempDir(t), "netd.sock")
	bindDeadSocket(t, path)
	if code, err := handleStalePath(path, uid, false); err != nil || code != ExitOK {
		t.Fatalf("a stale socket of ours should be cleared, got code %d err %v", code, err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the stale socket should be unlinked, lstat gave %v", err)
	}
	ln, _, code, err := createUnixSocket(path, false, uid)
	if err != nil {
		t.Fatalf("binding in its place failed (code %d): %v", code, err)
	}
	defer ln.Close()
	c, err := net.Dial("unix", path)
	if err != nil {
		t.Fatalf("the new socket should accept connections: %v", err)
	}
	c.Close()
}

func TestLiveSocketRefused(t *testing.T) {
	path := filepath.Join(socketTempDir(t), "netd.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if code, err := handleStalePath(path, os.Getuid(), false); err == nil || code != ExitConflict {
		t.Fatalf("a live socket should give exit 4, got code %d err %v", code, err)
	}
	mustStillExist(t, path, "a live socket")
}

// TestLstatDir covers the directory rule both transports apply: owned by the
// expected uid, with no group or world bits (0700), or with no group or world
// write bits where reading is allowed (0755).
func TestLstatDir(t *testing.T) {
	uid := os.Getuid()
	dir := socketTempDir(t)
	defer os.Chmod(dir, 0o700)
	for _, c := range []struct {
		mode      os.FileMode
		allowRead bool
		ok        bool
	}{
		{0o700, false, true},
		{0o750, false, false},
		{0o705, false, false},
		{0o755, true, true},
		{0o775, true, false},
		{0o757, true, false},
	} {
		if err := os.Chmod(dir, c.mode); err != nil {
			t.Fatal(err)
		}
		if err := lstatDir(dir, uid, c.allowRead); (err == nil) != c.ok {
			t.Fatalf("mode %o, group/world read allowed %v: want ok=%v, got %v", c.mode, c.allowRead, c.ok, err)
		}
	}
	if uid != 0 {
		// "/" belongs to root and has no group or world write bit, so only
		// the owner check can refuse it.
		if err := lstatDir("/", uid, true); err == nil || !strings.Contains(err.Error(), "not owned by") {
			t.Fatalf("a directory owned by another uid should be refused, got %v", err)
		}
	}
}

// TestRealPeerCheckAcceptsSelf reads real peer credentials (SO_PEERCRED on
// Linux, LOCAL_PEERCRED and LOCAL_PEERPID on macOS) from a connection made by
// this process, then lets the server check a hello through them.
func TestRealPeerCheckAcceptsSelf(t *testing.T) {
	uid := os.Getuid()
	path := filepath.Join(socketTempDir(t), "netd.sock")
	ln, _, code, err := createUnixSocket(path, false, uid)
	if err != nil {
		t.Fatalf("createUnixSocket failed (code %d): %v", code, err)
	}
	t.Cleanup(func() { ln.Close() })

	conn, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	cred, err := socketPeerCredentials(peer)
	if err != nil {
		t.Fatalf("reading peer credentials: %v", err)
	}
	if int(cred.uid) != uid || int(cred.pid) != os.Getpid() {
		t.Fatalf("peer credentials = uid %d pid %d, want uid %d pid %d", cred.uid, cred.pid, uid, os.Getpid())
	}
	if _, err := unixPeerCheck(uid+1, socketPeerCredentials)(peer); err == nil {
		t.Fatal("a peer check for another uid should refuse this process")
	}
	peer.Close()
	conn.Close()

	eng := newFakeEngine()
	eng.present("Wi-Fi")
	srv := New(Config{
		Listener: ln, PeerCheck: unixPeerCheck(uid, socketPeerCredentials), Clock: newFakeClock(),
		Engine: eng, Version: "0.2.0", GOOS: runtime.GOOS, GOARCH: runtime.GOARCH,
		Auth:    AuthInfo{Model: "unix_peer_uid", Privilege: "root", UID: &uid},
		Capture: CaptureStatus{Available: true},
	})
	go srv.Serve()
	t.Cleanup(func() { srv.Shutdown() })

	conn, err = net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.Write([]byte(`{"id":1,"cmd":"hello","args":{"protocol":[1],"client":"lychee","client_version":"0.2.0"}}` + "\n"))
	buf := make([]byte, 4096)
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	n, err := conn.Read(buf)
	if err != nil {
		t.Fatalf("real peer check rejected self: %v", err)
	}
	if !strings.Contains(string(buf[:n]), `"ok":true`) {
		t.Fatalf("expected hello ok, got %s", buf[:n])
	}
}

func needLinuxUser(t *testing.T) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("user/capabilities control path is Linux-only")
	}
	if os.Geteuid() == 0 {
		t.Skip("this test exercises the unprivileged user path")
	}
}

func userControlPath(t *testing.T) string {
	t.Helper()
	xdg, err := os.MkdirTemp("", "xdg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(xdg) })
	os.Chmod(xdg, 0o700)
	t.Setenv("XDG_RUNTIME_DIR", xdg)
	dir := filepath.Join(xdg, "lychee")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, "netd.sock")
}

// TestUserListen runs the Linux capabilities path through Listen, which must
// apply the stale-path and socket rules tested above on top of its own
// directory checks.
func TestUserListen(t *testing.T) {
	needLinuxUser(t)

	t.Run("ModeAndOwner", func(t *testing.T) {
		path := userControlPath(t)
		tr, code, err := Listen(path)
		if err != nil {
			t.Fatalf("Listen failed (code %d): %v", code, err)
		}
		defer tr.Close()
		fi, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != 0o600 {
			t.Fatalf("socket mode = %o, want 0600", fi.Mode().Perm())
		}
		di, _ := os.Lstat(filepath.Dir(path))
		if di.Mode().Perm() != 0o700 {
			t.Fatalf("dir mode = %o, want 0700", di.Mode().Perm())
		}
		if tr.Auth.Model != "unix_peer_uid" || tr.Auth.UID == nil || *tr.Auth.UID != os.Getuid() {
			t.Fatalf("auth wrong: %+v", tr.Auth)
		}
		conn, err := net.Dial("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		peer, err := tr.Listener.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer peer.Close()
		if info, err := tr.PeerCheck(peer); err != nil || info.UID != os.Getuid() {
			t.Fatalf("the transport's peer check should accept this process, got %+v %v", info, err)
		}
	})

	t.Run("SymlinkRefused", func(t *testing.T) {
		path := userControlPath(t)
		os.Symlink("/tmp/whatever", path)
		if _, code, err := Listen(path); err == nil || code != ExitRefused {
			t.Fatalf("symlink path should be refused (exit 3), got code %d err %v", code, err)
		}
		mustStillExist(t, path, "the symlink")
	})

	t.Run("RegularFileRefused", func(t *testing.T) {
		path := userControlPath(t)
		os.WriteFile(path, []byte("x"), 0o600)
		if _, code, err := Listen(path); err == nil || code != ExitRefused {
			t.Fatalf("regular file should be refused (exit 3), got code %d err %v", code, err)
		}
		mustStillExist(t, path, "the regular file")
	})

	t.Run("StaleSocketReplaced", func(t *testing.T) {
		path := userControlPath(t)
		bindDeadSocket(t, path)
		tr, code, err := Listen(path)
		if err != nil {
			t.Fatalf("stale socket should be replaced, got code %d err %v", code, err)
		}
		defer tr.Close()
		c, err := net.Dial("unix", path)
		if err != nil {
			t.Fatalf("new socket should accept connections: %v", err)
		}
		c.Close()
	})

	t.Run("LiveSocketRefused", func(t *testing.T) {
		path := userControlPath(t)
		ln, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		if _, code, err := Listen(path); err == nil || code != ExitConflict {
			t.Fatalf("live socket should give exit 4, got code %d err %v", code, err)
		}
		mustStillExist(t, path, "a live socket")
	})
}

func TestXDGRuntimeDirChecks(t *testing.T) {
	needLinuxUser(t)
	dir := filepath.Join(t.TempDir(), "lychee")
	os.MkdirAll(dir, 0o700)
	path := filepath.Join(dir, "netd.sock")

	t.Setenv("XDG_RUNTIME_DIR", "")
	if _, code, _ := Listen(path); code != ExitRefused {
		t.Fatal("unset XDG_RUNTIME_DIR should be refused")
	}
	t.Setenv("XDG_RUNTIME_DIR", "relative/path")
	if _, code, _ := Listen(path); code != ExitRefused {
		t.Fatal("relative XDG_RUNTIME_DIR should be refused")
	}
	// "/" belongs to root, and needLinuxUser has made sure we are not root.
	t.Setenv("XDG_RUNTIME_DIR", "/")
	if _, code, err := Listen(path); code != ExitRefused || err == nil || !strings.Contains(err.Error(), "not owned by") {
		t.Fatalf("an XDG_RUNTIME_DIR owned by another user should be refused, got code %d err %v", code, err)
	}
	loose, _ := os.MkdirTemp("", "loose")
	defer os.RemoveAll(loose)
	os.Chmod(loose, 0o755)
	t.Setenv("XDG_RUNTIME_DIR", loose)
	if _, code, _ := Listen(path); code != ExitRefused {
		t.Fatal("0755 XDG_RUNTIME_DIR should be refused")
	}
}

func TestRootRequiresFixedPath(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("root-only")
	}
	_, code, err := Listen("/tmp/x.sock")
	if err == nil || code != ExitRefused {
		t.Fatalf("root helper with a non-fixed path should exit 3, got %d %v", code, err)
	}
}

// TestSelfCheckWhenRoot runs the real self-check as root. It must refuse a
// helper binary that is not root-owned in directories only root can write,
// and on Linux go on with a warning when pkexec started the helper. A test
// binary built by a user is such a binary, so run it with sudo:
//
//	go test -c -o /tmp/control.test ./internal/control
//	sudo /tmp/control.test -test.run TestSelfCheckWhenRoot -test.v
func TestSelfCheckWhenRoot(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("the self-check runs only as root: build the test binary as a user and run it with sudo")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if platform.SelfCheck(exe) == nil {
		t.Skipf("%s is root-owned in directories only root can write, so the self-check rightly accepts it", exe)
	}

	// Whatever started the test, the first check is the one sudo gets.
	t.Setenv("PKEXEC_UID", "")
	os.Unsetenv("PKEXEC_UID")
	var out strings.Builder
	code, err := SelfCheck(&out)
	if code != ExitRefused || err == nil || !strings.Contains(err.Error(), "self-check failed") {
		t.Fatalf("root self-check of %s = %d, %v; want exit %d and \"self-check failed\"", exe, code, err, ExitRefused)
	}
	if runtime.GOOS != "linux" {
		return
	}
	t.Setenv("PKEXEC_UID", "1000")
	out.Reset()
	code, err = SelfCheck(&out)
	if code != ExitOK || err != nil || !strings.Contains(out.String(), "continuing because the helper was started with pkexec") {
		t.Fatalf("root self-check under pkexec = %d, %v, stderr %q; want exit 0 and the pkexec warning", code, err, out.String())
	}
}

func TestRefusesNetMergeLock(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("abstract-socket lock probe is tested on Linux")
	}
	ln, err := net.Listen("unix", "@net-merge")
	if err != nil {
		t.Skipf("cannot hold @net-merge: %v", err)
	}
	defer ln.Close()
	if !platform.NetMergeRunning() {
		t.Fatal("NetMergeRunning should detect a held @net-merge lock")
	}
}
