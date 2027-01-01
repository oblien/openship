// Command volume-archive writes a filtered tar stream from a read-only mount.
// It runs as the only walker in the disposable Docker backup container.
package main

import (
	"archive/tar"
	"fmt"
	"io"
	"os"
	"sort"
	"syscall"
	"time"
)

type inode struct{ dev, ino uint64 }

type archive struct {
	out     *tar.Writer
	exclude []pattern
	links   map[inode]string
}

func (a *archive) excluded(name string) bool {
	for _, p := range a.exclude {
		if p.matches(name) {
			return true
		}
	}
	return false
}

// Read names BEFORE looking up metadata (#2268). Pin the identity of the
// included siblings in this batch before streaming any of their contents.
func (a *archive) children(dir *os.File, prefix string) error {
	if err := dir.Chdir(); err != nil {
		return err
	}
	for {
		names, err := dir.Readdirnames(128)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		sort.Strings(names)
		var batch []os.FileInfo
		for _, name := range names {
			if a.excluded(prefix + "/" + name) {
				continue
			}
			info, err := os.Lstat(name)
			if err != nil {
				return err
			}
			batch = append(batch, info)
		}
		for _, info := range batch {
			name := prefix + "/" + info.Name()
			if err := a.write(info, name); err != nil {
				return err
			}
			if info.IsDir() {
				// Use our parent's open descriptor even if the directory was moved.
				if err := dir.Chdir(); err != nil {
					return err
				}
				current, err := os.Lstat(info.Name())
				if err != nil || !os.SameFile(info, current) {
					return fmt.Errorf("directory changed during backup: %s", name)
				}
			}
		}
	}
}

// Only a single component relative to the current, already open directory
// is used for filesystem operations. The archive path is never opened.
func (a *archive) write(info os.FileInfo, name string) error {
	if info.Mode()&os.ModeSocket != 0 {
		return nil
	}
	var file *os.File
	var link string
	var err error
	switch {
	case info.IsDir(), info.Mode().IsRegular():
		flags := os.O_RDONLY | syscall.O_NOFOLLOW | syscall.O_NONBLOCK
		if info.IsDir() {
			flags |= syscall.O_DIRECTORY
		}
		file, err = os.OpenFile(info.Name(), flags, 0)
		if err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		defer file.Close()
		current, err := file.Stat()
		if err != nil {
			return err
		}
		if !os.SameFile(info, current) || current.Mode().Type() != info.Mode().Type() {
			return fmt.Errorf("entry changed during backup: %s", name)
		}
		info = current
	case info.Mode()&os.ModeSymlink != 0:
		link, err = os.Readlink(info.Name())
		if err != nil {
			return err
		}
	}

	h, err := tar.FileInfoHeader(info, link)
	if err != nil {
		return err
	}
	h.Name = name
	h.Format = tar.FormatGNU
	h.AccessTime, h.ChangeTime = time.Time{}, time.Time{}
	if info.IsDir() {
		h.Name += "/"
	}
	if st := info.Sys().(*syscall.Stat_t); info.Mode().IsRegular() && st.Nlink > 1 {
		key := inode{st.Dev, st.Ino}
		if first, ok := a.links[key]; ok {
			h.Typeflag, h.Linkname, h.Size = tar.TypeLink, first, 0
		} else {
			a.links[key] = name
		}
	}
	if err := a.out.WriteHeader(h); err != nil {
		return err
	}
	switch h.Typeflag {
	case tar.TypeDir:
		return a.children(file, name)
	case tar.TypeReg:
		if _, err = io.CopyN(a.out, file, h.Size); err != nil {
			return fmt.Errorf("reading %s: %w", name, err)
		}
	}
	return nil
}

func capture(root string, patterns []string) error {
	if root != "." && root != "file" {
		return fmt.Errorf("invalid volume root")
	}
	if err := os.Chdir("/mnt"); err != nil {
		return err
	}
	a := archive{out: tar.NewWriter(os.Stdout), links: make(map[inode]string)}
	for _, glob := range patterns {
		p, err := compilePattern(glob)
		if err != nil {
			return err
		}
		a.exclude = append(a.exclude, p)
	}
	if !a.excluded(root) {
		info, err := os.Lstat(root)
		if err != nil {
			return err
		}
		if err := a.write(info, root); err != nil {
			return err
		}
	}
	return a.out.Close()
}

func main() {
	if len(os.Args) < 3 {
		os.Exit(2)
	}
	if err := capture(os.Args[1], os.Args[2:]); err != nil {
		fmt.Fprintln(os.Stderr, "volume backup:", err)
		os.Exit(1)
	}
}
