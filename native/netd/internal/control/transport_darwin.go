package control

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"

	"github.com/tame-gg/lychee/native/netd/internal/platform"
)

const (
	darwinRootDir  = "/var/run/lychee-netd"
	darwinRootSock = darwinRootDir + "/netd.sock"

	peerPidRequired = false
)

func Listen(path string) (*Transport, int, error) {
	authUID, ok := authorizedUID()
	if !ok {
		return nil, ExitRefused, errors.New("SUDO_UID is not a valid uid")
	}
	if path != darwinRootSock {
		return nil, ExitRefused, fmt.Errorf("helper must use %s", darwinRootSock)
	}
	// /var is a symlink to private/var, so the chain is checked on the resolved parent,
	// /private/var/run, before anything is created in it. On stock macOS that directory is
	// root:daemon 0775 and not sticky, so a process with gid daemon could rename or replace
	// lychee-netd inside it. RootOnlyRunDir accepts this: only root and the system daemon account
	// hold gid daemon, and the GUI user (staff, admin) does not.
	parent, err := filepath.EvalSymlinks(filepath.Dir(darwinRootDir))
	if err != nil {
		return nil, ExitRefused, err
	}
	if err := platform.RootOnlyRunDir(parent); err != nil {
		return nil, ExitRefused, err
	}
	if err := prepareRunDir(darwinRootDir); err != nil {
		return nil, ExitRefused, err
	}
	if err := lstatDir(darwinRootDir, 0, true); err != nil {
		return nil, ExitRefused, err
	}
	if code, err := handleStalePath(path, authUID, true); err != nil {
		return nil, code, err
	}
	ln, ino, code, err := createUnixSocket(path, true, authUID)
	if err != nil {
		return nil, code, err
	}
	uid := authUID
	return &Transport{
		Listener:  ln,
		Auth:      AuthInfo{Model: "unix_peer_uid", Privilege: "root", UID: &uid},
		PeerCheck: unixPeerCheck(authUID, socketPeerCredentials),
		cleanup:   func() { unlinkIfInode(path, ino) },
	}, ExitOK, nil
}

// prepareRunDir creates dir if it is missing and sets it to root:wheel 0755. A new directory takes
// the group of /private/var/run (daemon), and a restrictive umask can leave it 0700, which the GUI
// user cannot search to reach the socket. A symlink is refused, the directory is changed through
// a descriptor opened without following one, and a directory that root does not own is refused
// rather than taken over.
func prepareRunDir(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s is a symlink", dir)
	}
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open %s: %w", dir, err)
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return fmt.Errorf("stat %s: %w", dir, err)
	}
	if st.Uid != 0 {
		return fmt.Errorf("%s is not owned by uid 0", dir)
	}
	if err := unix.Fchown(fd, 0, 0); err != nil {
		return fmt.Errorf("chown %s: %w", dir, err)
	}
	if err := unix.Fchmod(fd, 0o755); err != nil {
		return fmt.Errorf("chmod %s: %w", dir, err)
	}
	return nil
}

func socketPeerCredentials(nc net.Conn) (peerCredentials, error) {
	ctrl, err := peerCredError(nc)
	if err != nil {
		return peerCredentials{}, err
	}
	var cred peerCredentials
	var ce error
	if err := ctrl(func(fd uintptr) {
		var xu *unix.Xucred
		xu, ce = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		if ce != nil {
			return
		}
		pid, _ := unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
		cred = peerCredentials{uid: xu.Uid, pid: uint32(pid)}
	}); err != nil {
		return peerCredentials{}, err
	}
	if ce != nil {
		return peerCredentials{}, ce
	}
	return cred, nil
}

func CheckPrivilege() (int, error) {
	if !platform.IsAdmin() {
		return ExitRefused, errors.New("the network helper must run as root")
	}
	return ExitOK, nil
}

func pkexecLaunched() bool { return false }
