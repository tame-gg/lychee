//go:build ignore

// smokeclient is the control-channel client of the smoke scripts in this directory. It sends
// hello, then the requests it is given, and prints every frame the helper sends as one JSON line.
//
//	go run smokeclient.go <control-path>               requests from stdin, one per line
//	go run smokeclient.go <control-path> <request>...  these requests in order, then exit
//	go run smokeclient.go -summary <frame-log> [skip]  what the scripts check in a frame log
//
// The control path is the Unix socket on Linux and macOS and the named pipe on Windows. A request
// is on, off, status, quit, subscribe, unsubscribe, list_adapters or cleanup, or a raw JSON request
// with an id.
//
// With requests as arguments, each one is sent after the previous one is answered, and the client
// exits once the last is answered (after quit, once the helper has also closed the channel). The
// exit status is 0 if every answer was ok and 1 otherwise, including when the helper closes the
// channel first or does not answer within answerTimeout.
//
// -summary reads a frame log written by this client and prints one tab-separated record per line,
// so a shell script can pick values out with awk -F'\t'. It ignores the first skip lines, and a
// last line the client is still writing. The records are:
//
//	lines        <n>              complete lines in the log, skipped ones included (a mark for skip)
//	pid          <n>              the helper's pid, from the hello result
//	state        <s>              the latest merge state, from a state or stats event or a status result
//	state_error  <msg>            the error message of that state, if any
//	autopause    <s>              the latest autopause.status
//	tun          <name> <open>    the last tun.name that was not null ("-" before one), and the
//	                              latest tun.open (0 or 1)
//	stats        <n>              stats events seen
//	usable       <n>              totals.adapters_usable of the latest stats event
//	usable_max   <n>              the largest totals.adapters_usable seen
//	listed       <n>              adapters in the latest list_adapters result that are not excluded
//	listed_name  <name>           one per such adapter
//	skipped      <name> <reason>  one per adapter that discovery skipped, from the same result
//	adapter      <name> <key>=<value>...
//	                              one per adapter in the stats events: present and excluded (0 or 1),
//	                              total_flows, active_flows, failed_flows, bytes_in and bytes_out from
//	                              the latest event, and link_in_bps_max, the largest link_in_bps seen
//	failed       <id> <code> <message>
//	                              one per error answer
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// answerTimeout bounds the wait for each answer, and for the channel to close after quit, so a
// script never hangs on a helper that stopped answering. It is above the helper's own 30 s command
// deadline.
const answerTimeout = 45 * time.Second

// fileFlagOverlapped is FILE_FLAG_OVERLAPPED, which os.OpenFile passes on to CreateFile on Windows.
// The syscall package defines it only there.
const fileFlagOverlapped = 0x40000000

func main() {
	if len(os.Args) >= 2 && os.Args[1] == "-summary" {
		os.Exit(summaryMain(os.Args[2:]))
	}
	if len(os.Args) < 2 || strings.HasPrefix(os.Args[1], "-") {
		usage()
	}
	conn, err := dial(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, "dial:", err)
		os.Exit(1)
	}
	c := &client{conn: conn}
	c.send("hello", map[string]any{"protocol": []int{1}, "client": "smoke", "client_version": "0.0.0"})
	if len(os.Args) > 2 {
		os.Exit(c.sequence(os.Args[2:]))
	}

	done := make(chan struct{})
	go func() {
		c.readFrames(nil)
		close(done)
	}()
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		if _, err := c.drive(in.Text()); err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}
	<-done
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: go run smokeclient.go <control-path> [request...]")
	fmt.Fprintln(os.Stderr, "       go run smokeclient.go -summary <frame-log> [skip-lines]")
	os.Exit(2)
}

// dial opens the control channel. On Windows that is a named pipe, opened for overlapped I/O: on
// a handle opened for synchronous I/O Windows runs one operation at a time, so a request would wait
// behind the reader's pending read until the helper happened to send something.
func dial(path string) (io.ReadWriteCloser, error) {
	if runtime.GOOS == "windows" {
		f, err := os.OpenFile(path, os.O_RDWR|fileFlagOverlapped, 0)
		if err != nil {
			return nil, err
		}
		return f, nil
	}
	return net.Dial("unix", path)
}

type client struct {
	conn io.ReadWriteCloser
	mu   sync.Mutex
	id   int64
}

type frame struct {
	ID     *int64          `json:"id"`
	OK     *bool           `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
	Event string          `json:"event"`
	Data  json.RawMessage `json:"data"`
}

// send writes one request and returns its id.
func (c *client) send(cmd string, args map[string]any) int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.id++
	req := map[string]any{"id": c.id, "cmd": cmd}
	if args != nil {
		req["args"] = args
	}
	b, _ := json.Marshal(req)
	if _, err := c.conn.Write(append(b, '\n')); err != nil {
		fmt.Fprintln(os.Stderr, "write:", err)
	}
	return c.id
}

// drive sends the request a line names and returns its id, or 0 for an empty line.
func (c *client) drive(line string) (int64, error) {
	line = strings.TrimSpace(line)
	switch line {
	case "":
		return 0, nil
	case "on", "off", "status", "quit", "unsubscribe", "list_adapters", "cleanup":
		return c.send(line, nil), nil
	case "subscribe":
		return c.send("subscribe", map[string]any{"interval_ms": 1000}), nil
	}
	if !strings.HasPrefix(line, "{") {
		return 0, fmt.Errorf("unknown request: %s", line)
	}
	var raw struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal([]byte(line), &raw); err != nil || raw.ID == 0 {
		return 0, fmt.Errorf("a raw request needs a nonzero integer id: %s", line)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, err := c.conn.Write([]byte(line + "\n")); err != nil {
		return 0, fmt.Errorf("write: %w", err)
	}
	return raw.ID, nil
}

// readFrames prints every frame until the helper closes the channel, and hands each one that
// parses to seen.
func (c *client) readFrames(seen func(frame)) {
	sc := bufio.NewScanner(c.conn)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		fmt.Println(sc.Text())
		var f frame
		if seen != nil && json.Unmarshal(sc.Bytes(), &f) == nil {
			seen(f)
		}
	}
	// A read on a channel this client closed itself is not worth reporting.
	if err := sc.Err(); err != nil && !errors.Is(err, net.ErrClosed) && !errors.Is(err, os.ErrClosed) {
		fmt.Fprintln(os.Stderr, "read:", err)
	}
}

type answer struct {
	id int64
	ok bool
}

// sequence sends each request after the previous one is answered and returns the exit status.
func (c *client) sequence(requests []string) int {
	answers := make(chan answer, 64)
	closed := make(chan struct{})
	go func() {
		c.readFrames(func(f frame) {
			if f.ID != nil && f.OK != nil {
				answers <- answer{*f.ID, *f.OK}
			}
		})
		close(closed)
	}()
	for _, req := range requests {
		id, err := c.drive(req)
		if err != nil || id == 0 {
			fmt.Fprintf(os.Stderr, "bad request %q: %v\n", req, err)
			return 2
		}
		if !await(id, answers, closed) {
			return 1
		}
		if strings.TrimSpace(req) == "quit" {
			select {
			case <-closed:
			case <-time.After(answerTimeout):
				fmt.Fprintln(os.Stderr, "the helper did not close the channel after quit")
				return 1
			}
		}
	}
	c.conn.Close()
	return 0
}

// await waits for the answer to request id and reports whether it was ok. Answers to other
// requests are passed over, but a refused hello (id 1) ends the wait, because the helper then
// closes the channel.
func await(id int64, answers <-chan answer, closed <-chan struct{}) bool {
	check := func(a answer) (done, ok bool) {
		switch {
		case a.id == id:
			return true, a.ok
		case a.id == 1 && !a.ok:
			fmt.Fprintln(os.Stderr, "hello was refused")
			return true, false
		}
		return false, false
	}
	timeout := time.After(answerTimeout)
	for {
		select {
		case a := <-answers:
			if done, ok := check(a); done {
				return ok
			}
		case <-closed:
			// The reader queued every answer before it closed the channel.
			for {
				select {
				case a := <-answers:
					if done, ok := check(a); done {
						return ok
					}
				default:
					fmt.Fprintf(os.Stderr, "the helper closed the channel before answering request %d\n", id)
					return false
				}
			}
		case <-timeout:
			fmt.Fprintf(os.Stderr, "no answer to request %d within %s\n", id, answerTimeout)
			return false
		}
	}
}

func summaryMain(args []string) int {
	if len(args) < 1 || len(args) > 2 {
		usage()
	}
	skip := 0
	if len(args) == 2 {
		n, err := strconv.Atoi(args[1])
		if err != nil || n < 0 {
			usage()
		}
		skip = n
	}
	data, err := os.ReadFile(args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, "summary:", err)
		return 1
	}
	// What follows the last newline is a frame still being written, or nothing.
	lines := bytes.Split(data, []byte("\n"))
	lines = lines[:len(lines)-1]
	s := summary{adapters: map[string]*adapterSummary{}}
	for i, line := range lines {
		if i >= skip {
			s.add(line)
		}
	}
	s.print(os.Stdout, len(lines))
	return 0
}

type adapterSummary struct {
	present, excluded            bool
	total, active, failed        int64
	bytesIn, bytesOut, linkInMax int64
}

type summary struct {
	pid                        int64
	state, stateErr, autopause string
	tunName                    string
	tunOpen                    bool
	tunSeen                    bool
	stats, usable, usableMax   int64
	listSeen                   bool
	listed                     []string
	skipped                    [][2]string
	adapters                   map[string]*adapterSummary
	failed                     []string
}

// payload holds the fields the summary reads from a hello, list_adapters or status result, or from
// the data of a state or stats event.
type payload struct {
	HelperVersion *string `json:"helper_version"`
	PID           int64   `json:"pid"`
	State         *string `json:"state"`
	Error         *struct {
		Message string `json:"message"`
	} `json:"error"`
	Autopause *struct {
		Status string `json:"status"`
	} `json:"autopause"`
	Tun *struct {
		Name *string `json:"name"`
		Open bool    `json:"open"`
	} `json:"tun"`
	Totals *struct {
		AdaptersUsable int64 `json:"adapters_usable"`
	} `json:"totals"`
	Adapters []struct {
		Name        string `json:"name"`
		Present     bool   `json:"present"`
		Excluded    bool   `json:"excluded"`
		TotalFlows  int64  `json:"total_flows"`
		ActiveFlows int64  `json:"active_flows"`
		FailedFlows int64  `json:"failed_flows"`
		LinkInBps   int64  `json:"link_in_bps"`
		BytesIn     int64  `json:"bytes_in"`
		BytesOut    int64  `json:"bytes_out"`
	} `json:"adapters"`
	Skipped []struct {
		Name   string `json:"name"`
		Reason string `json:"reason"`
	} `json:"skipped"`
}

func (s *summary) add(line []byte) {
	var f frame
	if json.Unmarshal(line, &f) != nil {
		return
	}
	if f.ID != nil && f.Error != nil {
		s.failed = append(s.failed, fmt.Sprintf("%d\t%s\t%s", *f.ID, clean(f.Error.Code), clean(f.Error.Message)))
		return
	}
	raw := f.Result
	if f.Event != "" {
		raw = f.Data
	}
	var p payload
	if len(raw) == 0 || json.Unmarshal(raw, &p) != nil {
		return
	}
	switch {
	case p.HelperVersion != nil:
		s.pid = p.PID
	case p.State != nil:
		s.state, s.stateErr = *p.State, ""
		if p.Error != nil {
			s.stateErr = p.Error.Message
		}
		if p.Autopause != nil {
			s.autopause = p.Autopause.Status
		}
		if p.Tun != nil {
			s.tunSeen, s.tunOpen = true, p.Tun.Open
			if p.Tun.Name != nil && *p.Tun.Name != "" {
				s.tunName = *p.Tun.Name
			}
		}
		if f.Event == "stats" {
			s.addStats(&p)
		}
	case p.Adapters != nil && p.Skipped != nil:
		// A list_adapters result: a status result has the same lists, and a state besides.
		s.listSeen, s.listed, s.skipped = true, nil, nil
		for _, a := range p.Adapters {
			if !a.Excluded {
				s.listed = append(s.listed, a.Name)
			}
		}
		for _, k := range p.Skipped {
			s.skipped = append(s.skipped, [2]string{k.Name, k.Reason})
		}
	}
}

func (s *summary) addStats(p *payload) {
	s.stats++
	if p.Totals != nil {
		s.usable = p.Totals.AdaptersUsable
		s.usableMax = max(s.usableMax, s.usable)
	}
	for _, a := range p.Adapters {
		as := s.adapters[a.Name]
		if as == nil {
			as = &adapterSummary{}
			s.adapters[a.Name] = as
		}
		as.present, as.excluded = a.Present, a.Excluded
		as.total, as.active, as.failed = a.TotalFlows, a.ActiveFlows, a.FailedFlows
		as.bytesIn, as.bytesOut = a.BytesIn, a.BytesOut
		as.linkInMax = max(as.linkInMax, a.LinkInBps)
	}
}

func (s *summary) print(w io.Writer, lines int) {
	out := bufio.NewWriter(w)
	defer out.Flush()
	rec := func(fields ...any) {
		for i, f := range fields {
			if i > 0 {
				out.WriteByte('\t')
			}
			fmt.Fprint(out, f)
		}
		out.WriteByte('\n')
	}
	rec("lines", lines)
	if s.pid != 0 {
		rec("pid", s.pid)
	}
	if s.state != "" {
		rec("state", clean(s.state))
	}
	if s.stateErr != "" {
		rec("state_error", clean(s.stateErr))
	}
	if s.autopause != "" {
		rec("autopause", clean(s.autopause))
	}
	if s.tunSeen {
		name := "-"
		if s.tunName != "" {
			name = clean(s.tunName)
		}
		rec("tun", name, bit(s.tunOpen))
	}
	rec("stats", s.stats)
	if s.stats > 0 {
		rec("usable", s.usable)
		rec("usable_max", s.usableMax)
	}
	if s.listSeen {
		rec("listed", len(s.listed))
		for _, name := range s.listed {
			rec("listed_name", clean(name))
		}
		for _, k := range s.skipped {
			rec("skipped", clean(k[0]), clean(k[1]))
		}
	}
	names := make([]string, 0, len(s.adapters))
	for name := range s.adapters {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		a := s.adapters[name]
		rec("adapter", clean(name), "present="+bit(a.present), "excluded="+bit(a.excluded),
			fmt.Sprintf("total_flows=%d", a.total), fmt.Sprintf("active_flows=%d", a.active),
			fmt.Sprintf("failed_flows=%d", a.failed), fmt.Sprintf("bytes_in=%d", a.bytesIn),
			fmt.Sprintf("bytes_out=%d", a.bytesOut), fmt.Sprintf("link_in_bps_max=%d", a.linkInMax))
	}
	for _, f := range s.failed {
		rec("failed", f)
	}
}

// clean keeps a value inside one tab-separated field.
func clean(s string) string {
	return strings.NewReplacer("\t", " ", "\r", " ", "\n", " ").Replace(s)
}

func bit(b bool) string {
	if b {
		return "1"
	}
	return "0"
}
