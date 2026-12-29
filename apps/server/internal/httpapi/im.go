package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func mountIM(r chi.Router, opts RouterOptions) {
	s := opts.Services
	r.Get("/api/v1/auth/me", endpoint(http.StatusOK, func(r request) (any, error) {
		return protocol.MeResponse{User: r.user}, nil
	}))
	r.Get("/api/v1/users/search", query(func(r request, q protocol.SearchUsersQuery) (any, error) {
		users, err := s.SearchUsers(r.Context(), r.user.ID, q.Q)
		return protocol.SearchUsersResponse{Users: users}, err
	}))
	r.Get("/api/v1/friends", endpoint(http.StatusOK, func(r request) (any, error) {
		friends, err := s.Friends(r.Context(), r.user.ID)
		return protocol.ListFriendsResponse{Friends: friends}, err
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

	r.Get("/api/v1/conversations", endpoint(http.StatusOK, func(r request) (any, error) {
		chats, err := s.Conversations(r.Context(), r.user.ID)
		return protocol.ListConversationsResponse{Conversations: chats}, err
	}))
	conversation := func(c protocol.Conversation, err error) (any, error) {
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
		return protocol.ConversationResponse{Conversation: c}, nil
	}
	r.Post("/api/v1/conversations/dm", body(http.StatusOK, func(r request, in protocol.CreateDMRequest) (any, error) {
		return conversation(s.Direct(r.Context(), r.user.ID, protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: in.UserID}))
	}))
	r.Post("/api/v1/conversations/agent-dm", body(http.StatusOK, func(r request, in protocol.CreateAgentDMRequest) (any, error) {
		return conversation(s.Direct(r.Context(), r.user.ID, protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: in.AgentID}))
	}))
	r.Post("/api/v1/conversations/group", body(http.StatusCreated, func(r request, in protocol.CreateGroupRequest) (any, error) {
		return conversation(s.CreateGroup(r.Context(), r.user.ID, in))
	}))
	r.Post("/api/v1/conversations/{id}/members", body(http.StatusOK, func(r request, in protocol.AddMembersRequest) (any, error) {
		members, err := s.AddMembers(r.Context(), r.user.ID, r.id, in.Members)
		if err != nil {
			return nil, err
		}
		var ids []uuid.UUID
		for _, a := range in.Members {
			if a.ActorKind == protocol.ActorKindHuman {
				ids = append(ids, a.ActorID)
			}
		}
		opts.ClientWS.NotifyMembershipChanged(ids...)
		return protocol.MembersResponse{Members: members}, nil
	}))
	r.Delete("/api/v1/conversations/{id}/members/{actorKind}/{actorId}", endpoint(http.StatusOK, func(r request) (any, error) {
		id, err := parseID(chi.URLParam(r.Request, "actorId"))
		if err != nil {
			return nil, err
		}
		target := protocol.Actor{ActorKind: protocol.ActorKind(chi.URLParam(r.Request, "actorKind")), ActorID: id}
		if err := s.RemoveMember(r.Context(), r.user.ID, r.id, target); err != nil {
			return nil, err
		}
		if target.ActorKind == protocol.ActorKindHuman {
			opts.ClientWS.NotifyMembershipChanged(id)
		}
		return protocol.AckResponse{Ok: true}, nil
	}))
	r.Patch("/api/v1/conversations/{id}/members/agent/{agentId}/policy", body(http.StatusOK, func(r request, in protocol.UpdateAgentPolicyRequest) (any, error) {
		agentID, err := parseID(chi.URLParam(r.Request, "agentId"))
		if err != nil {
			return nil, err
		}
		m, err := s.UpdateAgentPolicy(r.Context(), r.user.ID, r.id, agentID, in.AgentContextPolicy)
		return protocol.MemberResponse{Member: m}, err
	}))
	r.Get("/api/v1/conversations/{id}/messages", query(func(r request, q protocol.ListMessagesQuery) (any, error) {
		return s.Messages.List(r.Context(), r.user.ID, r.id, q)
	}))
	r.Post("/api/v1/conversations/{id}/messages", body(http.StatusOK, func(r request, in protocol.SendMessageRequest) (any, error) {
		m, err := s.Messages.Send(r.Context(), r.user.ID, protocol.MessageSendPayload{
			ConversationID: r.id, ClientMsgID: in.ClientMsgID, ReplyToMessageID: in.ReplyToMessageID, Blocks: in.Blocks, PlainText: in.PlainText,
		})
		return protocol.MessageResponse{Message: m}, err
	}))
}
