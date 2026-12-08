// taskxml prints the scheduled task that Lychee's Windows install registers, as the helper's own
// platform.TaskXML builds it, so the TypeScript copy (windowsTaskXml in
// src/main/network/merge/windowsInstall.ts) can be compared with it byte for byte. Given a file
// with the TypeScript text, it compares the two itself and exits 1 when they differ.
//
//	go run ./scripts/taskxml_windows.go <user> <exe> <control>
//	go run ./scripts/taskxml_windows.go -check <file> <user> <exe> <control>
//
// scripts/netd-windows-ci.mts and e2e/windowsInstall.spec.ts run it on Windows.
package main

import (
	"fmt"
	"os"

	"github.com/tame-gg/lychee/native/netd/internal/platform"
)

func main() {
	args := os.Args[1:]
	check := ""
	if len(args) == 5 && args[0] == "-check" {
		check, args = args[1], args[2:]
	}
	if len(args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: taskxml [-check <file>] <user> <exe> <control>")
		os.Exit(2)
	}
	xml := platform.TaskXML(args[0], args[1], args[2])
	if check == "" {
		fmt.Print(xml)
		return
	}
	other, err := os.ReadFile(check)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	if string(other) != xml {
		fmt.Fprintf(os.Stderr, "%s differs from platform.TaskXML at byte %d\n", check, firstDifference(string(other), xml))
		os.Exit(1)
	}
}

func firstDifference(a, b string) int {
	for i := 0; i < len(a) && i < len(b); i++ {
		if a[i] != b[i] {
			return i
		}
	}
	return min(len(a), len(b))
}
