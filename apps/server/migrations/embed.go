// Package migrations embeds the SQL alongside its source, without a second copy.
package migrations

import "embed"

//go:embed *.sql
var Files embed.FS
