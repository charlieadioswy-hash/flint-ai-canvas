# Kling 4.5 Preview 官方视频 接口字段

## 协议身份

- 插件 ID：`kling-v45-official`。
- Provider ID：`kling-v45-official`。
- 能力：`video`。
- 默认 Base URL：``。
- 鉴权驱动：`bearer`。
- 创建：`POST /text-to-video/kling-4.5-preview`。
- 查询：`GET /tasks`。

## 配置字段

| 字段 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `apiKey` | secret | 是 | API Key |

## 统一字段映射

| 统一字段 | 类型 | 必填 | 上游映射 | 说明 |
| --- | --- | --- | --- | --- |
| `model` | string | 是 | `URL path` | kling-4.5-preview |
| `prompt` | string | 是 | `prompt / contents[].text` | 导演模式。 |
| `images` | media[] | 否 | `contents` | 首帧、可选尾帧。 |
| `duration` | integer | 否 | `settings.duration` | 3–45 秒。 |
| `resolution` | string | 否 | `settings.resolution` | 480p / 1080p。 |
| `aspectRatio` | string | 否 | `settings.aspect_ratio` | 仅文生。 |
| `watermark` | boolean | 否 | `options.watermark_info.enabled` | 水印。 |

## 上游请求模板逐字段清单

下表由插件请求模板生成，覆盖 body、query、headers 和 multipart 文件声明中的每个字段。

| 上游位置 | 值或转换表达式 |
| --- | --- |
| `create.method` | `"POST"` |
| `create.path` | `"/text-to-video/kling-4.5-preview"` |
| `create.originPath` | `true` |
| `create.contentType` | `"application/json"` |
| `create.pathTemplate` | `{"$if":{"condition":{"$gt":[{"$len":{"$sortByOrder":{"$ref":"request.images"}}},0]},"then":"/image-to-video/kling-4.5-preview","else":"/text-to-video/kling-4.5-preview"}}` |
| `create.body.prompt` | `{"$if":{"condition":{"$not":{"$gt":[{"$len":{"$sortByOrder":{"$ref":"request.images"}}},0]}},"then":{"$ref":"request.prompt"},"else":null}}` |
| `create.body.contents` | `{"$if":{"condition":{"$gt":[{"$len":{"$sortByOrder":{"$ref":"request.images"}}},0]},"then":{"$concatArrays":[[{"type":"prompt","text":{"$ref":"request.prompt"}}],{"$filter":{"from":{"$ref":"bindings.frames"},"as":"part","where":{"$eq":[{"$ref":"part.type"},"first_frame"]}}},{"$filter":{"from":{"$ref":"bindings.frames"},"as":"part","where":{"$eq":[{"$ref":"part.type"},"last_frame"]}}}]},"else":null}}` |
| `create.body.settings` | `{"$omitEmpty":{"duration":{"$coalesce":[{"$ref":"request.output.duration"},5]},"resolution":{"$coalesce":[{"$ref":"request.output.resolution"},"480p"]},"aspect_ratio":{"$if":{"condition":{"$not":{"$gt":[{"$len":{"$sortByOrder":{"$ref":"request.images"}}},0]}},"then":{"$ref":"request.output.aspectRatio"},"else":null}},"prompt_mode":"director"}}` |
| `create.body.options.watermark_info.enabled` | `{"$coalesce":[{"$ref":"request.output.watermark"},false]}` |
| `poll.method` | `"GET"` |
| `poll.path` | `"/tasks"` |
| `poll.originPath` | `true` |
| `poll.query.task_ids` | `{"$ref":"taskId"}` |

## Provider 扩展键

- 无额外扩展键。

动态模型或工作流允许使用文档声明的完整 `parameters/input/extra_body` 对象；该对象是协议本身的开放 schema，不会被宿主裁剪。

## 响应映射逐字段清单

| 映射位置 | 上游路径或转换表达式 |
| --- | --- |
| `response.taskId` | `{"$first":{"$map":{"from":[{"$coalesce":[{"$if":{"condition":{"$ref":"taskId"},"then":{"$first":{"$filter":{"from":{"$ref":"response.data"},"as":"entry","where":{"$eq":[{"$ref":"entry.id"},{"$ref":"taskId"}]}}}},"else":{"$ref":"response.data"}}},{"missing":true}]}],"as":"task","in":{"$ref":"task.id"}}}}` |
| `response.status` | `{"$first":{"$map":{"from":[{"$coalesce":[{"$if":{"condition":{"$ref":"taskId"},"then":{"$first":{"$filter":{"from":{"$ref":"response.data"},"as":"entry","where":{"$eq":[{"$ref":"entry.id"},{"$ref":"taskId"}]}}}},"else":{"$ref":"response.data"}}},{"missing":true}]}],"as":"task","in":{"$if":{"condition":{"$and":[{"$eq":[{"$ref":"response.code"},0]},{"$eq":[{"$ref":"task.id"},{"$toString":{"$ref":"task.id"}}]},{"$gt":[{"$len":{"$trim":{"$ref":"task.id"}}},0]},{"$in":[{"$ref":"task.status"},["submitted","processing","succeeded","failed"]]},{"$or":[{"$ne":[{"$ref":"task.status"},"succeeded"]},{"$gt":[{"$len":{"$filter":{"from":{"$ref":"task.outputs"},"as":"output","where":{"$and":[{"$eq":[{"$ref":"output.type"},"video"]},{"$publicHttpsUrl":{"$if":{"condition":{"$ref":"request.output.watermark"},"then":{"$ref":"output.watermark_url"},"else":{"$ref":"output.url"}}}}]}}}},0]}]}]},"then":{"$if":{"condition":{"$eq":[{"$ref":"task.status"},"submitted"]},"then":"pending","else":{"$ref":"task.status"}}},"else":"failed"}}}}}` |
| `response.message` | `{"$first":{"$map":{"from":[{"$coalesce":[{"$if":{"condition":{"$ref":"taskId"},"then":{"$first":{"$filter":{"from":{"$ref":"response.data"},"as":"entry","where":{"$eq":[{"$ref":"entry.id"},{"$ref":"taskId"}]}}}},"else":{"$ref":"response.data"}}},{"missing":true}]}],"as":"task","in":{"$coalesce":[{"$ref":"task.message"},{"$ref":"response.message"},"可灵 4.5 任务异常"]}}}}` |
| `response.videos` | `{"$first":{"$map":{"from":[{"$coalesce":[{"$if":{"condition":{"$ref":"taskId"},"then":{"$first":{"$filter":{"from":{"$ref":"response.data"},"as":"entry","where":{"$eq":[{"$ref":"entry.id"},{"$ref":"taskId"}]}}}},"else":{"$ref":"response.data"}}},{"missing":true}]}],"as":"task","in":{"$if":{"condition":{"$and":[{"$and":[{"$eq":[{"$ref":"response.code"},0]},{"$eq":[{"$ref":"task.id"},{"$toString":{"$ref":"task.id"}}]},{"$gt":[{"$len":{"$trim":{"$ref":"task.id"}}},0]},{"$in":[{"$ref":"task.status"},["submitted","processing","succeeded","failed"]]},{"$or":[{"$ne":[{"$ref":"task.status"},"succeeded"]},{"$gt":[{"$len":{"$filter":{"from":{"$ref":"task.outputs"},"as":"output","where":{"$and":[{"$eq":[{"$ref":"output.type"},"video"]},{"$publicHttpsUrl":{"$if":{"condition":{"$ref":"request.output.watermark"},"then":{"$ref":"output.watermark_url"},"else":{"$ref":"output.url"}}}}]}}}},0]}]}]},{"$eq":[{"$ref":"task.status"},"succeeded"]}]},"then":{"$map":{"from":{"$filter":{"from":{"$ref":"task.outputs"},"as":"output","where":{"$and":[{"$eq":[{"$ref":"output.type"},"video"]},{"$publicHttpsUrl":{"$if":{"condition":{"$ref":"request.output.watermark"},"then":{"$ref":"output.watermark_url"},"else":{"$ref":"output.url"}}}}]}}},"as":"output","in":{"url":{"$if":{"condition":{"$ref":"request.output.watermark"},"then":{"$ref":"output.watermark_url"},"else":{"$ref":"output.url"}}},"id":{"$ref":"output.id"}}}},"else":null}}}}}` |
| `response.usage` | `{"$first":{"$map":{"from":[{"$coalesce":[{"$if":{"condition":{"$ref":"taskId"},"then":{"$first":{"$filter":{"from":{"$ref":"response.data"},"as":"entry","where":{"$eq":[{"$ref":"entry.id"},{"$ref":"taskId"}]}}}},"else":{"$ref":"response.data"}}},{"missing":true}]}],"as":"task","in":{"$ref":"task.usage"}}}}` |
| `response.errorPaths[0]` | `"code"` |
| `response.resultEphemeral` | `true` |

## 响应与错误

插件把上游 task/status/text/media/usage 映射为统一结果。临时媒体 URL 标记为 ephemeral，由宿主立即下载持久化。HTTP 错误、业务 code 和 error object 保持失败语义，不包装成成功。

## 兼容边界

https://klingai.com/document-api/api/video/4-5-preview/text-to-video · 通过 data.id 查询 /tasks，输出视频 ID 与任务 ID 不可混用。

<!-- YINGCE_MANIFEST_CONTRACT_START -->
## Manifest 完整接口定义

以下 JSON 与插件包内实际 `manifest.json` 逐字段一致，覆盖插件身份、权限、配置、鉴权、参数、校验、创建、Agent、查询、取消、结果下载、响应和 Agent 响应映射。`documentation` 字段的值就是当前完整文档；为避免文档在自身内部无限递归，JSON 中仅用等义占位文本表示正文。

```json
{
  "apiVersion": "yingce.plugin/v2",
  "id": "kling-v45-official",
  "name": "Kling 4.5 Preview 官方视频",
  "version": "1.0.1",
  "author": "FLINTWALK / 影策",
  "description": "Kling 4.5 Preview 官方视频 独立请求协议插件。",
  "documentation": "<当前插件的完整 documentation，由 README.md 与 docs/interface.md 拼接而成；为避免 JSON 递归，此处不重复展开正文。>",
  "permissions": [
    "generation.run",
    "media.read"
  ],
  "configuration": {
    "fields": [
      {
        "name": "apiKey",
        "type": "secret",
        "label": "API Key",
        "required": true
      }
    ]
  },
  "contributes": {
    "providers": [
      {
        "id": "kling-v45-official",
        "label": "Kling 4.5 Preview 官方视频",
        "capabilities": [
          "video"
        ],
        "scopes": [
          "admin.system-channel",
          "user.custom-channel",
          "canvas",
          "creation",
          "agent"
        ],
        "baseUrl": "",
        "requiresPublicMediaUrls": true,
        "detachedPolling": true,
        "auth": {
          "type": "bearer",
          "field": "apiKey"
        },
        "videoModes": {
          "kling-4.5-preview": {
            "text_to_video": {
              "maxImages": 0,
              "inputRoles": [],
              "ratios": [
                "16:9",
                "9:16",
                "21:9",
                "4:3",
                "3:4",
                "1:1",
                "adaptive"
              ]
            },
            "image_to_video": {
              "maxImages": 2,
              "inputRoles": [
                "first_frame",
                "last_frame"
              ],
              "ratios": []
            }
          }
        },
        "videoOutputs": {
          "kling-4.5-preview": {
            "resolutions": [
              "480p",
              "1080p"
            ],
            "minSeconds": 3,
            "maxSeconds": 45,
            "generateAudio": false
          }
        },
        "parameters": [
          {
            "name": "model",
            "type": "string",
            "required": true,
            "mapping": "URL path",
            "description": "kling-4.5-preview"
          },
          {
            "name": "prompt",
            "type": "string",
            "required": true,
            "mapping": "prompt / contents[].text",
            "description": "导演模式。"
          },
          {
            "name": "images",
            "type": "media[]",
            "required": false,
            "mapping": "contents",
            "description": "首帧、可选尾帧。"
          },
          {
            "name": "duration",
            "type": "integer",
            "required": false,
            "mapping": "settings.duration",
            "description": "3–45 秒。"
          },
          {
            "name": "resolution",
            "type": "string",
            "required": false,
            "mapping": "settings.resolution",
            "description": "480p / 1080p。"
          },
          {
            "name": "aspectRatio",
            "type": "string",
            "required": false,
            "mapping": "settings.aspect_ratio",
            "description": "仅文生。"
          },
          {
            "name": "watermark",
            "type": "boolean",
            "required": false,
            "mapping": "options.watermark_info.enabled",
            "description": "水印。"
          }
        ],
        "requestBindings": [
          {
            "name": "operation",
            "value": {
              "$if": {
                "condition": {
                  "$gt": [
                    {
                      "$len": {
                        "$sortByOrder": {
                          "$ref": "request.images"
                        }
                      }
                    },
                    0
                  ]
                },
                "then": "image_to_video",
                "else": "text_to_video"
              }
            }
          },
          {
            "name": "frames",
            "value": {
              "$map": {
                "from": {
                  "$sortByOrder": {
                    "$ref": "request.images"
                  }
                },
                "as": "media",
                "in": {
                  "type": {
                    "$if": {
                      "condition": {
                        "$in": [
                          {
                            "$ref": "media.role"
                          },
                          [
                            "",
                            "reference",
                            "reference_image"
                          ]
                        ]
                      },
                      "then": {
                        "$if": {
                          "condition": {
                            "$eq": [
                              {
                                "$ref": "mediaIndex"
                              },
                              0
                            ]
                          },
                          "then": "first_frame",
                          "else": "last_frame"
                        }
                      },
                      "else": {
                        "$ref": "media.role"
                      }
                    }
                  },
                  "url": {
                    "$ref": "media.url"
                  },
                  "id": {
                    "$concat": [
                      "Image",
                      {
                        "$add": [
                          {
                            "$ref": "mediaIndex"
                          },
                          1
                        ]
                      }
                    ]
                  }
                }
              }
            }
          }
        ],
        "validations": [
          {
            "assert": {
              "$eq": [
                {
                  "$ref": "request.model"
                },
                "kling-4.5-preview"
              ]
            },
            "message": "可灵 4.5 · 仅支持 kling-4.5-preview。"
          },
          {
            "assert": {
              "$and": [
                {
                  "$gt": [
                    {
                      "$len": {
                        "$trim": {
                          "$ref": "request.prompt"
                        }
                      }
                    },
                    0
                  ]
                },
                {
                  "$lte": [
                    {
                      "$add": [
                        {
                          "$multiply": [
                            11,
                            {
                              "$len": {
                                "$ref": "request.prompt"
                              }
                            }
                          ]
                        },
                        {
                          "$multiply": [
                            15,
                            {
                              "$countMatches": [
                                {
                                  "$ref": "request.prompt"
                                },
                                "[^\\x00-\\x7f]"
                              ]
                            }
                          ]
                        }
                      ]
                    },
                    572000
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 提示词必填，英文最多 52000 字符，非英文最多 22000 字符，混合输入按比例折算。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$ref": "request.operation"
                    },
                    null
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "request.operation"
                    },
                    ""
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "request.operation"
                    },
                    {
                      "$if": {
                        "condition": {
                          "$gt": [
                            {
                              "$len": {
                                "$sortByOrder": {
                                  "$ref": "request.images"
                                }
                              }
                            },
                            0
                          ]
                        },
                        "then": "image_to_video",
                        "else": "text_to_video"
                      }
                    }
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 请核对文生视频或图生视频与素材是否匹配。"
          },
          {
            "assert": {
              "$and": [
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "request.videos"
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "request.audios"
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "request.inputs"
                      }
                    },
                    {
                      "$len": {
                        "$sortByOrder": {
                          "$ref": "request.images"
                        }
                      }
                    }
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 只支持文本及首尾帧图片。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$ref": "request.output.count"
                    },
                    null
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "request.output.count"
                    },
                    1
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 每次只生成一个视频。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$ref": "request.output.duration"
                    },
                    null
                  ]
                },
                {
                  "$and": [
                    {
                      "$gte": [
                        {
                          "$ref": "request.output.duration"
                        },
                        3
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$ref": "request.output.duration"
                        },
                        45
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 时长须为 3–45 秒。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$ref": "request.output.resolution"
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "request.output.resolution"
                    },
                    [
                      "480p",
                      "1080p"
                    ]
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 只支持 480p 或 1080p。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$gt": [
                    {
                      "$len": {
                        "$sortByOrder": {
                          "$ref": "request.images"
                        }
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "request.output.aspectRatio"
                    },
                    null
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "request.output.aspectRatio"
                    },
                    ""
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "request.output.aspectRatio"
                    },
                    [
                      "16:9",
                      "9:16",
                      "21:9",
                      "4:3",
                      "3:4",
                      "1:1",
                      "adaptive"
                    ]
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 不支持此画面比例。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$len": {
                        "$sortByOrder": {
                          "$ref": "request.images"
                        }
                      }
                    },
                    0
                  ]
                },
                {
                  "$and": [
                    {
                      "$eq": [
                        {
                          "$len": {
                            "$filter": {
                              "from": {
                                "$ref": "bindings.frames"
                              },
                              "as": "part",
                              "where": {
                                "$eq": [
                                  {
                                    "$ref": "part.type"
                                  },
                                  "first_frame"
                                ]
                              }
                            }
                          }
                        },
                        1
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$len": {
                            "$filter": {
                              "from": {
                                "$ref": "bindings.frames"
                              },
                              "as": "part",
                              "where": {
                                "$eq": [
                                  {
                                    "$ref": "part.type"
                                  },
                                  "last_frame"
                                ]
                              }
                            }
                          }
                        },
                        1
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$add": [
                            {
                              "$len": {
                                "$filter": {
                                  "from": {
                                    "$ref": "bindings.frames"
                                  },
                                  "as": "part",
                                  "where": {
                                    "$eq": [
                                      {
                                        "$ref": "part.type"
                                      },
                                      "first_frame"
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$len": {
                                "$filter": {
                                  "from": {
                                    "$ref": "bindings.frames"
                                  },
                                  "as": "part",
                                  "where": {
                                    "$eq": [
                                      {
                                        "$ref": "part.type"
                                      },
                                      "last_frame"
                                    ]
                                  }
                                }
                              }
                            }
                          ]
                        },
                        {
                          "$len": {
                            "$sortByOrder": {
                              "$ref": "request.images"
                            }
                          }
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "可灵 4.5 · 需要一张首帧，可选一张尾帧。"
          },
          {
            "assert": {
              "$eq": [
                {
                  "$len": {
                    "$filter": {
                      "from": {
                        "$sortByOrder": {
                          "$ref": "request.images"
                        }
                      },
                      "as": "media",
                      "where": {
                        "$and": [
                          {
                            "$publicHttpsUrl": {
                              "$ref": "media.url"
                            }
                          },
                          {
                            "$in": [
                              {
                                "$ref": "media.mimeType"
                              },
                              [
                                "image/jpeg",
                                "image/png"
                              ]
                            ]
                          },
                          {
                            "$gte": [
                              {
                                "$ref": "media.metadata.width"
                              },
                              300
                            ]
                          },
                          {
                            "$gte": [
                              {
                                "$ref": "media.metadata.height"
                              },
                              300
                            ]
                          },
                          {
                            "$lte": [
                              {
                                "$multiply": [
                                  2,
                                  {
                                    "$ref": "media.metadata.width"
                                  }
                                ]
                              },
                              {
                                "$multiply": [
                                  5,
                                  {
                                    "$ref": "media.metadata.height"
                                  }
                                ]
                              }
                            ]
                          },
                          {
                            "$lte": [
                              {
                                "$multiply": [
                                  2,
                                  {
                                    "$ref": "media.metadata.height"
                                  }
                                ]
                              },
                              {
                                "$multiply": [
                                  5,
                                  {
                                    "$ref": "media.metadata.width"
                                  }
                                ]
                              }
                            ]
                          },
                          {
                            "$gt": [
                              {
                                "$ref": "media.metadata.bytes"
                              },
                              0
                            ]
                          },
                          {
                            "$lte": [
                              {
                                "$ref": "media.metadata.bytes"
                              },
                              30000000
                            ]
                          }
                        ]
                      }
                    }
                  }
                },
                {
                  "$len": {
                    "$sortByOrder": {
                      "$ref": "request.images"
                    }
                  }
                }
              ]
            },
            "message": "可灵 4.5 · 请使用 HTTPS 的 JPG/PNG 图片，最大 30 MB，短边至少 300px，宽高比 2:5 至 5:2。"
          }
        ],
        "create": {
          "method": "POST",
          "path": "/text-to-video/kling-4.5-preview",
          "originPath": true,
          "contentType": "application/json",
          "pathTemplate": {
            "$if": {
              "condition": {
                "$gt": [
                  {
                    "$len": {
                      "$sortByOrder": {
                        "$ref": "request.images"
                      }
                    }
                  },
                  0
                ]
              },
              "then": "/image-to-video/kling-4.5-preview",
              "else": "/text-to-video/kling-4.5-preview"
            }
          },
          "body": {
            "prompt": {
              "$if": {
                "condition": {
                  "$not": {
                    "$gt": [
                      {
                        "$len": {
                          "$sortByOrder": {
                            "$ref": "request.images"
                          }
                        }
                      },
                      0
                    ]
                  }
                },
                "then": {
                  "$ref": "request.prompt"
                },
                "else": null
              }
            },
            "contents": {
              "$if": {
                "condition": {
                  "$gt": [
                    {
                      "$len": {
                        "$sortByOrder": {
                          "$ref": "request.images"
                        }
                      }
                    },
                    0
                  ]
                },
                "then": {
                  "$concatArrays": [
                    [
                      {
                        "type": "prompt",
                        "text": {
                          "$ref": "request.prompt"
                        }
                      }
                    ],
                    {
                      "$filter": {
                        "from": {
                          "$ref": "bindings.frames"
                        },
                        "as": "part",
                        "where": {
                          "$eq": [
                            {
                              "$ref": "part.type"
                            },
                            "first_frame"
                          ]
                        }
                      }
                    },
                    {
                      "$filter": {
                        "from": {
                          "$ref": "bindings.frames"
                        },
                        "as": "part",
                        "where": {
                          "$eq": [
                            {
                              "$ref": "part.type"
                            },
                            "last_frame"
                          ]
                        }
                      }
                    }
                  ]
                },
                "else": null
              }
            },
            "settings": {
              "$omitEmpty": {
                "duration": {
                  "$coalesce": [
                    {
                      "$ref": "request.output.duration"
                    },
                    5
                  ]
                },
                "resolution": {
                  "$coalesce": [
                    {
                      "$ref": "request.output.resolution"
                    },
                    "480p"
                  ]
                },
                "aspect_ratio": {
                  "$if": {
                    "condition": {
                      "$not": {
                        "$gt": [
                          {
                            "$len": {
                              "$sortByOrder": {
                                "$ref": "request.images"
                              }
                            }
                          },
                          0
                        ]
                      }
                    },
                    "then": {
                      "$ref": "request.output.aspectRatio"
                    },
                    "else": null
                  }
                },
                "prompt_mode": "director"
              }
            },
            "options": {
              "watermark_info": {
                "enabled": {
                  "$coalesce": [
                    {
                      "$ref": "request.output.watermark"
                    },
                    false
                  ]
                }
              }
            }
          }
        },
        "poll": {
          "method": "GET",
          "path": "/tasks",
          "originPath": true,
          "query": {
            "task_ids": {
              "$ref": "taskId"
            }
          }
        },
        "response": {
          "taskId": {
            "$first": {
              "$map": {
                "from": [
                  {
                    "$coalesce": [
                      {
                        "$if": {
                          "condition": {
                            "$ref": "taskId"
                          },
                          "then": {
                            "$first": {
                              "$filter": {
                                "from": {
                                  "$ref": "response.data"
                                },
                                "as": "entry",
                                "where": {
                                  "$eq": [
                                    {
                                      "$ref": "entry.id"
                                    },
                                    {
                                      "$ref": "taskId"
                                    }
                                  ]
                                }
                              }
                            }
                          },
                          "else": {
                            "$ref": "response.data"
                          }
                        }
                      },
                      {
                        "missing": true
                      }
                    ]
                  }
                ],
                "as": "task",
                "in": {
                  "$ref": "task.id"
                }
              }
            }
          },
          "status": {
            "$first": {
              "$map": {
                "from": [
                  {
                    "$coalesce": [
                      {
                        "$if": {
                          "condition": {
                            "$ref": "taskId"
                          },
                          "then": {
                            "$first": {
                              "$filter": {
                                "from": {
                                  "$ref": "response.data"
                                },
                                "as": "entry",
                                "where": {
                                  "$eq": [
                                    {
                                      "$ref": "entry.id"
                                    },
                                    {
                                      "$ref": "taskId"
                                    }
                                  ]
                                }
                              }
                            }
                          },
                          "else": {
                            "$ref": "response.data"
                          }
                        }
                      },
                      {
                        "missing": true
                      }
                    ]
                  }
                ],
                "as": "task",
                "in": {
                  "$if": {
                    "condition": {
                      "$and": [
                        {
                          "$eq": [
                            {
                              "$ref": "response.code"
                            },
                            0
                          ]
                        },
                        {
                          "$eq": [
                            {
                              "$ref": "task.id"
                            },
                            {
                              "$toString": {
                                "$ref": "task.id"
                              }
                            }
                          ]
                        },
                        {
                          "$gt": [
                            {
                              "$len": {
                                "$trim": {
                                  "$ref": "task.id"
                                }
                              }
                            },
                            0
                          ]
                        },
                        {
                          "$in": [
                            {
                              "$ref": "task.status"
                            },
                            [
                              "submitted",
                              "processing",
                              "succeeded",
                              "failed"
                            ]
                          ]
                        },
                        {
                          "$or": [
                            {
                              "$ne": [
                                {
                                  "$ref": "task.status"
                                },
                                "succeeded"
                              ]
                            },
                            {
                              "$gt": [
                                {
                                  "$len": {
                                    "$filter": {
                                      "from": {
                                        "$ref": "task.outputs"
                                      },
                                      "as": "output",
                                      "where": {
                                        "$and": [
                                          {
                                            "$eq": [
                                              {
                                                "$ref": "output.type"
                                              },
                                              "video"
                                            ]
                                          },
                                          {
                                            "$publicHttpsUrl": {
                                              "$if": {
                                                "condition": {
                                                  "$ref": "request.output.watermark"
                                                },
                                                "then": {
                                                  "$ref": "output.watermark_url"
                                                },
                                                "else": {
                                                  "$ref": "output.url"
                                                }
                                              }
                                            }
                                          }
                                        ]
                                      }
                                    }
                                  }
                                },
                                0
                              ]
                            }
                          ]
                        }
                      ]
                    },
                    "then": {
                      "$if": {
                        "condition": {
                          "$eq": [
                            {
                              "$ref": "task.status"
                            },
                            "submitted"
                          ]
                        },
                        "then": "pending",
                        "else": {
                          "$ref": "task.status"
                        }
                      }
                    },
                    "else": "failed"
                  }
                }
              }
            }
          },
          "message": {
            "$first": {
              "$map": {
                "from": [
                  {
                    "$coalesce": [
                      {
                        "$if": {
                          "condition": {
                            "$ref": "taskId"
                          },
                          "then": {
                            "$first": {
                              "$filter": {
                                "from": {
                                  "$ref": "response.data"
                                },
                                "as": "entry",
                                "where": {
                                  "$eq": [
                                    {
                                      "$ref": "entry.id"
                                    },
                                    {
                                      "$ref": "taskId"
                                    }
                                  ]
                                }
                              }
                            }
                          },
                          "else": {
                            "$ref": "response.data"
                          }
                        }
                      },
                      {
                        "missing": true
                      }
                    ]
                  }
                ],
                "as": "task",
                "in": {
                  "$coalesce": [
                    {
                      "$ref": "task.message"
                    },
                    {
                      "$ref": "response.message"
                    },
                    "可灵 4.5 任务异常"
                  ]
                }
              }
            }
          },
          "videos": {
            "$first": {
              "$map": {
                "from": [
                  {
                    "$coalesce": [
                      {
                        "$if": {
                          "condition": {
                            "$ref": "taskId"
                          },
                          "then": {
                            "$first": {
                              "$filter": {
                                "from": {
                                  "$ref": "response.data"
                                },
                                "as": "entry",
                                "where": {
                                  "$eq": [
                                    {
                                      "$ref": "entry.id"
                                    },
                                    {
                                      "$ref": "taskId"
                                    }
                                  ]
                                }
                              }
                            }
                          },
                          "else": {
                            "$ref": "response.data"
                          }
                        }
                      },
                      {
                        "missing": true
                      }
                    ]
                  }
                ],
                "as": "task",
                "in": {
                  "$if": {
                    "condition": {
                      "$and": [
                        {
                          "$and": [
                            {
                              "$eq": [
                                {
                                  "$ref": "response.code"
                                },
                                0
                              ]
                            },
                            {
                              "$eq": [
                                {
                                  "$ref": "task.id"
                                },
                                {
                                  "$toString": {
                                    "$ref": "task.id"
                                  }
                                }
                              ]
                            },
                            {
                              "$gt": [
                                {
                                  "$len": {
                                    "$trim": {
                                      "$ref": "task.id"
                                    }
                                  }
                                },
                                0
                              ]
                            },
                            {
                              "$in": [
                                {
                                  "$ref": "task.status"
                                },
                                [
                                  "submitted",
                                  "processing",
                                  "succeeded",
                                  "failed"
                                ]
                              ]
                            },
                            {
                              "$or": [
                                {
                                  "$ne": [
                                    {
                                      "$ref": "task.status"
                                    },
                                    "succeeded"
                                  ]
                                },
                                {
                                  "$gt": [
                                    {
                                      "$len": {
                                        "$filter": {
                                          "from": {
                                            "$ref": "task.outputs"
                                          },
                                          "as": "output",
                                          "where": {
                                            "$and": [
                                              {
                                                "$eq": [
                                                  {
                                                    "$ref": "output.type"
                                                  },
                                                  "video"
                                                ]
                                              },
                                              {
                                                "$publicHttpsUrl": {
                                                  "$if": {
                                                    "condition": {
                                                      "$ref": "request.output.watermark"
                                                    },
                                                    "then": {
                                                      "$ref": "output.watermark_url"
                                                    },
                                                    "else": {
                                                      "$ref": "output.url"
                                                    }
                                                  }
                                                }
                                              }
                                            ]
                                          }
                                        }
                                      }
                                    },
                                    0
                                  ]
                                }
                              ]
                            }
                          ]
                        },
                        {
                          "$eq": [
                            {
                              "$ref": "task.status"
                            },
                            "succeeded"
                          ]
                        }
                      ]
                    },
                    "then": {
                      "$map": {
                        "from": {
                          "$filter": {
                            "from": {
                              "$ref": "task.outputs"
                            },
                            "as": "output",
                            "where": {
                              "$and": [
                                {
                                  "$eq": [
                                    {
                                      "$ref": "output.type"
                                    },
                                    "video"
                                  ]
                                },
                                {
                                  "$publicHttpsUrl": {
                                    "$if": {
                                      "condition": {
                                        "$ref": "request.output.watermark"
                                      },
                                      "then": {
                                        "$ref": "output.watermark_url"
                                      },
                                      "else": {
                                        "$ref": "output.url"
                                      }
                                    }
                                  }
                                }
                              ]
                            }
                          }
                        },
                        "as": "output",
                        "in": {
                          "url": {
                            "$if": {
                              "condition": {
                                "$ref": "request.output.watermark"
                              },
                              "then": {
                                "$ref": "output.watermark_url"
                              },
                              "else": {
                                "$ref": "output.url"
                              }
                            }
                          },
                          "id": {
                            "$ref": "output.id"
                          }
                        }
                      }
                    },
                    "else": null
                  }
                }
              }
            }
          },
          "usage": {
            "$first": {
              "$map": {
                "from": [
                  {
                    "$coalesce": [
                      {
                        "$if": {
                          "condition": {
                            "$ref": "taskId"
                          },
                          "then": {
                            "$first": {
                              "$filter": {
                                "from": {
                                  "$ref": "response.data"
                                },
                                "as": "entry",
                                "where": {
                                  "$eq": [
                                    {
                                      "$ref": "entry.id"
                                    },
                                    {
                                      "$ref": "taskId"
                                    }
                                  ]
                                }
                              }
                            }
                          },
                          "else": {
                            "$ref": "response.data"
                          }
                        }
                      },
                      {
                        "missing": true
                      }
                    ]
                  }
                ],
                "as": "task",
                "in": {
                  "$ref": "task.usage"
                }
              }
            }
          },
          "errorPaths": [
            "code"
          ],
          "resultEphemeral": true
        }
      }
    ]
  }
}
```
<!-- YINGCE_MANIFEST_CONTRACT_END -->
