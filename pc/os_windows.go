package main

import (
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

func browsers() []string {
	var l []string
	for _, rel := range []string{`Microsoft\Edge\Application\msedge.exe`, `Google\Chrome\Application\chrome.exe`} {
		for _, env := range []string{"ProgramFiles(x86)", "ProgramFiles", "ProgramW6432", "LOCALAPPDATA"} {
			if d := os.Getenv(env); d != "" {
				l = append(l, filepath.Join(d, rel))
			}
		}
	}
	return l
}

func alert(msg string) {
	m, _ := syscall.UTF16PtrFromString(msg)
	t, _ := syscall.UTF16PtrFromString("모아노트")
	syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 0x30)
}
