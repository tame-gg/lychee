//go:build darwin

package control

import (
	"errors"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// unsetUIDEnv clears PKEXEC_UID and SUDO_UID for the test and restores them afterwards.
func unsetUIDEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{"PKEXEC_UID", "SUDO_UID"} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
}

func TestDarwinListenRefusesBadSUDOUID(t *testing.T) {
	for _, v := range []string{"", "abc", "-1", "501 ", "4294967296"} {
		unsetUIDEnv(t)
		t.Setenv("SUDO_UID", v)
		tr, code, err := Listen(darwinRootSock)
		if err == nil {
			tr.Close()
		}
		if err == nil || code != ExitRefused || !strings.Contains(err.Error(), "SUDO_UID") {
			t.Fatalf("SUDO_UID=%q: want exit 3 naming SUDO_UID, got code %d err %v", v, code, err)
		}
	}
}

// An unprivileged start passes the chain check on the stock /private/var/run and is then refused
// because it cannot create or change /var/run/lychee-netd. The refusal must be a permission error
// from that step: mkdir fails with EACCES when the directory is missing, and fchown fails with
// EPERM when root already created it. A refusal from the chain check is a plain error, so this
// fails if Listen goes back to platform.RootOnly, which refuses the group-writable
// /private/var/run.
func TestDarwinListenWithoutRootPassesRunDirCheck(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("this test exercises an unprivileged start")
	}
	unsetUIDEnv(t)
	tr, code, err := Listen(darwinRootSock)
	if err == nil {
		tr.Close()
		t.Fatal("an unprivileged helper created the root control socket")
	}
	if code != ExitRefused {
		t.Fatalf("want exit 3, got code %d err %v", code, err)
	}
	if !errors.Is(err, fs.ErrPermission) || !strings.Contains(err.Error(), darwinRootDir) {
		t.Fatalf("want a permission error on %s after the run-dir chain check passed, got %v", darwinRootDir, err)
	}
}

func TestDarwinListenRefusesOtherPaths(t *testing.T) {
	unsetUIDEnv(t)
	t.Setenv("SUDO_UID", strconv.Itoa(os.Getuid()))
	tmp := filepath.Join(t.TempDir(), "netd.sock")
	for _, p := range []string{
		tmp,
		"",
		"netd.sock",
		"/tmp/x.sock",
		"/private" + darwinRootSock,
		darwinRootDir + "/../lychee-netd/netd.sock",
		darwinRootDir + "//netd.sock",
		darwinRootSock + "/",
	} {
		tr, code, err := Listen(p)
		if err == nil {
			tr.Close()
		}
		if err == nil || code != ExitRefused {
			t.Fatalf("path %q: want exit 3, got code %d err %v", p, code, err)
		}
	}
	if _, err := os.Lstat(tmp); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused path was created: %v", err)
	}
}

func TestDarwinPrepareRunDirRefusesWithoutChanges(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("this test needs directories that root does not own")
	}
	base := t.TempDir()

	owned := filepath.Join(base, "owned")
	if err := os.Mkdir(owned, 0o700); err != nil {
		t.Fatal(err)
	}
	err := prepareRunDir(owned)
	if err == nil || !strings.Contains(err.Error(), "not owned by uid 0") {
		t.Fatalf("a user-owned directory: want a refusal, got %v", err)
	}
	if fi, _ := os.Lstat(owned); fi.Mode().Perm() != 0o700 {
		t.Fatalf("a refused directory was changed to %o", fi.Mode().Perm())
	}

	link := filepath.Join(base, "link")
	if err := os.Symlink(owned, link); err != nil {
		t.Fatal(err)
	}
	if err := prepareRunDir(link); err == nil || !strings.Contains(err.Error(), "is a symlink") {
		t.Fatalf("a symlink to a directory: want a refusal, got %v", err)
	}

	dangling := filepath.Join(base, "dangling")
	if err := os.Symlink(filepath.Join(base, "missing"), dangling); err != nil {
		t.Fatal(err)
	}
	if err := prepareRunDir(dangling); err == nil {
		t.Fatal("a dangling symlink was accepted")
	}
	if _, err := os.Lstat(filepath.Join(base, "missing")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a dangling symlink's target was created")
	}

	file := filepath.Join(base, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareRunDir(file); err == nil {
		t.Fatal("a regular file was accepted")
	}
}

func TestDarwinPeerCredentials(t *testing.T) {
	dir, err := os.MkdirTemp("", "netd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	ln, err := net.Listen("unix", filepath.Join(dir, "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	client, err := net.Dial("unix", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ln.(*net.UnixListener).SetDeadline(time.Now().Add(3 * time.Second))
	conn, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	cred, err := socketPeerCredentials(conn)
	if err != nil {
		t.Fatalf("LOCAL_PEERCRED failed: %v", err)
	}
	if int(cred.uid) != os.Geteuid() || int(cred.pid) != os.Getpid() {
		t.Fatalf("peer = uid %d pid %d, want uid %d pid %d", cred.uid, cred.pid, os.Geteuid(), os.Getpid())
	}
	if info, err := unixPeerCheck(os.Geteuid(), socketPeerCredentials)(conn); err != nil {
		t.Fatalf("the socket owner was refused: %v", err)
	} else if info.UID != os.Geteuid() || info.PID != os.Getpid() {
		t.Fatalf("peer info = %+v", info)
	}
	if _, err := unixPeerCheck(os.Geteuid()+1, socketPeerCredentials)(conn); err == nil {
		t.Fatal("a peer whose uid is not the authorized uid was accepted")
	}
}

func TestDarwinPrepareRunDirAsRoot(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("root-only")
	}
	base := t.TempDir()

	dir := filepath.Join(base, "run")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(dir, 0, 1); err != nil {
		t.Fatal(err)
	}
	if err := prepareRunDir(dir); err != nil {
		t.Fatalf("a root-owned directory was refused: %v", err)
	}
	assertRootWheel0755(t, dir)

	foreign := filepath.Join(base, "foreign")
	if err := os.Mkdir(foreign, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(foreign, 4242, 4242); err != nil {
		t.Fatal(err)
	}
	if err := prepareRunDir(foreign); err == nil {
		t.Fatal("a directory owned by another uid was taken over")
	}
	fi, err := os.Lstat(foreign)
	if err != nil {
		t.Fatal(err)
	}
	if st := fi.Sys().(*syscall.Stat_t); st.Uid != 4242 || fi.Mode().Perm() != 0o700 {
		t.Fatalf("a refused directory was changed to uid %d mode %o", st.Uid, fi.Mode().Perm())
	}

	link := filepath.Join(base, "link")
	if err := os.Symlink(foreign, link); err != nil {
		t.Fatal(err)
	}
	if err := prepareRunDir(link); err == nil {
		t.Fatal("a symlink was followed")
	}
}

func TestDarwinListenAsRoot(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("root-only")
	}
	// Use the uid of the user who ran sudo, so that a stale socket left by that user's helper is
	// replaced rather than refused as foreign.
	testUID := 4242
	if v, ok := parseUIDValue(os.Getenv("SUDO_UID")); ok && v != 0 {
		testUID = v
	}
	unsetUIDEnv(t)
	t.Setenv("SUDO_UID", strconv.Itoa(testUID))
	if _, err := os.Lstat(darwinRootDir); errors.Is(err, os.ErrNotExist) {
		t.Cleanup(func() { os.Remove(darwinRootDir) })
	}

	tr, code, err := Listen(darwinRootSock)
	if err != nil {
		t.Fatalf("Listen(%s) failed (code %d): %v; stop any running helper first", darwinRootSock, code, err)
	}
	closed := false
	t.Cleanup(func() {
		if !closed {
			tr.Close()
		}
	})

	assertRootWheel0755(t, darwinRootDir)
	fi, err := os.Lstat(darwinRootSock)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode()&os.ModeSocket == 0 {
		t.Fatalf("%s is not a socket: %v", darwinRootSock, fi.Mode())
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode = %o, want 0600", fi.Mode().Perm())
	}
	if st := fi.Sys().(*syscall.Stat_t); int(st.Uid) != testUID {
		t.Fatalf("socket owner = %d, want %d", st.Uid, testUID)
	}
	if tr.Auth.Model != "unix_peer_uid" || tr.Auth.Privilege != "root" || tr.Auth.UID == nil || *tr.Auth.UID != testUID {
		t.Fatalf("auth = %+v", tr.Auth)
	}

	client, err := net.Dial("unix", darwinRootSock)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	tr.Listener.(*net.UnixListener).SetDeadline(time.Now().Add(3 * time.Second))
	conn, err := tr.Listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := tr.PeerCheck(conn); err == nil || !strings.Contains(err.Error(), "uid=0 ") {
		t.Fatalf("root does not own the socket and must be refused, got %v", err)
	}

	tr.Close()
	closed = true
	if _, err := os.Lstat(darwinRootSock); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Close left the socket behind: %v", err)
	}
}

func assertRootWheel0755(t *testing.T, dir string) {
	t.Helper()
	fi, err := os.Lstat(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := fi.Sys().(*syscall.Stat_t)
	if !fi.IsDir() || st.Uid != 0 || st.Gid != 0 || fi.Mode().Perm() != 0o755 {
		t.Fatalf("%s is uid %d gid %d mode %v, want a root:wheel 0755 directory", dir, st.Uid, st.Gid, fi.Mode())
	}
}
