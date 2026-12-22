//go:build !windows

package main

import "time"

// 舊 exe 只存在於 Windows。
func platformProcesses() []runningProc { return nil }

func platformEndProcess(uint32, time.Duration) error { return nil }
