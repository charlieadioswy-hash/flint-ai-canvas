package builtin

import "embed"

// FS contains the built-in skill packages shipped with the backend.
//
// The Markdown packages live outside internal Go packages so they are easy to
// review and maintain as product content while remaining embedded in binaries.
//
//go:embed all:影策短剧制作工作流 all:curated
var FS embed.FS

// Screen3DFS supplies the irregular display prompt without adding a catalog entry.
//
//go:embed naked-eye-3d-design/SKILL.md naked-eye-3d-design/references/*.md
var Screen3DFS embed.FS
