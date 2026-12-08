package platform

import (
	"crypto/rand"
	"testing"

	"golang.org/x/sys/windows"
)

// TestMutexHeld checks the probe that NetMergeRunning and InstanceRunning
// use, on a private name in this session's namespace.
func TestMutexHeld(t *testing.T) {
	name := `Local\lychee-test-` + rand.Text()
	if mutexHeld(name) {
		t.Fatalf("%s is reported held before it exists", name)
	}
	n, err := windows.UTF16PtrFromString(name)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateMutex(nil, false, n)
	if err != nil {
		t.Fatal(err)
	}
	if !mutexHeld(name) {
		windows.CloseHandle(h)
		t.Fatalf("%s is not reported held while a handle is open", name)
	}
	if err := windows.CloseHandle(h); err != nil {
		t.Fatal(err)
	}
	if mutexHeld(name) {
		t.Fatalf("%s is still reported held after its last handle closed", name)
	}
}
