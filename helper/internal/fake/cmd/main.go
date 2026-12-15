// Command cmd runs the fake Mullvad for the browser test and prints its addresses.
package main

import (
	"encoding/json"
	"io"
	"os"

	"github.com/ertugrulkutluer/mullvad-extension-unofficial/helper/internal/fake"
)

func main() {
	json.NewEncoder(os.Stdout).Encode(fake.Start())
	io.Copy(io.Discard, os.Stdin) // Runs until the test closes the pipe.
}
