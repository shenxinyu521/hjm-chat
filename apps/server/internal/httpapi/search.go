package httpapi

import (
	"net/http"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

func searchMessages(messages *service.MessageService) http.HandlerFunc {
	return query(func(r request, q protocol.SearchMessagesQuery) (any, error) {
		// uuid.UUID also decodes compact and URN forms outside the wire contract.
		if q.ConversationID != nil && len(r.URL.Query().Get("conversation_id")) != 36 {
			return nil, service.ErrInvalid
		}
		return messages.SearchMessages(r.Context(), r.user.ID, q)
	})
}
