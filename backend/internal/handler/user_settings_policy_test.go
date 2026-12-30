package handler

import (
	"github.com/gin-gonic/gin"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPersonalPromptTemplatesForbidden(t *testing.T) {
	router := gin.New()
	registerAccountDataRoutes(router.Group("/api"), nil)
	for _, method := range []string{http.MethodGet, http.MethodPatch, http.MethodDelete} {
		path := "/api/settings/prompt-templates"
		if method != http.MethodGet {
			path += "/chapter-assets"
		}
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(method, path, nil))
		if response.Code != http.StatusForbidden {
			t.Errorf("%s %s: got %d", method, path, response.Code)
		}
	}
}
