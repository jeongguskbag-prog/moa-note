//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
)

func browsers() []string {
	if runtime.GOOS == "darwin" {
		var l []string
		home, _ := os.UserHomeDir()
		for _, rel := range []string{"Google Chrome.app/Contents/MacOS/Google Chrome", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"} {
			l = append(l, filepath.Join("/Applications", rel), filepath.Join(home, "Applications", rel))
		}
		return l
	}
	var l []string
	for _, n := range []string{"google-chrome", "chromium", "chromium-browser", "microsoft-edge"} {
		if p, err := exec.LookPath(n); err == nil {
			l = append(l, p)
		}
	}
	return l
}

func alert(msg string) {
	fmt.Fprintln(os.Stderr, msg)
	if runtime.GOOS == "darwin" {
		_ = exec.Command("osascript", "-e", "display alert \"모아노트\" message "+strconv.Quote(msg)).Run()
	}
}
