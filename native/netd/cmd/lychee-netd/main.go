package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"sync"
	"syscall"

	"github.com/tame-gg/lychee/native/netd/internal/control"
	"github.com/tame-gg/lychee/native/netd/internal/logx"
	"github.com/tame-gg/lychee/native/netd/internal/platform"
)

var version = "dev"

const usage = `lychee-netd: Lychee's privileged network helper.

  lychee-netd serve --control <path>   run the engine behind the control channel
  lychee-netd version                  print the build version
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(control.ExitUsage)
	}
	switch os.Args[1] {
	case "version":
		fmt.Println("lychee-netd", version)
	case "serve":
		os.Exit(serve(os.Args[2:]))
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(control.ExitUsage)
	}
}

func serve(args []string) int {
	// Lychee reads the helper's stderr through a pipe that only its main
	// process holds. Once Lychee dies, a write there fails with EPIPE, and Go
	// kills a program on EPIPE from fd 1 or 2 unless it handles SIGPIPE. The
	// first such write is the disconnect line, so the grace period, reattach
	// and the shutdown sequence (spec 10.3, 10.4) would never run. With
	// SIGPIPE caught the write just fails; logf and logSink ignore the error.
	// It is caught rather than ignored because exec resets a caught signal
	// but passes an ignored one on to route, ifconfig and the other commands
	// the helper runs. Nothing reads the channel: the signal package drops
	// what it cannot deliver. SIGPIPE must not join the shutdown signals
	// below, or a dead Lychee would stop the helper before its grace period.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)

	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	controlPath := fs.String("control", "", "control socket or named-pipe path")
	if err := fs.Parse(args); err != nil {
		return control.ExitUsage
	}
	if *controlPath == "" || fs.NArg() != 0 {
		fmt.Fprint(os.Stderr, usage)
		return control.ExitUsage
	}

	if code, err := preflight(systemPreflight, os.Stderr); err != nil {
		return code
	}

	capture := control.CaptureStatus{Available: true}
	if err := platform.CheckDriver(); err != nil {
		capture.Available = false
		capture.Error = err.Error()
	}
	keepAdapter := runtime.GOOS == "darwin"

	// Until the control server exists, log lines such as what the engine's
	// startup cleanup removed go to stderr, where Lychee reads them. The
	// cleanup runs inside start: after preflight, so with the lock held, and
	// before the control path is created.
	logx.SetOutput(os.Stderr)
	eng := newEngine()
	eng.start()

	tr, code, err := listen(*controlPath)
	if err != nil {
		eng.close()
		fmt.Fprintln(os.Stderr, "error:", err)
		return code
	}
	defer tr.Close()
	defer eng.close()

	caps := []string{"link_counters"}
	if keepAdapter {
		caps = append(caps, "keep_adapter_on_off")
	}

	srv := control.New(control.Config{
		Listener:     tr.Listener,
		PeerCheck:    tr.PeerCheck,
		Clock:        newClock(),
		Engine:       eng,
		Version:      version,
		Auth:         tr.Auth,
		Capabilities: caps,
		Capture:      capture,
		Stderr:       os.Stderr,
	})

	logx.SetOutput(&logSink{w: os.Stderr, srv: srv})

	if keepAdapter && capture.Available {
		eng.warm()
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	go func() {
		<-sig
		srv.Shutdown()
	}()

	fmt.Fprintln(os.Stderr, "listening on", *controlPath)
	return srv.Serve()
}

type preflightDeps struct {
	checkPrivilege  func() (int, error)
	selfCheck       func(io.Writer) (int, error)
	netMergeRunning func() bool
	singleInstance  func() bool
}

var systemPreflight = preflightDeps{
	checkPrivilege:  control.CheckPrivilege,
	selfCheck:       control.SelfCheck,
	netMergeRunning: platform.NetMergeRunning,
	singleInstance:  platform.SingleInstance,
}

// helperEngine is the engine as serve uses it: what the control server
// drives, and the start, warm and close steps around it.
type helperEngine interface {
	control.Engine
	start()
	warm()
	close()
}

// newEngine builds the engine that serve runs. Tests replace it, with
// systemPreflight, to run serve past preflight without touching the system.
var newEngine = func() helperEngine { return newRealEngine() }

// listen creates the control channel and newClock gives the control server
// its clock. The test that runs serve in a child process replaces both,
// because the real control path needs root on macOS and the real grace
// period is 10 s.
var (
	listen   = control.Listen
	newClock = control.RealClock
)

var (
	errNetMergeRunning = errors.New("another connection-merging tool is running")
	errAlreadyRunning  = errors.New("lychee-netd is already running")
)

func preflight(d preflightDeps, stderr io.Writer) (int, error) {
	if code, err := d.checkPrivilege(); err != nil {
		fmt.Fprintln(stderr, "error:", err)
		return code, err
	}
	if code, err := d.selfCheck(stderr); err != nil {
		fmt.Fprintln(stderr, "error:", err)
		return code, err
	}
	if d.netMergeRunning() {
		fmt.Fprintln(stderr, errNetMergeRunning)
		return control.ExitConflict, errNetMergeRunning
	}
	if !d.singleInstance() {
		fmt.Fprintln(stderr, errAlreadyRunning)
		return control.ExitConflict, errAlreadyRunning
	}
	return control.ExitOK, nil
}

type logSink struct {
	mu  sync.Mutex
	w   io.Writer
	srv *control.Server
	buf []byte
}

func (l *logSink) Write(p []byte) (int, error) {
	l.mu.Lock()
	l.w.Write(p)
	l.buf = append(l.buf, p...)
	for {
		i := strings.IndexByte(string(l.buf), '\n')
		if i < 0 {
			break
		}
		line := string(l.buf[:i])
		l.buf = l.buf[i+1:]
		level, msg := classify(line)
		if msg != "" {
			l.srv.Log(level, msg)
		}
	}
	l.mu.Unlock()
	return len(p), nil
}

func classify(line string) (string, string) {
	line = strings.TrimRight(line, "\r")
	switch {
	case strings.HasPrefix(line, "error:"):
		return "error", strings.TrimSpace(line[len("error:"):])
	case strings.HasPrefix(line, "warning:"):
		return "warn", strings.TrimSpace(line[len("warning:"):])
	case line == "":
		return "info", ""
	default:
		return "info", line
	}
}
