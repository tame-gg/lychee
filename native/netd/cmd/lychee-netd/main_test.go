package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	"github.com/tame-gg/lychee/native/netd/internal/control"
	"github.com/tame-gg/lychee/native/netd/internal/logx"
	"github.com/tame-gg/lychee/native/netd/internal/platform"
)

func TestServeUsage(t *testing.T) {
	for _, args := range [][]string{
		nil,
		{"--control", "x", "extra"},
		{"--control", ""},
		{"--bogus"},
	} {
		if got := serve(args); got != control.ExitUsage {
			t.Errorf("serve(%q) = %d, want %d", args, got, control.ExitUsage)
		}
	}
}

func TestServeWithoutPrivilege(t *testing.T) {
	if platform.IsAdmin() {
		t.Skip("running with the privilege the helper needs")
	}
	saved := newEngine
	t.Cleanup(func() { newEngine = saved })
	newEngine = func() helperEngine {
		t.Error("serve built the engine without privilege")
		return newTestEngine(&fakeNet{})
	}
	want := control.ExitRefused
	if runtime.GOOS == "windows" {
		want = control.ExitNeedsAdmin
	}
	path := filepath.Join(t.TempDir(), "x.sock")
	if got := serve([]string{"--control", path}); got != want {
		t.Fatalf("serve = %d, want %d", got, want)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("refused start created %s: %v", path, err)
	}
}

// TestServeClearsStaleOnceTheLockIsHeld runs serve with a fake preflight and
// an engine whose discovery and stale cleanup are fakes. The cleanup must not
// run when preflight refuses, because another helper may then own the routes.
// It must run before the control path is created: the path below is one that
// Listen refuses on every platform without creating anything, so a cleanup
// placed after Listen would not run at all.
func TestServeClearsStaleOnceTheLockIsHeld(t *testing.T) {
	savedPreflight, savedEngine := systemPreflight, newEngine
	t.Cleanup(func() {
		systemPreflight, newEngine = savedPreflight, savedEngine
		logx.SetOutput(os.Stdout)
	})
	path := string(filepath.Separator) + "lychee-netd-test.sock"
	cases := []struct {
		name  string
		fake  fakePreflight
		calls []string
	}{
		{name: "own lock held", fake: fakePreflight{ownLockHeld: true}},
		{name: "net-merge holds its lock", fake: fakePreflight{netMerge: true}},
		{name: "all checks pass", calls: []string{"stale", "discover"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := c.fake
			systemPreflight = f.deps()
			var calls []string
			var eng *realEngine
			newEngine = func() helperEngine {
				eng = newTestEngine(&fakeNet{during: func() { calls = append(calls, "discover") }})
				eng.stale = func() []string {
					calls = append(calls, "stale")
					return nil
				}
				return eng
			}
			code := serve([]string{"--control", path})
			if !reflect.DeepEqual(calls, c.calls) {
				t.Errorf("calls = %q, want %q", calls, c.calls)
			}
			if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("serve created %s: %v", path, err)
			}
			if c.calls == nil {
				if code != control.ExitConflict || eng != nil {
					t.Errorf("serve = %d and built an engine: %v; want %d and none", code, eng != nil, control.ExitConflict)
				}
				return
			}
			if code != control.ExitRefused && code != control.ExitNeedsAdmin {
				t.Errorf("serve = %d, want Listen to refuse %s", code, path)
			}
			select {
			case <-eng.stop:
			default:
				t.Error("serve left the engine running after Listen refused")
			}
		})
	}
}

type fakePreflight struct {
	privilegeCode int
	privilegeErr  error
	selfCode      int
	selfErr       error
	selfWarning   string
	netMerge      bool
	ownLockHeld   bool
	calls         []string
}

func (f *fakePreflight) deps() preflightDeps {
	return preflightDeps{
		checkPrivilege: func() (int, error) {
			f.calls = append(f.calls, "privilege")
			return f.privilegeCode, f.privilegeErr
		},
		selfCheck: func(w io.Writer) (int, error) {
			f.calls = append(f.calls, "self-check")
			if f.selfWarning != "" {
				fmt.Fprintln(w, f.selfWarning)
			}
			return f.selfCode, f.selfErr
		},
		netMergeRunning: func() bool {
			f.calls = append(f.calls, "net-merge")
			return f.netMerge
		},
		singleInstance: func() bool {
			f.calls = append(f.calls, "single-instance")
			return !f.ownLockHeld
		},
	}
}

func TestPreflight(t *testing.T) {
	notRoot := errors.New("the network helper must run as root")
	notElevated := errors.New("the network helper needs an elevated administrator token")
	badBinary := errors.New("self-check failed: /tmp/lychee-netd is writable by non-root users")
	all := []string{"privilege", "self-check", "net-merge", "single-instance"}
	cases := []struct {
		name   string
		fake   fakePreflight
		code   int
		calls  []string
		stderr string
	}{
		{
			name:   "privilege fails",
			fake:   fakePreflight{privilegeCode: control.ExitRefused, privilegeErr: notRoot},
			code:   control.ExitRefused,
			calls:  all[:1],
			stderr: "error: " + notRoot.Error() + "\n",
		},
		{
			name:   "elevated token missing",
			fake:   fakePreflight{privilegeCode: control.ExitNeedsAdmin, privilegeErr: notElevated},
			code:   control.ExitNeedsAdmin,
			calls:  all[:1],
			stderr: "error: " + notElevated.Error() + "\n",
		},
		{
			name:   "self-check fails",
			fake:   fakePreflight{selfCode: control.ExitRefused, selfErr: badBinary},
			code:   control.ExitRefused,
			calls:  all[:2],
			stderr: "error: " + badBinary.Error() + "\n",
		},
		{
			name:   "net-merge holds its lock",
			fake:   fakePreflight{netMerge: true},
			code:   control.ExitConflict,
			calls:  all[:3],
			stderr: "another connection-merging tool is running\n",
		},
		{
			name:   "own lock held",
			fake:   fakePreflight{ownLockHeld: true},
			code:   control.ExitConflict,
			calls:  all,
			stderr: "lychee-netd is already running\n",
		},
		{
			name:   "net-merge wins over the own lock",
			fake:   fakePreflight{netMerge: true, ownLockHeld: true},
			code:   control.ExitConflict,
			calls:  all[:3],
			stderr: "another connection-merging tool is running\n",
		},
		{
			name:   "self-check warning under pkexec",
			fake:   fakePreflight{selfWarning: "warning: self-check failed: x; continuing because the helper was started with pkexec"},
			code:   control.ExitOK,
			calls:  all,
			stderr: "warning: self-check failed: x; continuing because the helper was started with pkexec\n",
		},
		{
			name:  "all checks pass",
			code:  control.ExitOK,
			calls: all,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := c.fake
			var stderr bytes.Buffer
			code, err := preflight(f.deps(), &stderr)
			if code != c.code {
				t.Errorf("code = %d, want %d", code, c.code)
			}
			if (err != nil) != (c.code != control.ExitOK) {
				t.Errorf("err = %v with code %d", err, code)
			}
			if !reflect.DeepEqual(f.calls, c.calls) {
				t.Errorf("calls = %q, want %q", f.calls, c.calls)
			}
			if stderr.String() != c.stderr {
				t.Errorf("stderr = %q, want %q", stderr.String(), c.stderr)
			}
		})
	}
}
