// MyChat serves authenticated cloud accounts only.
package main

import (
	"flag"
	"log"
)

func main() {
	dir := flag.String("data", "", "private cloud account data directory")
	flag.Bool("cloud", true, "compatibility flag, always cloud")
	verify := flag.Bool("migrate-check", false, "import and verify a stopped copy of the data directory")
	dest := flag.String("export-legacy", "", "export a private 1.4-compatible backup into a new directory")
	flag.Parse()
	if *dir == "" {
		log.Fatal("please specify a dedicated cloud data directory with -data")
	}
	if *verify || *dest != "" {
		if err := maintain(*dir, *dest); err != nil {
			log.Fatal(err)
		}
		return
	}
	if err := serveCloud(*dir); err != nil {
		log.Fatal(err)
	}
}
