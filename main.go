// MyChat serves authenticated cloud accounts only.
package main

import (
	"flag"
	"log"
)

func main() {
	dir := flag.String("data", "", "private cloud account data directory")
	flag.Bool("cloud", true, "compatibility flag, always cloud")
	flag.Parse()
	if *dir == "" {
		log.Fatal("please specify a dedicated cloud data directory with -data")
	}
	if err := serveCloud(*dir); err != nil {
		log.Fatal(err)
	}
}
