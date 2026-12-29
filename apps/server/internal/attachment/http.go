package attachment

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type HTTPHandler struct{ service *Service }

func NewHTTPHandler(service *Service) *HTTPHandler { return &HTTPHandler{service} }

func (h *HTTPHandler) MountRoutes(
	r chi.Router,
	requireAuth func(http.Handler) http.Handler,
	userIDFromCtx func(context.Context) (uuid.UUID, bool),
	tryAuth func(*http.Request) (uuid.UUID, bool),
) {
	r.With(requireAuth).Post(attachmentPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		userID, ok := userIDFromCtx(r.Context())
		if !ok || userID == uuid.Nil {
			writeFailure(w, r, errUnauthorized)
			return
		}
		a, err := h.upload(w, r, userID)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		if err := protocol.WriteJSON(w, http.StatusCreated, protocol.AttachmentResponse{Attachment: a}); err != nil {
			slog.WarnContext(r.Context(), "write attachment response", "error", err)
		}
	})
	r.Get(attachmentPath+"/{id}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := h.download(w, r, tryAuth); err != nil {
			writeFailure(w, r, err)
		}
	})
}

func parseID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if len(raw) != 36 || err != nil || id == uuid.Nil {
		return uuid.Nil, errInvalid
	}
	return id, nil
}

func (h *HTTPHandler) upload(w http.ResponseWriter, r *http.Request, userID uuid.UUID) (protocol.Attachment, error) {
	// File may precede kind. Bound the entire stream, then enforce the exact
	// per-kind limit once all fields are available.
	maxBody := max(h.service.maxUploadBytes, imageLimit) + (64 << 10)
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	if r.ContentLength > maxBody {
		return protocol.Attachment{}, ErrTooLarge
	}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return protocol.Attachment{}, errInvalid
	}
	// Parse by field name. ReadForm would treat filename="" as a text value
	// with an unrelated memory limit, even for a binary file.
	reader := multipart.NewReader(contextReader{r.Context(), r.Body}, params["boundary"])
	var in uploadInput
	seen := make(map[string]bool, 3)
	for {
		part, err := reader.NextRawPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return protocol.Attachment{}, multipartError(err)
		}
		name := part.FormName()
		if seen[name] {
			return protocol.Attachment{}, errInvalid
		}
		seen[name] = true
		switch name {
		case "kind", "conversation_id":
			if part.FileName() != "" {
				return protocol.Attachment{}, errInvalid
			}
			// The longest valid value is a hyphenated UUID.
			value, err := io.ReadAll(io.LimitReader(part, 37))
			if err != nil {
				return protocol.Attachment{}, multipartError(err)
			}
			if len(value) > 36 {
				return protocol.Attachment{}, errInvalid
			}
			if name == "kind" {
				in.kind = protocol.AttachmentKind(value)
			} else {
				id, err := parseID(string(value))
				if err != nil {
					return protocol.Attachment{}, err
				}
				in.conversationID = &id
			}
		case "file":
			in.filename = part.FileName()
			const memoryLimit = 512 << 10
			prefix, err := io.ReadAll(io.LimitReader(part, memoryLimit+1))
			if err != nil {
				return protocol.Attachment{}, multipartError(err)
			}
			if len(prefix) <= memoryLimit {
				in.file, in.size = bytes.NewReader(prefix), int64(len(prefix))
				continue
			}
			tmp, err := os.CreateTemp("", "hjm-attachment-*")
			if err != nil {
				return protocol.Attachment{}, fmt.Errorf("create multipart file: %w", err)
			}
			defer func() {
				if err := errors.Join(tmp.Close(), os.Remove(tmp.Name())); err != nil {
					slog.ErrorContext(r.Context(), "remove multipart file", "error", err)
				}
			}()
			in.file = tmp
			in.size, err = io.Copy(tmp, io.MultiReader(bytes.NewReader(prefix), part))
			if err != nil {
				return protocol.Attachment{}, multipartError(err)
			}
		default:
			return protocol.Attachment{}, errInvalid
		}
	}
	return h.service.upload(r.Context(), userID, in)
}

func multipartError(err error) error {
	var tooLarge *http.MaxBytesError
	var diskError *os.PathError
	switch {
	case errors.As(err, &tooLarge), errors.Is(err, multipart.ErrMessageTooLarge):
		return ErrTooLarge
	case errors.As(err, &diskError), errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return fmt.Errorf("read multipart upload: %w", err)
	default:
		return errInvalid
	}
}

func (h *HTTPHandler) download(w http.ResponseWriter, r *http.Request, tryAuth func(*http.Request) (uuid.UUID, bool)) error {
	id, err := parseID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return errForbidden
	}
	if q.Has("download") && (len(q["download"]) != 1 || (q.Get("download") != "true" && q.Get("download") != "false")) {
		return errInvalid
	}
	var signed bool
	if len(q["exp"]) == 1 && len(q["sig"]) == 1 {
		exp, err := strconv.ParseUint(q.Get("exp"), 10, 53)
		signed = err == nil && h.service.VerifySignature(id, int64(exp), q.Get("sig"), time.Now())
	}
	var userID uuid.UUID
	if !signed {
		uid, ok := tryAuth(r)
		if !ok || uid == uuid.Nil {
			if q.Has("exp") || q.Has("sig") {
				return errForbidden
			}
			return errUnauthorized
		}
		userID = uid
	}
	a, file, err := h.service.download(r.Context(), id, userID, signed)
	if err != nil {
		return err
	}
	defer closeResource(r.Context(), file)
	header := w.Header()
	header.Set("Cache-Control", "private, max-age=3600")
	header.Add("Vary", "Authorization")
	etag := `"` + a.digest + `"`
	header.Set("ETag", etag)
	header.Set("Content-Type", a.MIMEType)
	if a.Kind != protocol.AttachmentKindFile && q.Get("download") != "true" && safeRaster(a.MIMEType) {
		header.Set("Content-Disposition", "inline")
	} else {
		header.Set("Content-Disposition", `attachment; filename="`+cleanFilename(a.Filename)+`"`)
	}
	// Check validators only after authorization, including for cached responses.
	for _, line := range r.Header.Values("If-None-Match") {
		for value := range strings.SplitSeq(line, ",") {
			tag := strings.TrimSpace(value)
			if tag == "*" || strings.TrimPrefix(tag, "W/") == etag {
				w.WriteHeader(http.StatusNotModified)
				return nil
			}
		}
	}
	header.Set("Content-Length", strconv.FormatInt(a.SizeBytes, 10))
	w.WriteHeader(http.StatusOK)
	if _, err := io.CopyN(w, file, a.SizeBytes); err != nil {
		// Headers are committed. Never append a JSON error to the byte stream.
		slog.WarnContext(r.Context(), "stream attachment", "id", id, "error", err)
	}
	return nil
}

func writeFailure(w http.ResponseWriter, r *http.Request, err error) {
	w.Header().Set("Cache-Control", "no-store")
	var status int
	var code string
	var public error
	switch {
	case errors.Is(err, ErrTooLarge):
		status, code, public = http.StatusRequestEntityTooLarge, "file_too_large", ErrTooLarge
	case errors.Is(err, errUnsupportedMedia):
		status, code, public = http.StatusUnsupportedMediaType, "unsupported_media_type", errUnsupportedMedia
	case errors.Is(err, errInvalidMedia):
		status, code, public = http.StatusBadRequest, "invalid_media", errInvalidMedia
	case errors.Is(err, errInvalid):
		status, code, public = http.StatusBadRequest, "invalid_request", errInvalid
	case errors.Is(err, errUnauthorized):
		status, code, public = http.StatusUnauthorized, "unauthorized", errUnauthorized
	case errors.Is(err, errForbidden):
		status, code, public = http.StatusForbidden, "forbidden", errForbidden
	case errors.Is(err, errNotFound):
		status, code, public = http.StatusNotFound, "not_found", errNotFound
	default:
		slog.ErrorContext(r.Context(), "attachment request failed", "error", err)
		status, code, public = http.StatusInternalServerError, "internal_error", errors.New("attachment request failed")
	}
	if err := protocol.WriteError(w, status, code, public.Error(), nil); err != nil {
		slog.WarnContext(r.Context(), "write attachment error", "error", err)
	}
}
