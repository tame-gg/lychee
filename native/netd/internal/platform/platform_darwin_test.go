//go:build darwin

package platform

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestLockHeldReportsFlock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "net-merge.lock")
	if lockHeld(path) {
		t.Fatal("a missing lock file was reported as held")
	}

	holder, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	if lockHeld(path) {
		t.Fatal("an unlocked file was reported as held")
	}

	if err := unix.Flock(int(holder.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if !lockHeld(path) {
		t.Fatal("a file under LOCK_EX was reported as free")
	}
	if !lockHeld(path) {
		t.Fatal("a second probe released or missed the held lock")
	}

	if err := unix.Flock(int(holder.Fd()), unix.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	if lockHeld(path) {
		t.Fatal("an unlocked file was reported as held")
	}
	if err := unix.Flock(int(holder.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("the probe left a lock behind: %v", err)
	}
}
