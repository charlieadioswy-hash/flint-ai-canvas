package app

import (
	"slices"
	"testing"

	"yingce/backend/internal/model"
)

func TestModelGroupOrderReachesGuestAndMemberCatalogs(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	user, err := s.repo.User("user")
	if err != nil {
		t.Fatal(err)
	}
	admin := &model.User{ID: "catalog-admin", Role: model.UserRoleAdmin}
	for _, want := range [][]string{{"视频 B", "图片", "视频 A"}, {"视频 A", "图片", "视频 B"}} {
		req := ModelGroupOrderRequest{Order: want}
		if _, err := s.SaveModelGroupOrder(user, req); err == nil {
			t.Fatal("member changed display order")
		}
		if _, err := s.SaveModelGroupOrder(admin, req); err != nil {
			t.Fatal(err)
		}
		saved, err := s.ModelGroupOrder(admin)
		if err != nil || !slices.Equal(saved, want) {
			t.Fatalf("admin order %v, want %v, err %v", saved, want, err)
		}
		guest, err := s.ModelCatalogForGuest()
		if err != nil {
			t.Fatal(err)
		}
		member, err := s.ModelCatalogForUser(user, nil)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(guest.DisplayGroupOrder, want) || !slices.Equal(member.DisplayGroupOrder, want) {
			t.Fatalf("guest order %v, member order %v, want %v", guest.DisplayGroupOrder, member.DisplayGroupOrder, want)
		}
	}
}
