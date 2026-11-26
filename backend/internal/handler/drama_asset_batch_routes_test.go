package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/auth"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestDramaAssetBatchRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.User{}, &model.AuthSession{}, &model.Project{}, &model.DramaProduction{}, &model.DramaEpisode{}, &model.DramaCast{}, &model.DramaJob{}); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.User{ID: "owner", Username: "owner", Email: "owner@example.invalid", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.AuthSession{ID: "owner", UserID: "owner", TokenHash: auth.HashToken("test-token"), ExpiresAt: time.Now().Add(time.Hour)},
		&model.Project{ID: "project", UserID: "owner", Name: "作品"},
		&model.DramaProduction{ProjectID: "project", UserID: "owner", GuideStep: model.DramaGuideAssets, Stage: model.DramaStageProduce, Status: model.DramaStatusPaused, Revision: 1},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := gin.New()
	registerDramaRoutes(router.Group("/api"), service.New(repository.New(db), t.TempDir()))

	for _, tc := range []struct {
		name, suffix, body string
		authenticated      bool
		want               int
	}{
		{"preview requires authentication", "/preview", `{"kind":"scene","text":"石桥"}`, false, http.StatusUnauthorized},
		{"save requires authentication", "", `{"kind":"scene","assets":[{"kind":"scene","name":"石桥"}]}`, false, http.StatusUnauthorized},
		{"preview validates kind", "/preview", `{"kind":"location","text":"石桥"}`, true, http.StatusBadRequest},
		{"save rejects another kind", "", `{"kind":"scene","expectedRevision":1,"assets":[{"kind":"prop","name":"石桥"}]}`, true, http.StatusBadRequest},
		{"save creates a matching asset", "", `{"kind":"scene","expectedRevision":1,"assets":[{"kind":"scene","name":"石桥","description":"村口的桥","visual":"石砌拱桥"}]}`, true, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/dramas/project/cast/batch"+tc.suffix, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if tc.authenticated {
				req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "owner.test-token"})
			}
			res := httptest.NewRecorder()
			router.ServeHTTP(res, req)
			if res.Code != tc.want {
				t.Fatalf("got %d, want %d: %s", res.Code, tc.want, res.Body.String())
			}
			if tc.want != http.StatusOK {
				return
			}
			var envelope struct {
				Code int `json:"code"`
				Data struct {
					Created int `json:"created"`
					Skipped int `json:"skipped"`
				} `json:"data"`
			}
			if err := json.Unmarshal(res.Body.Bytes(), &envelope); err != nil {
				t.Fatal(err)
			}
			if envelope.Code != 0 || envelope.Data.Created != 1 || envelope.Data.Skipped != 0 {
				t.Fatalf("unexpected result: %s", res.Body.String())
			}
		})
	}
	var assets []model.DramaCast
	if err := db.Find(&assets).Error; err != nil {
		t.Fatal(err)
	}
	if len(assets) != 1 || assets[0].Kind != "scene" || assets[0].Name != "石桥" || assets[0].Appearance != "石砌拱桥" {
		t.Fatalf("unexpected assets: %+v", assets)
	}
}
