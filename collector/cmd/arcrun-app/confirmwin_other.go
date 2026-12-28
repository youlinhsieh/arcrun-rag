//go:build !windows && !darwin

package main

func mainWindowRect() []int      { return nil }
func placeConfirmWindow(_ []int) {}
