package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

func mountIM(r chi.Router, opts RouterOptions) {
	s := opts.Services
	mountFriends(r, s)
	mountConversations(r, opts)
	mountMessages(r, s.Messages)
	r.Get("/api/v1/messages/search", searchMessages(s.Messages))
}

func mountFriends(r chi.Router, s *service.Services) {
	r.Get("/api/v1/users/search", query(func(r request, q protocol.SearchUsersQuery) (any, error) {
		users, err := s.SearchUsers(r.Context(), r.user.ID, q.Q)
		return protocol.SearchUsersResponse{Users: users}, err
	}))
	r.Get("/api/v1/friends", endpoint(http.StatusOK, func(r request) (any, error) {
		friends, err := s.Friends(r.Context(), r.user.ID)
		return protocol.ListFriendsResponse{Friends: friends}, err
	}))
	r.Get("/api/v1/friends/blocked", endpoint(http.StatusOK, func(r request) (any, error) {
		users, err := s.BlockedUsers(r.Context(), r.user.ID)
		return protocol.ListFriendsResponse{Friends: users}, err
	}))
	r.Patch("/api/v1/friends/{userId}/remark", body(http.StatusOK, func(r request, in protocol.UpdateFriendRemarkRequest) (any, error) {
		return ack(s.UpdateFriendRemark(r.Context(), r.user.ID, r.userID, in.Remark))
	}))
	r.Delete("/api/v1/friends/{userId}", endpoint(http.StatusOK, func(r request) (any, error) {
		return ack(s.RemoveFriend(r.Context(), r.user.ID, r.userID))
	}))
	r.Post("/api/v1/friends/{userId}/block", endpoint(http.StatusOK, func(r request) (any, error) {
		return ack(s.BlockUser(r.Context(), r.user.ID, r.userID))
	}))
	r.Delete("/api/v1/friends/{userId}/block", endpoint(http.StatusOK, func(r request) (any, error) {
		return ack(s.UnblockUser(r.Context(), r.user.ID, r.userID))
	}))
	r.Get("/api/v1/friends/requests", endpoint(http.StatusOK, func(r request) (any, error) {
		requests, err := s.FriendRequests(r.Context(), r.user.ID)
		return protocol.ListFriendRequestsResponse{Requests: requests}, err
	}))
	r.Post("/api/v1/friends/requests", body(http.StatusCreated, func(r request, in protocol.CreateFriendRequest) (any, error) {
		f, err := s.RequestFriend(r.Context(), r.user.ID, in.AddresseeID)
		return protocol.FriendshipResponse{Friendship: f}, err
	}))
	decide := func(status protocol.FriendshipStatus) http.HandlerFunc {
		return endpoint(http.StatusOK, func(r request) (any, error) {
			f, err := s.DecideFriend(r.Context(), r.user.ID, r.id, status)
			return protocol.FriendshipResponse{Friendship: f}, err
		})
	}
	r.Post("/api/v1/friends/requests/{id}/accept", decide(protocol.FriendshipStatusAccepted))
	r.Post("/api/v1/friends/requests/{id}/reject", decide(protocol.FriendshipStatusRejected))
}

func mountConversations(r chi.Router, opts RouterOptions) {
	s := opts.Services
	r.Get("/api/v1/conversations", endpoint(http.StatusOK, func(r request) (any, error) {
		chats, err := s.Conversations(r.Context(), r.user.ID)
		return protocol.ListConversationsResponse{Conversations: chats}, err
	}))
	conversation := func(r request, c protocol.Conversation, err error) (any, error) {
		if err != nil {
			return nil, err
		}
		var ids []uuid.UUID
		for _, m := range c.Members {
			if m.ActorKind == protocol.ActorKindHuman {
				ids = append(ids, m.ActorID)
			}
		}
		opts.ClientWS.NotifyMembershipChanged(ids...)
		if c.Kind == protocol.ConversationKindGroup {
			s.PublishConversation(r.Context(), c)
		}
		return protocol.ConversationResponse{Conversation: c}, nil
	}
	r.Post("/api/v1/conversations/dm", body(http.StatusOK, func(r request, in protocol.CreateDMRequest) (any, error) {
		c, err := s.Direct(r.Context(), r.user.ID, protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: in.UserID})
		return conversation(r, c, err)
	}))
	r.Post("/api/v1/conversations/agent-dm", body(http.StatusOK, func(r request, in protocol.CreateAgentDMRequest) (any, error) {
		c, err := s.Direct(r.Context(), r.user.ID, protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: in.AgentID})
		return conversation(r, c, err)
	}))
	r.Post("/api/v1/conversations/group", body(http.StatusCreated, func(r request, in protocol.CreateGroupRequest) (any, error) {
		c, err := s.CreateGroup(r.Context(), r.user.ID, in)
		return conversation(r, c, err)
	}))
	r.Patch("/api/v1/conversations/{id}", body(http.StatusOK, func(r request, in protocol.UpdateConversationRequest) (any, error) {
		c, err := s.UpdateConversation(r.Context(), r.user.ID, r.id, in)
		return protocol.ConversationResponse{Conversation: c}, err
	}))
	r.Patch("/api/v1/conversations/{id}/members/{userId}/role", body(http.StatusOK, func(r request, in protocol.UpdateMemberRoleRequest) (any, error) {
		m, err := s.UpdateMemberRole(r.Context(), r.user.ID, r.id, r.userID, protocol.Role(in.Role))
		return protocol.MemberResponse{Member: m}, err
	}))
	r.Post("/api/v1/conversations/{id}/transfer-owner", body(http.StatusOK, func(r request, in protocol.TransferOwnerRequest) (any, error) {
		c, err := s.TransferGroupOwner(r.Context(), r.user.ID, r.id, in.NewOwnerID)
		return protocol.ConversationResponse{Conversation: c}, err
	}))
	r.Post("/api/v1/conversations/{id}/leave", endpoint(http.StatusOK, func(r request) (any, error) {
		return ack(s.LeaveConversation(r.Context(), r.user.ID, r.id))
	}))
	r.Delete("/api/v1/conversations/{id}", endpoint(http.StatusOK, func(r request) (any, error) {
		return ack(s.DisbandGroup(r.Context(), r.user.ID, r.id))
	}))
	r.Patch("/api/v1/conversations/{id}/preferences", body(http.StatusOK, func(r request, in protocol.UpdateConversationPreferencesRequest) (any, error) {
		m, err := s.UpdateConversationPreferences(r.Context(), r.user.ID, r.id, in)
		return protocol.MemberResponse{Member: m}, err
	}))
	r.Post("/api/v1/conversations/{id}/members", body(http.StatusOK, func(r request, in protocol.AddMembersRequest) (any, error) {
		members, err := s.AddMembers(r.Context(), r.user.ID, r.id, in.Members)
		return protocol.MembersResponse{Members: members}, err
	}))
	r.Delete("/api/v1/conversations/{id}/members/{actorKind}/{actorId}", endpoint(http.StatusOK, func(r request) (any, error) {
		id, err := parseID(chi.URLParam(r.Request, "actorId"))
		if err != nil {
			return nil, err
		}
		target := protocol.Actor{ActorKind: protocol.ActorKind(chi.URLParam(r.Request, "actorKind")), ActorID: id}
		return ack(s.RemoveMember(r.Context(), r.user.ID, r.id, target))
	}))
	r.Patch("/api/v1/conversations/{id}/members/agent/{agentId}/policy", body(http.StatusOK, func(r request, in protocol.UpdateAgentPolicyRequest) (any, error) {
		agentID, err := parseID(chi.URLParam(r.Request, "agentId"))
		if err != nil {
			return nil, err
		}
		m, err := s.UpdateAgentPolicy(r.Context(), r.user.ID, r.id, agentID, in.AgentContextPolicy)
		return protocol.MemberResponse{Member: m}, err
	}))
}

func mountMessages(r chi.Router, messages *service.MessageService) {
	r.Get("/api/v1/conversations/{id}/messages", query(func(r request, q protocol.ListMessagesQuery) (any, error) {
		return messages.List(r.Context(), r.user.ID, r.id, q)
	}))
	r.Post("/api/v1/conversations/{id}/messages", body(http.StatusOK, func(r request, in protocol.SendMessageRequest) (any, error) {
		m, err := messages.Send(r.Context(), r.user.ID, protocol.MessageSendPayload{
			ConversationID: r.id, ClientMsgID: in.ClientMsgID, ReplyToMessageID: in.ReplyToMessageID, Blocks: in.Blocks, PlainText: in.PlainText,
		})
		return protocol.MessageResponse{Message: m}, err
	}))
	r.Patch("/api/v1/conversations/{id}/messages/{messageId}", body(http.StatusOK, func(r request, in protocol.EditMessageRequest) (any, error) {
		m, err := messages.EditMessage(r.Context(), r.user.ID, r.id, r.messageID, in)
		return protocol.MessageResponse{Message: m}, err
	}))
	r.Post("/api/v1/conversations/{id}/messages/{messageId}/recall", endpoint(http.StatusOK, func(r request) (any, error) {
		m, err := messages.RecallMessage(r.Context(), r.user.ID, r.id, r.messageID)
		return protocol.MessageResponse{Message: m}, err
	}))
	r.Put("/api/v1/conversations/{id}/messages/{messageId}/reactions", body(http.StatusOK, func(r request, in protocol.ToggleReactionRequest) (any, error) {
		m, err := messages.ToggleReaction(r.Context(), r.user.ID, r.id, r.messageID, in)
		return protocol.MessageResponse{Message: m}, err
	}))
}
