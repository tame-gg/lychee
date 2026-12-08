//go:build darwin

package platform

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// RootOnlyRunDir checks the directories that hold the macOS control directory, from dir up to and
// including "/". Every component must be a real directory, not a symlink, owned by uid 0 and not
// world-writable. Group write is allowed only for the groups wheel (0) and daemon (1).
//
// RootOnly cannot be used here: /private/var/run is root:daemon 0775 on stock macOS. The only
// members of wheel and daemon are root and the system daemon account (uid 1). The GUI user's
// groups (staff, admin) are never accepted.
//
// Components are read with Lstat, so dir must already be resolved with filepath.EvalSymlinks
// (/var is a symlink to private/var).
func RootOnlyRunDir(dir string) error {
	if !filepath.IsAbs(dir) {
		return fmt.Errorf("%q is not an absolute path", dir)
	}
	for d := filepath.Clean(dir); ; d = filepath.Dir(d) {
		fi, err := os.Lstat(d)
		if err != nil {
			return err
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%s is a symlink", d)
		}
		if !fi.IsDir() {
			return fmt.Errorf("%s is not a directory", d)
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || !runDirRootOnly(fi.Mode().Perm(), st.Uid, st.Gid) {
			return fmt.Errorf("%s is writable by non-root users", d)
		}
		if d == "/" {
			return nil
		}
	}
}

func runDirRootOnly(perm os.FileMode, uid, gid uint32) bool {
	if uid != 0 || perm&0o002 != 0 {
		return false
	}
	return perm&0o020 == 0 || gid == 0 || gid == 1
}
