package config

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func validEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{"SERVER_ADDR", "REFRESH_TOKEN_TTL_HOURS", "BOOTSTRAP_ADMIN_EMAIL", "CORS_ALLOWED_ORIGINS", "UPLOAD_DIR", "MAX_UPLOAD_MB"} {
		t.Setenv(key, "")
	}
	t.Setenv("DATABASE_URL", "postgres://localhost/example_test?sslmode=disable")
	t.Setenv("JWT_SECRET", strings.Repeat("x", 32))
}

func TestLoad(t *testing.T) {
	validEnv(t)
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ServerAddr != ":8080" || cfg.RefreshTokenTTL != 720*time.Hour ||
		!slices.Contains(cfg.CORSAllowedOrigins, "tauri://localhost") {
		t.Fatal("unexpected default address, TTL or origins")
	}
	t.Setenv("SERVER_ADDR", "[::1]:8989")
	t.Setenv("REFRESH_TOKEN_TTL_HOURS", "12")
	t.Setenv("BOOTSTRAP_ADMIN_EMAIL", "owner@example.org")
	t.Setenv("CORS_ALLOWED_ORIGINS", "https://example.org, http://localhost:1420")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ServerAddr != "[::1]:8989" || cfg.BootstrapAdminEmail != "owner@example.org" ||
		cfg.RefreshTokenTTL != 12*time.Hour || !slices.Equal(cfg.CORSAllowedOrigins, []string{"https://example.org", "http://localhost:1420"}) {
		t.Fatal("config overrides not honored")
	}
}

func TestUploadConfig(t *testing.T) {
	validEnv(t)
	for _, tc := range []struct {
		dir, mb, wantDir string
		wantBytes        int64
	}{
		{"", "", "./.data/uploads", 25 << 20},
		{" ./附件 目录 ", "1", "./附件 目录", 1 << 20},
		{"/srv/private/uploads", "100", "/srv/private/uploads", 100 << 20},
	} {
		t.Setenv("UPLOAD_DIR", tc.dir)
		t.Setenv("MAX_UPLOAD_MB", tc.mb)
		cfg, err := Load()
		if err != nil || cfg.UploadDir != tc.wantDir || cfg.MaxUploadBytes != tc.wantBytes {
			t.Errorf("upload config for %q, %q: got %q, %d, %v", tc.dir, tc.mb, cfg.UploadDir, cfg.MaxUploadBytes, err)
		}
	}
	// os.Setenv itself refuses embedded NULs.
	if _, err := uploadDir("uploads\x00bad"); err == nil {
		t.Fatal("accepted NUL in upload path")
	}
}

func TestInvalidConfig(t *testing.T) {
	validEnv(t)
	for key, values := range map[string][]string{
		"SERVER_ADDR":             {"bad", "localhost:65536", ":0"},
		"DATABASE_URL":            {"", "not-a-dsn", "postgres://u:sensitive@localhost/db?sslmode=invalid"},
		"JWT_SECRET":              {"", "sensitive", strings.Repeat(" ", 64)},
		"REFRESH_TOKEN_TTL_HOURS": {"0", "1.1", "-5", "999999999999"},
		"UPLOAD_DIR":              {"sensitive\r\npath", "\tuploads", "uploads\n", "a\x7fb", "a\u0085b"},
		"MAX_UPLOAD_MB":           {"0", "101", "-1", "1.5", "1MB", "999999999999"},
		"BOOTSTRAP_ADMIN_EMAIL":   {"invalid", "User <user@example.org>"},
		"CORS_ALLOWED_ORIGINS":    {"*", "https://example.org/path", "https://u@foo", "http://localhost:99999", "file:///a"},
	} {
		for _, value := range values {
			t.Run(key, func(t *testing.T) {
				t.Setenv(key, value)
				_, err := Load()
				if err == nil || !strings.Contains(err.Error(), key) || strings.Contains(err.Error(), "sensitive") {
					t.Fatalf("expected actionable, redacted error, got %v", err)
				}
			})
		}
	}
}

func TestDatabaseGuard(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://localhost/forbidden")
	t.Setenv("TEST_DATABASE_URL", "")
	if dsn, err := TestDatabaseURL(); err != nil || !strings.Contains(dsn, "/hjm_chat_test?") {
		t.Fatalf("unsafe test database fallback: %v", err)
	}
	for _, value := range []string{
		"postgres://localhost/hjm_chat",
		"postgres://localhost/hjm_chat_test?dbname=hjm_chat",
		"postgres://localhost/hjm_chat_test?database=hjm_chat",
		"postgres://localhost/",
		"invalid",
	} {
		t.Setenv("TEST_DATABASE_URL", value)
		if _, err := TestDatabaseURL(); err == nil {
			t.Errorf("accepted unsafe test DSN %q", value)
		}
	}
}
