package service

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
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

func (s *Services) UpdateFriendRemark(ctx context.Context, userID, target uuid.UUID, remark string) error {
	if utf8.RuneCountInString(remark) > 64 {
		return ErrInvalid
	}
	return s.store.UpdateFriendRemark(ctx, userID, target, remark)
}

func (s *Services) RemoveFriend(ctx context.Context, userID, target uuid.UUID) error {
	return s.store.RemoveFriend(ctx, userID, target)
}

func (s *Services) BlockUser(ctx context.Context, userID, target uuid.UUID) error {
	if userID == target || target == uuid.Nil {
		return ErrInvalid
	}
	return s.store.BlockUser(ctx, userID, target)
}

func (s *Services) UnblockUser(ctx context.Context, userID, target uuid.UUID) error {
	return s.store.UnblockUser(ctx, userID, target)
}

func (s *Services) BlockedUsers(ctx context.Context, userID uuid.UUID) ([]protocol.PublicUser, error) {
	return s.store.BlockedUsers(ctx, userID)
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
	if in.Title == "" || utf8.RuneCountInString(in.Title) > 100 || !validAvatar(in.AvatarURL) || !validActors(in.Members) {
		return protocol.Conversation{}, ErrInvalid
	}
	return s.store.CreateGroup(ctx, userID, in)
}

func (s *Services) AddMembers(ctx context.Context, userID, id uuid.UUID, actors []protocol.Actor) ([]protocol.ConversationMember, error) {
	if !validActors(actors) {
		return nil, ErrInvalid
	}
	var affected []uuid.UUID
	for _, a := range actors {
		if a.ActorKind == protocol.ActorKindHuman {
			affected = append(affected, a.ActorID)
		}
	}
	c, err := s.changeConversation(ctx, id, affected, func() (protocol.Conversation, error) {
		return s.store.AddGroupMembers(ctx, id, userID, actors)
	})
	return c.Members, err
}

func (s *Services) RemoveMember(ctx context.Context, userID, id uuid.UUID, actor protocol.Actor) error {
	if !validActor(actor) {
		return ErrInvalid
	}
	var affected []uuid.UUID
	if actor.ActorKind == protocol.ActorKindHuman {
		affected = []uuid.UUID{actor.ActorID}
	}
	_, err := s.changeConversation(ctx, id, affected, func() (protocol.Conversation, error) {
		return s.store.RemoveGroupMember(ctx, id, userID, actor)
	})
	return err
}

func (s *Services) UpdateAgentPolicy(ctx context.Context, userID, id, agentID uuid.UUID, policy protocol.AgentContextPolicy) (protocol.ConversationMember, error) {
	if policy != protocol.AgentContextPolicyMentionOnly && policy != protocol.AgentContextPolicyFullChannel {
		return protocol.ConversationMember{}, ErrInvalid
	}
	c, err := s.changeConversation(ctx, id, nil, func() (protocol.Conversation, error) {
		return s.store.UpdateGroupAgentPolicy(ctx, id, userID, agentID, policy)
	})
	if err != nil {
		return protocol.ConversationMember{}, err
	}
	return store.FindMember(c, protocol.ActorKindAgent, agentID)
}

func (s *Services) PublishConversation(ctx context.Context, c protocol.Conversation) {
	publish(ctx, s.events, ConversationTopic(c.ID), protocol.ClientConversationUpdated, protocol.ConversationUpdatedPayload{Conversation: c})
}

// Serialize snapshots with sends and read cursors on this server. The store
// remains responsible for authorization and cross-process row locking.
func (s *Services) changeConversation(ctx context.Context, id uuid.UUID, affected []uuid.UUID, change func() (protocol.Conversation, error)) (protocol.Conversation, error) {
	lock := &s.Messages.dispatch[id[0]]
	lock.Lock()
	defer lock.Unlock()
	c, err := change()
	if err != nil {
		return protocol.Conversation{}, err
	}
	if s.membershipChanged != nil && len(affected) > 0 {
		s.membershipChanged(affected...)
	}
	s.PublishConversation(ctx, c)
	return c, nil
}

func (s *Services) UpdateConversation(ctx context.Context, userID, id uuid.UUID, in protocol.UpdateConversationRequest) (protocol.Conversation, error) {
	if in.Title == nil && in.Announcement == nil && in.AvatarURL == nil ||
		in.Announcement != nil && utf8.RuneCountInString(*in.Announcement) > 1000 || !validAvatar(in.AvatarURL) {
		return protocol.Conversation{}, ErrInvalid
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if title == "" || utf8.RuneCountInString(title) > 100 {
			return protocol.Conversation{}, ErrInvalid
		}
		in.Title = &title
	}
	return s.changeConversation(ctx, id, nil, func() (protocol.Conversation, error) {
		return s.store.UpdateConversation(ctx, id, userID, in)
	})
}

func (s *Services) UpdateMemberRole(ctx context.Context, userID, id, target uuid.UUID, role protocol.Role) (protocol.ConversationMember, error) {
	if role != protocol.RoleAdmin && role != protocol.RoleMember {
		return protocol.ConversationMember{}, ErrInvalid
	}
	c, err := s.changeConversation(ctx, id, nil, func() (protocol.Conversation, error) {
		return s.store.UpdateMemberRole(ctx, id, userID, target, role)
	})
	if err != nil {
		return protocol.ConversationMember{}, err
	}
	return store.FindMember(c, protocol.ActorKindHuman, target)
}

func (s *Services) TransferGroupOwner(ctx context.Context, userID, id, target uuid.UUID) (protocol.Conversation, error) {
	if target == uuid.Nil || userID == target {
		return protocol.Conversation{}, ErrInvalid
	}
	return s.changeConversation(ctx, id, nil, func() (protocol.Conversation, error) {
		return s.store.TransferGroupOwner(ctx, id, userID, target)
	})
}

func (s *Services) LeaveConversation(ctx context.Context, userID, id uuid.UUID) error {
	_, err := s.changeConversation(ctx, id, []uuid.UUID{userID}, func() (protocol.Conversation, error) {
		return s.store.LeaveConversation(ctx, id, userID)
	})
	return err
}

func (s *Services) DisbandGroup(ctx context.Context, userID, id uuid.UUID) error {
	_, err := s.changeConversation(ctx, id, nil, func() (protocol.Conversation, error) {
		return s.store.DisbandGroup(ctx, id, userID)
	})
	return err
}

func (s *Services) UpdateConversationPreferences(ctx context.Context, userID, id uuid.UUID, in protocol.UpdateConversationPreferencesRequest) (protocol.ConversationMember, error) {
	if in.IsPinned == nil && in.IsMuted == nil && in.Hide == nil {
		return protocol.ConversationMember{}, ErrInvalid
	}
	c, err := s.changeConversation(ctx, id, nil, func() (protocol.Conversation, error) {
		return s.store.UpdateConversationPreferences(ctx, id, userID, in)
	})
	if err != nil {
		return protocol.ConversationMember{}, err
	}
	return store.FindMember(c, protocol.ActorKindHuman, userID)
}
