package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func (s *Services) SearchUsers(ctx context.Context, userID uuid.UUID, q string) ([]protocol.PublicUser, error) {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil, ErrInvalid
	}
	return s.store.SearchUsers(ctx, userID, q)
}

func (s *Services) Friends(ctx context.Context, userID uuid.UUID) ([]protocol.PublicUser, error) {
	return s.store.Friends(ctx, userID)
}

func (s *Services) FriendRequests(ctx context.Context, userID uuid.UUID) ([]protocol.FriendRequest, error) {
	return s.store.FriendRequests(ctx, userID)
}

func (s *Services) RequestFriend(ctx context.Context, userID, to uuid.UUID) (protocol.Friendship, error) {
	if userID == to || to == uuid.Nil {
		return protocol.Friendship{}, ErrInvalid
	}
	return s.store.RequestFriend(ctx, userID, to)
}

func (s *Services) DecideFriend(ctx context.Context, userID, id uuid.UUID, status protocol.FriendshipStatus) (protocol.Friendship, error) {
	return s.store.DecideFriend(ctx, userID, id, status)
}

func (s *Services) Conversations(ctx context.Context, userID uuid.UUID) ([]protocol.Conversation, error) {
	return s.store.Conversations(ctx, userID)
}

func (s *Services) ConversationIDs(ctx context.Context, userID uuid.UUID) ([]uuid.UUID, error) {
	return s.store.ConversationIDs(ctx, userID)
}

func validActor(a protocol.Actor) bool {
	return a.ActorID != uuid.Nil && (a.ActorKind == protocol.ActorKindHuman || a.ActorKind == protocol.ActorKindAgent)
}

func validActors(actors []protocol.Actor) bool {
	if len(actors) == 0 {
		return false
	}
	for _, a := range actors {
		if !validActor(a) {
			return false
		}
	}
	return true
}

func (s *Services) Direct(ctx context.Context, userID uuid.UUID, peer protocol.Actor) (protocol.Conversation, error) {
	if !validActor(peer) {
		return protocol.Conversation{}, ErrInvalid
	}
	return s.store.Direct(ctx, userID, peer)
}

func (s *Services) CreateGroup(ctx context.Context, userID uuid.UUID, in protocol.CreateGroupRequest) (protocol.Conversation, error) {
	in.Title = strings.TrimSpace(in.Title)
	if in.Title == "" || !validActors(in.Members) {
		return protocol.Conversation{}, ErrInvalid
	}
	return s.store.CreateGroup(ctx, userID, in)
}

func (s *Services) AddMembers(ctx context.Context, userID, id uuid.UUID, actors []protocol.Actor) ([]protocol.ConversationMember, error) {
	if !validActors(actors) {
		return nil, ErrInvalid
	}
	return s.store.AddMembers(ctx, id, userID, actors)
}

func (s *Services) RemoveMember(ctx context.Context, userID, id uuid.UUID, actor protocol.Actor) error {
	if !validActor(actor) {
		return ErrInvalid
	}
	return s.store.RemoveMember(ctx, id, userID, actor)
}

func (s *Services) UpdateAgentPolicy(ctx context.Context, userID, id, agentID uuid.UUID, policy protocol.AgentContextPolicy) (protocol.ConversationMember, error) {
	if policy != protocol.AgentContextPolicyMentionOnly && policy != protocol.AgentContextPolicyFullChannel {
		return protocol.ConversationMember{}, ErrInvalid
	}
	return s.store.UpdateAgentPolicy(ctx, id, userID, agentID, policy)
}
