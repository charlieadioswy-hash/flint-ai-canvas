// 管理端系统设置接口：对象存储、方舟私有素材、绘图引擎与资源/请求运行策略。

package handler

import (
	"net/http"

	"time"

	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func registerAdminSettingRoutes(r *gin.RouterGroup, svc *service.Service) {
	agentSettings := func(admin, creation bool) gin.HandlerFunc {
		return func(c *gin.Context) {
			user, err := currentUser(c, svc)
			if err != nil {
				failService(c, err)
				return
			}
			var update *service.ScreenModels
			if c.Request.Method == "PUT" {
				if err = svc.RequireAdmin(user); err != nil {
					failService(c, err)
					return
				}
				c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
				update = new(service.ScreenModels)
				if err = c.ShouldBindJSON(update); err != nil {
					fail(c, http.StatusBadRequest, err)
					return
				}
			}
			settings := svc.ScreenModelSettings
			if creation {
				settings = svc.CreationModelSettings
			}
			result, err := settings(user, admin, update)
			if err != nil {
				failService(c, err)
				return
			}
			c.Header("Cache-Control", "private, no-store")
			ok(c, result)
		}
	}
	r.GET("/creation-agent/models", agentSettings(false, true))
	r.GET("/admin/settings/creation-agent", agentSettings(true, true))
	r.PUT("/admin/settings/creation-agent", agentSettings(true, true))
	r.GET("/screen-agent/models", agentSettings(false, false))
	r.GET("/admin/settings/screen-agent", agentSettings(true, false))
	r.PUT("/admin/settings/screen-agent", agentSettings(true, false))
	for _, method := range []string{"GET", "PUT"} {
		r.Handle(method, "/admin/settings/drama-text", func(c *gin.Context) {
			user, err := currentUser(c, svc)
			if err != nil {
				failService(c, err)
				return
			}
			if err = svc.RequireAdmin(user); err != nil {
				failService(c, err)
				return
			}
			var input *service.DramaTextRoutes
			if c.Request.Method == "PUT" {
				c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
				input = new(service.DramaTextRoutes)
				if err = c.ShouldBindJSON(input); err != nil {
					fail(c, http.StatusBadRequest, err)
					return
				}
			}
			result, err := svc.AdminDramaText(user, input)
			if err != nil {
				failService(c, err)
				return
			}
			c.Header("Cache-Control", "private, no-store")
			ok(c, result)
		})
	}
	r.GET("/admin/settings/oss", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		setting, err := svc.AdminOSSSetting(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.PATCH("/admin/settings/oss", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
		var req service.OSSSettingRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		setting, err := svc.UpdateOSSSetting(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.POST("/admin/settings/oss/test", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if !enforceRateLimit(c, "admin-storage-test:"+user.ID, 6, time.Minute) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
		var req service.OSSSettingRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := svc.TestAdminOSSSetting(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.GET("/admin/settings/ark-private-assets", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		setting, err := svc.AdminArkPrivateAssetSetting(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.GET("/admin/settings/ark-private-assets/project-asset-count", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		count, err := svc.AdminArkProjectAssetCount(c.Request.Context(), user)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, count)
	})
	r.GET("/admin/settings/ark-private-assets/default-group/assets", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		query := service.ArkDefaultGroupAssetsQuery{Page: page, PageSize: pageSize}
		switch c.Query("pagination") {
		case "":
			if c.Query("nextToken") != "" {
				failService(c, service.BadAuthRequest("nextToken 仅用于游标分页"))
				return
			}
		case "cursor":
			if _, present := c.GetQuery("page"); present {
				failService(c, service.BadAuthRequest("游标分页无需传入 page"))
				return
			}
			query.Cursor, query.NextToken = true, c.Query("nextToken")
		default:
			failService(c, service.BadAuthRequest("pagination 参数无效"))
			return
		}
		assets, err := svc.AdminArkDefaultGroupAssets(c.Request.Context(), user, query)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, assets)
	})
	r.POST("/admin/settings/ark-private-assets/default-group/assets/batch-delete", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10)
		var req service.ArkDefaultGroupDeleteRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := svc.AdminDeleteArkDefaultGroupAssets(c.Request.Context(), user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.PATCH("/admin/settings/ark-private-assets", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.ArkPrivateAssetSettingRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		setting, err := svc.UpdateArkPrivateAssetSetting(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.GET("/admin/settings/drawing-engine", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		setting, err := svc.AdminDrawingEngineSetting(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.PATCH("/admin/settings/drawing-engine", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.DrawingEngineSetting
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		setting, err := svc.UpdateDrawingEngineSetting(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.GET("/admin/settings/runtime-policy", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		setting, err := svc.AdminRuntimePolicySetting(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.GET("/admin/settings/runtime-policy/self-use", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		setting, err := svc.AdminSelfUseRuntimePolicy(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.PUT("/admin/settings/runtime-policy", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
		var req service.RuntimePolicySetting
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		setting, err := svc.UpdateRuntimePolicySetting(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
	r.DELETE("/admin/settings/runtime-policy", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		setting, err := svc.ResetRuntimePolicySetting(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"setting": setting})
	})
}
