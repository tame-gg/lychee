//go:build darwin

package platform

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestRootOnlyRunDirAcceptsStockVarRun(t *testing.T) {
	fi, err := os.Lstat("/private/var/run")
	if err != nil {
		t.Fatal(err)
	}
	st := fi.Sys().(*syscall.Stat_t)
	t.Logf("/private/var/run is uid %d gid %d mode %o", st.Uid, st.Gid, fi.Mode().Perm())

	if err := RootOnlyRunDir("/private/var/run"); err != nil {
		t.Fatalf("stock /private/var/run was refused: %v", err)
	}
	resolved, err := filepath.EvalSymlinks("/var/run")
	if err != nil {
		t.Fatal(err)
	}
	if err := RootOnlyRunDir(resolved); err != nil {
		t.Fatalf("resolved /var/run (%s) was refused: %v", resolved, err)
	}
	if err := RootOnlyRunDir("/private/var/run/"); err != nil {
		t.Fatalf("a trailing slash was refused: %v", err)
	}
}

func TestRootOnlyRunDirExistsBecauseRootOnlyRefusesVarRun(t *testing.T) {
	fi, err := os.Lstat("/private/var/run")
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm()&0o020 == 0 {
		t.Skip("/private/var/run is not group-writable on this host")
	}
	if err := RootOnly("/private/var/run"); err == nil {
		t.Fatal("RootOnly accepted the group-writable /private/var/run; RootOnlyRunDir would not be needed")
	}
}

func TestRootOnlyRunDirRefusesUserOwnedDir(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("t.TempDir is root-owned when the test runs as root")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o775); err != nil {
		t.Fatal(err)
	}
	err := RootOnlyRunDir(dir)
	if err == nil {
		t.Fatalf("user-owned %s was accepted", dir)
	}
	if !strings.Contains(err.Error(), "writable by non-root users") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestRootOnlyRunDirRefusesSymlinkInChain(t *testing.T) {
	fi, err := os.Lstat("/var")
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode()&os.ModeSymlink == 0 {
		t.Skip("/var is not a symlink on this host")
	}
	err = RootOnlyRunDir("/var/run")
	if err == nil {
		t.Fatal("/var/run was accepted although /var is a symlink")
	}
	if !strings.Contains(err.Error(), "/var is a symlink") {
		t.Fatalf("unexpected error: %v", err)
	}

	link := filepath.Join(t.TempDir(), "run")
	if err := os.Symlink("/private/var/run", link); err != nil {
		t.Fatal(err)
	}
	err = RootOnlyRunDir(link)
	if err == nil {
		t.Fatalf("symlink %s was accepted", link)
	}
	if !strings.Contains(err.Error(), "is a symlink") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestRootOnlyRunDirRefusesOtherShapes(t *testing.T) {
	for _, tc := range []struct {
		path, why string
	}{
		{"private/var/run", "a relative path"},
		{"/private/var/run/lychee-netd-test-missing", "a missing directory"},
		{"/private/etc/hosts", "a regular file"},
		{"/private/tmp", "a world-writable directory"},
	} {
		if err := RootOnlyRunDir(tc.path); err == nil {
			t.Errorf("%s (%s) was accepted", tc.path, tc.why)
		}
	}

	// /Applications is root:admin 0775 on stock macOS, and the GUI user is usually in admin.
	if fi, err := os.Lstat("/Applications"); err == nil {
		st := fi.Sys().(*syscall.Stat_t)
		if fi.Mode().Perm()&0o020 != 0 && st.Gid != 0 && st.Gid != 1 {
			if err := RootOnlyRunDir("/Applications"); err == nil {
				t.Errorf("/Applications (group-writable by gid %d) was accepted", st.Gid)
			}
		}
	}
}

func TestRunDirRootOnlyRule(t *testing.T) {
	for _, tc := range []struct {
		perm     os.FileMode
		uid, gid uint32
		want     bool
	}{
		{0o755, 0, 0, true},
		{0o700, 0, 0, true},
		{0o775, 0, 0, true},
		{0o775, 0, 1, true},
		{os.ModeSticky | 0o775, 0, 1, true},
		{0o775, 0, 20, false},
		{0o775, 0, 80, false},
		{0o757, 0, 0, false},
		{0o777, 0, 1, false},
		{os.ModeSticky | 0o777, 0, 0, false},
		{0o755, 1, 1, false},
		{0o755, 501, 20, false},
	} {
		if got := runDirRootOnly(tc.perm.Perm(), tc.uid, tc.gid); got != tc.want {
			t.Errorf("perm %o uid %d gid %d: got %v, want %v", tc.perm, tc.uid, tc.gid, got, tc.want)
		}
	}
}
