// Package config parses process settings without loading files or logging secrets.
package config

import (
	"fmt"
	"net"
	"net/mail"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
)

const defaultOrigins = "http://localhost:1420,http://127.0.0.1:1420,tauri://localhost,http://tauri.localhost,https://tauri.localhost,http://localhost:1421,http://127.0.0.1:1421"

type Config struct {
	ServerAddr          string
	DatabaseURL         string
	RedisURL            string
	TrustedProxies      []netip.Prefix
	RateLimitRPM        int
	JWTSecret           string
	RefreshTokenTTL     time.Duration
	BootstrapAdminEmail string
	CORSAllowedOrigins  []string
	UploadDir           string
	MaxUploadBytes      int64
}

func Load() (Config, error) {
	cfg := Config{
		ServerAddr:          env("SERVER_ADDR", ":8080"),
		DatabaseURL:         strings.TrimSpace(os.Getenv("DATABASE_URL")),
		RedisURL:            os.Getenv("REDIS_URL"),
		JWTSecret:           os.Getenv("JWT_SECRET"),
		BootstrapAdminEmail: strings.TrimSpace(os.Getenv("BOOTSTRAP_ADMIN_EMAIL")),
	}
	host, port, err := net.SplitHostPort(cfg.ServerAddr)
	if err != nil || !validPort(port) || strings.ContainsAny(host, " /?#") {
		return Config{}, fmt.Errorf("SERVER_ADDR must be host:port with port 1–65535")
	}
	if _, err := databaseName(cfg.DatabaseURL); err != nil {
		return Config{}, fmt.Errorf("DATABASE_URL: %w", err)
	}
	if cfg.RedisURL != "" {
		if err := bus.ValidateRedisURL(cfg.RedisURL); err != nil {
			return Config{}, fmt.Errorf("REDIS_URL: %w", err)
		}
	}
	cfg.TrustedProxies, err = trustedProxies(os.Getenv("TRUSTED_PROXIES"))
	if err != nil {
		return Config{}, err
	}
	rpm, err := strconv.ParseUint(env("RATE_LIMIT_RPM", "60"), 10, 16)
	if err != nil || rpm > 10000 {
		return Config{}, fmt.Errorf("RATE_LIMIT_RPM must be a whole number from 0 to 10000")
	}
	cfg.RateLimitRPM = int(rpm)
	if len(strings.TrimSpace(cfg.JWTSecret)) < 32 {
		return Config{}, fmt.Errorf("JWT_SECRET must contain at least 32 non-padding bytes")
	}
	hours, err := strconv.ParseInt(env("REFRESH_TOKEN_TTL_HOURS", "720"), 10, 64)
	if err != nil || hours < 1 || hours > (1<<63-1)/int64(time.Hour) {
		return Config{}, fmt.Errorf("REFRESH_TOKEN_TTL_HOURS must be a positive whole number within time.Duration range")
	}
	cfg.RefreshTokenTTL = time.Duration(hours) * time.Hour
	cfg.UploadDir, err = uploadDir(os.Getenv("UPLOAD_DIR"))
	if err != nil {
		return Config{}, err
	}
	mb, err := strconv.ParseUint(env("MAX_UPLOAD_MB", "25"), 10, 8)
	if err != nil || mb < 1 || mb > 100 {
		return Config{}, fmt.Errorf("MAX_UPLOAD_MB must be a whole number from 1 to 100 MiB")
	}
	cfg.MaxUploadBytes = int64(mb) << 20
	if email := cfg.BootstrapAdminEmail; email != "" {
		parsed, err := mail.ParseAddress(email)
		if err != nil || parsed.Address != email {
			return Config{}, fmt.Errorf("BOOTSTRAP_ADMIN_EMAIL must be a single email address")
		}
	}
	for raw := range strings.SplitSeq(env("CORS_ALLOWED_ORIGINS", defaultOrigins), ",") {
		origin := strings.TrimSpace(raw)
		u, err := url.Parse(origin)
		if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" ||
			u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.ContainsAny(origin, "*#") ||
			(u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "tauri") ||
			(u.Port() != "" && !validPort(u.Port())) || strings.HasSuffix(origin, ":") {
			return Config{}, fmt.Errorf("CORS_ALLOWED_ORIGINS must contain comma-separated http, https or tauri origins without paths or wildcards")
		}
		cfg.CORSAllowedOrigins = append(cfg.CORSAllowedOrigins, origin)
	}
	return cfg, nil
}

func trustedProxies(raw string) ([]netip.Prefix, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var prefixes []netip.Prefix
	for value := range strings.SplitSeq(raw, ",") {
		value = strings.TrimSpace(value)
		prefix, err := netip.ParsePrefix(value)
		if err != nil {
			ip, err := netip.ParseAddr(value)
			if err != nil || ip.Zone() != "" {
				return nil, fmt.Errorf("TRUSTED_PROXIES must contain comma-separated IP addresses or CIDRs")
			}
			prefix = netip.PrefixFrom(ip, ip.BitLen())
		}
		if prefix.Addr().Is4In6() && prefix.Bits() >= 96 {
			prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
		}
		prefixes = append(prefixes, prefix.Masked())
	}
	return prefixes, nil
}

func uploadDir(raw string) (string, error) {
	// Check before trimming so a trailing newline or tab cannot go unnoticed.
	if strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return "", fmt.Errorf("UPLOAD_DIR must not contain control characters")
	}
	if dir := strings.TrimSpace(raw); dir != "" {
		return dir, nil
	}
	return "./.data/uploads", nil
}

// TestDatabaseURL is deliberately independent of DATABASE_URL. Parse with the
// same driver as Open so that query overrides cannot change the guarded name.
func TestDatabaseURL() (string, error) {
	dsn := env("TEST_DATABASE_URL", "postgres://nice@localhost:5432/hjm_chat_test?sslmode=disable")
	database, err := databaseName(dsn)
	if err != nil || !strings.HasSuffix(database, "_test") {
		return "", fmt.Errorf("TEST_DATABASE_URL must explicitly target a dedicated *_test PostgreSQL database")
	}
	return dsn, nil
}

func databaseName(dsn string) (string, error) {
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || len(u.Path) <= 1 {
		return "", fmt.Errorf("a PostgreSQL URL with an explicit database is required")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil || cfg.ConnConfig.Database == "" || cfg.ConnConfig.Database != strings.TrimPrefix(u.Path, "/") {
		return "", fmt.Errorf("invalid PostgreSQL connection settings")
	}
	return cfg.ConnConfig.Database, nil
}

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func validPort(s string) bool {
	n, err := strconv.ParseUint(s, 10, 16)
	return err == nil && n > 0
}
