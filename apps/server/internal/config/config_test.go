package config

import (
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"
)

func validEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		"SERVER_ADDR", "REFRESH_TOKEN_TTL_HOURS", "BOOTSTRAP_ADMIN_EMAIL", "CORS_ALLOWED_ORIGINS",
		"UPLOAD_DIR", "MAX_UPLOAD_MB", "REDIS_URL", "TRUSTED_PROXIES", "RATE_LIMIT_RPM",
	} {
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
		!slices.Contains(cfg.CORSAllowedOrigins, "tauri://localhost") ||
		!slices.Contains(cfg.CORSAllowedOrigins, "http://localhost:1421") ||
		!slices.Contains(cfg.CORSAllowedOrigins, "http://127.0.0.1:1421") {
		t.Fatal("unexpected default address, TTL or origins")
	}
	if cfg.RedisURL != "" || len(cfg.TrustedProxies) != 0 || cfg.RateLimitRPM != 60 {
		t.Fatal("unexpected bus or proxy/limiter defaults")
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

func TestProductionConfig(t *testing.T) {
	validEnv(t)
	t.Setenv("TRUSTED_PROXIES", "127.0.0.1, 10.1.2.3/8, ::1, 2001:db8::/32, ::ffff:192.0.2.1")
	want := []netip.Prefix{
		netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("::1/128"), netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("192.0.2.1/32"),
	}
	for _, tc := range []struct {
		url, rpm string
		wantRPM  int
	}{
		{"redis://localhost", "0", 0},
		{"redis://:p%40ss@[::1]:6379/0", " 42 ", 42},
		{"rediss://user:sensitive@redis.example.org:6380/3", "10000", 10000},
	} {
		t.Setenv("REDIS_URL", tc.url)
		t.Setenv("RATE_LIMIT_RPM", tc.rpm)
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.RedisURL != tc.url || cfg.RateLimitRPM != tc.wantRPM || !slices.Equal(cfg.TrustedProxies, want) {
			t.Errorf("incorrect Redis, RPM or proxy settings: %d, %v", cfg.RateLimitRPM, cfg.TrustedProxies)
		}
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
		"SERVER_ADDR":  {"bad", "localhost:65536", ":0"},
		"DATABASE_URL": {"", "not-a-dsn", "postgres://u:sensitive@localhost/db?sslmode=invalid"},
		"REDIS_URL": {
			"not-a-dsn", "https://u:sensitive@localhost", "redis://u:sensitive@:6379", "redis:///1",
			"redis://u:sensitive@localhost:bad", "redis://localhost:0", "rediss://localhost:65536",
			"redis://u:sensitive%zz@localhost", "redis://localhost/abc", "redis://localhost/-1", "redis://localhost/1/2",
			"redis://localhost\n", "redis://localhost\u0085", "redis://host%C2%85", "redis://u:sensitive%0a@localhost", "redis://localhost?password=sensitive",
		},
		"TRUSTED_PROXIES":         {"localhost", "127.0.0.1:80", "10.0.0.0/33", "127.0.0.1,,::1", "fe80::1%en0", "::/129"},
		"RATE_LIMIT_RPM":          {"-1", "10001", "0.5", "invalid", "999999999999"},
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
