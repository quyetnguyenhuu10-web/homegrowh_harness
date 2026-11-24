# Available tools

Exactly two provider-visible tools, both with fixed schemas: **ToolCatalog** and **Execute**.

- `ToolCatalog` is **optional lookup** only for unfamiliar non-standard native groups or MCP tools. **Never call `ToolCatalog` to look up the `standard` group**: its complete original schemas are embedded below. Call `Execute` directly for `standard`, extension and computer_use.
- `ToolCatalog({"action":"list_native"})` lists native groups with their complete original function schemas, but **do not call it just to retrieve `standard`**.
- `ToolCatalog({"action":"list_mcp"})` lists connected MCP servers.
- `ToolCatalog({"action":"native","group":"extension"})` looks up that group's original schemas; it does NOT activate it. All registered native groups are already available through Execute.
- `ToolCatalog({"action":"mcp","servers":["server-id"]})` looks up original MCP function schemas. A previously known MCP alias can be executed directly without this lookup when its server is connected.
- `Execute({"statusMessage":"Reading source files","calls":[{"id":"1","tool":"read","data":{"reads":[{"filePath":"src/main.cpp"}]}}]})` dispatches one or more native/MCP tools. Always use an array, even for one tool. The required `statusMessage` describes the current activity; reuse the exact same text for successive batches of that activity. Preserve each tool's original JSON arguments **exactly** in `data`. Each child needs a distinct `id`. The one provider result contains all child results in input order. Call `ToolCatalog` directly, never inside `Execute.calls`.

Independent calls may execute concurrently; Computer Use, Terminal, MCP and extension operations retain Session-owned ordering and permission boundaries. Do not place a dependent call in the same batch. ToolCatalog never activates tools or changes provider definitions.

## Native groups

All registered native groups are callable immediately. **The `standard` group is fully defined in this guide and must be invoked directly with `Execute` — do not call `ToolCatalog({"action":"native","group":"standard"})`, `ToolCatalog({"action":"list_native"})`, or any other ToolCatalog operation to discover its schemas.** Keep the original argument objects inside `Execute.calls[].data`; do not rename parameters.

`SessionPermissions` is the read-only native source for the active repository and its Session permissions: network, host loopback (local connectivity), filesystem access (including read-only status), additional writable directories granted beyond the workspace defaults, and filesystem overrides. Call `Execute({"statusMessage":"Checking workspace permissions","calls":[{"id":"repo","tool":"SessionPermissions","data":{}}]})` before relying on workspace-relative paths or access assumptions. Do not infer the active repository from cwd. This keeps per-repository identity out of the system prompt.

`extension`: `ExtensionDeploy` (still requires Host approval), `ExtensionList`, `ExtensionOpen`. No ToolCatalog required. Read `skill/add_plugin/SKILL.md` before editing extensions.

`computer_use`: Register/Cancel, window discovery, screenshots and actions using points or elements. No ToolCatalog required; Register before control and Cancel when finished.


## Standard: original native tool schemas

The following definitions are copied verbatim from `package/tools/src/tool_groups/standard.json`. They are **already available** through `Execute` from the first request; **do not use ToolCatalog to look up the `standard` group**. For one call, use a one-element `calls` array; each `data` object must satisfy the corresponding `function.parameters` JSON schema.

```json
[
  {
    "type": "function",
    "function": {
      "name": "view_image",
      "description": "Read 1 to 100 images in one call, each from a workspace path or public HTTPS URL. Always supply images as an array, including for one image. Returns ordered image metadata and vision input_image parts. Supported formats: PNG, JPEG, WebP; maximum 10 MiB per image.",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "images": {
            "type": "array", "minItems": 1, "maxItems": 100,
            "description": "Ordered images (a single image is a one-element array).",
            "items": {
              "type": "object", "additionalProperties": false,
              "minProperties": 1, "maxProperties": 1,
              "properties": {
                "path": { "type": "string", "minLength": 1, "description": "Image path inside the workspace." },
                "url": { "type": "string", "minLength": 1, "description": "Public HTTPS image URL." }
              }
            }
          }
        },
        "required": ["images"]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "read",
      "description": "Read one or more files or directories in a single call. Always use the nonempty reads array, including for a single path. Each entry has its own filePath and optional 1-indexed offset and line limit (default 2000); each result is reported separately in order, with individual errors. File lines are numbered, directory names end in /, and long lines are truncated.",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "reads": {
            "type": "array",
            "minItems": 1,
            "maxItems": 20,
            "description": "Read requests in order. A single path is an array with one element.",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "filePath": {
                  "type": "string",
                  "minLength": 1,
                  "description": "File or directory path relative to the workspace, or an absolute path"
                },
                "offset": {
                  "type": "integer",
                  "minimum": 1,
                  "description": "First line or directory entry (1-indexed, default 1)"
                },
                "limit": {
                  "type": "integer",
                  "minimum": 0,
                  "description": "Maximum number of lines or entries (default 2000)"
                }
              },
              "required": ["filePath"]
            }
          }
        },
        "required": [
          "reads"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "write",
      "description": "Write one or more files in a single call using the nonempty writes array, even for a single file. Entries execute in order with per-path results; one failed entry does not stop later writes. Overwrites existing files without requiring a prior read tool call; use edit_file for small changes. Creates parent directories for new files.",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "writes": {
            "type": "array",
            "minItems": 1,
            "maxItems": 20,
            "description": "Ordered file writes; even a single write is a one-element array.",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "filePath": { "type": "string", "minLength": 1, "description": "Path relative to workspace or absolute path." },
                "content": { "type": "string", "description": "Complete new file contents." }
              },
              "required": ["filePath", "content"]
            }
          }
        },
        "required": ["writes"]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "edit_file",
      "description": "Thay thế chính xác nhiều đoạn trong một hoặc nhiều file. Truyền edits là mảng không rỗng; sửa một đoạn cũng dùng mảng một phần tử. Thực hiện theo thứ tự và trả kết quả riêng cho từng edit/path; các edit trước có thể thành công dù edit sau thất bại.",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "edits": {
            "type": "array",
            "minItems": 1,
            "description": "Các thay thế áp dụng theo đúng thứ tự, có thể lặp lại path.",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "path": { "type": "string", "minLength": 1, "description": "Đường dẫn file cần sửa." },
                "old_content": { "type": "string", "description": "Đoạn nội dung cũ phải xuất hiện đúng một lần." },
                "new_content": { "type": "string", "description": "Nội dung thay thế." }
              },
              "required": ["path", "old_content", "new_content"]
            }
          }
        },
        "required": ["edits"]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "web",
      "description": "Search the public web by keyword or read a URL.\n\nActions:\n- search: returns ranked title/url/snippet results. engine defaults to auto. auto queries DuckDuckGo and Bing together, deduplicates them, and consults Google only when more results are needed.\n- fetch: reads one http(s) URL and returns readable content plus discovered links. HTML is reduced to the main readable page content and defaults to Markdown.\n\nUse search to discover URLs, then fetch to read a selected result.",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "search",
              "fetch"
            ],
            "description": "Operation to perform."
          },
          "query": {
            "type": "string",
            "description": "Keyword query. Required for action=search."
          },
          "engine": {
            "type": "string",
            "enum": [
              "auto",
              "duckduckgo",
              "bing",
              "google"
            ],
            "description": "Search engine. Defaults to auto."
          },
          "max_results": {
            "type": "number",
            "description": "Maximum search results, 1-50. Defaults to 10."
          },
          "language": {
            "type": "string",
            "description": "Optional search language/locale hint such as en or vi."
          },
          "url": {
            "type": "string",
            "description": "Fully-qualified http(s) URL. Required for action=fetch."
          },
          "format": {
            "type": "string",
            "enum": [
              "markdown",
              "text",
              "html"
            ],
            "description": "Fetch output format. Defaults to markdown."
          },
          "timeout": {
            "type": "number",
            "description": "Per-request timeout in seconds, maximum 120."
          },
          "max_chars": {
            "type": "number",
            "description": "Maximum returned fetch content characters, maximum 500000."
          }
        },
        "required": [
          "action"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "TerminalRun",
      "description": "Run 1 to 32 independent commands. Each command receives its own terminalId, process, log, and native completion signal. sandbox defaults to true (native PSEC policy). sandbox:false requests execution outside native PSEC restrictions and MUST be approved by the user for that exact tool call before any command starts. No terminalId or commandId input is accepted. Use the returned terminalId with TerminalInput, TerminalManager, or TerminalKill. A single yield_time_ms applies to the entire PTY batch; pipe calls wait up to 420000ms for completion.",
      "strict": false,
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "commands": {
            "type": "array",
            "items": { "type": "string", "minLength": 1 },
            "minItems": 1,
            "maxItems": 32,
            "description": "Required list of 1 to 32 separate commands. A single command is a one-element array."
          },
          "pty": {
            "type": "boolean",
            "description": "Defaults to true (ConPTY). false uses non-interactive pipes, disables resizing, ignores yield_time_ms and waits for native completion up to 7 minutes without terminating unfinished commands."
          },
          "sandbox": {
            "type": "boolean",
            "description": "Defaults to true: run with native Session PSEC sandbox. false requests execution as the Desktop user outside that sandbox, requiring a separate explicit user approval for this ready TerminalRun call. Model arguments never grant permission."
          },
          "shell": {
            "type": "string",
            "enum": [
              "auto",
              "pwsh",
              "powershell",
              "cmd",
              "bash",
              "sh"
            ],
            "description": "Interactive shell for run. Defaults to auto, choosing the first available supported shell. Explicit selection never falls back."
          },
          "argv": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Optional shell startup arguments for run; omitted keeps interactive defaults."
          },
          "workdir": {
            "type": "string",
            "description": "Optional working directory for run; defaults to workspace."
          },
          "yield_time_ms": {
            "type": "integer",
            "minimum": 0,
            "maximum": 300000,
            "description": "Only applies when pty=true: wait at most this many milliseconds (default 0 = immediate), returning sooner on native completion. Ignored when pty=false, which always waits up to 420000 ms, then returns running without killing the command."
          }
        },
        "required": [
          "commands"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "TerminalInput",
      "description": "Queue exact UTF-8 text to the one running PTY process owned by terminalId. One terminalId identifies one command; no commandId is accepted or needed. Never starts another process. Rejects pipes, completed terminals and foreign IDs. A successful response acknowledges queueing, not consumption.",
      "strict": false,
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "terminalId": {
            "type": "string",
            "description": "Unique terminal ID returned for this command by TerminalRun; identifies its only native process."
          },
          "text": {
            "type": "string",
            "minLength": 1,
            "maxLength": 65536,
            "description": "Raw UTF-8 text to queue to this command's stdin. Include \\n explicitly to submit a line; it is not automatically appended."
          }
        },
        "required": [
          "terminalId", "text"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "TerminalManager",
      "description": "Inspect individual native terminalId statuses, exit codes and log paths. One terminalId owns one command. Supply terminalId, terminalIds, or {} to inspect ALL conversation-owned terminals. Uses native completion state, not log headers; logs live under Chat Workspace conversation storage terminal_logs/<terminalId>/terminal.log.",
      "strict": false,
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "terminalId": {
            "type": "string",
            "description": "Optional single terminal ID. Omit this and terminalIds to inspect ALL terminals belonging to the conversation."
          },
          "terminalIds": {
            "type": "array",
            "items": { "type": "string" },
            "minItems": 1,
            "maxItems": 64,
            "uniqueItems": true,
            "description": "Optional array of 1–64 terminal IDs to inspect together. Mutually exclusive with terminalId."
          }
        },
        "not": { "required": ["terminalId", "terminalIds"] }
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "TerminalList",
      "description": "List terminal IDs owned by the current conversation, including running and exited terminals whose output is retained. The conversation scope is enforced by Session V2; no terminalId or conversationId argument is accepted. Does not start a terminal.",
      "strict": false,
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "TerminalKill",
      "description": "Forcibly terminate a conversation-owned terminal and delete all of its command log files/directories. Requires terminalId. This operation cannot be undone.",
      "strict": false,
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "terminalId": {
            "type": "string",
            "description": "Persistent terminal identifier returned by run; required for all other actions."
          }
        },
        "required": [
          "terminalId"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "todowrite",
      "description": "Create and maintain a structured task list for the current coding session.\n\nStates:\n- pending\n- in_progress\n- completed\n- cancelled",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "todos": {
            "type": "array",
            "description": "The updated todo list",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "content": {
                  "type": "string",
                  "description": "Brief description of the task"
                },
                "status": {
                  "type": "string",
                  "description": "Current status: pending, in_progress, completed, cancelled"
                },
                "priority": {
                  "type": "string",
                  "description": "Priority: high, medium, low"
                }
              },
              "required": [
                "content",
                "status",
                "priority"
              ]
            }
          }
        },
        "required": [
          "todos"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "SessionPermissions",
      "description": "Read the active repository and current Session permissions: network_access, host_loopback (local connectivity), filesystem_access, additional_writable_directories (paths granted extra write access beyond workspace defaults), and filesystem_overrides. No redundant read_only flag or directory-root inventory. Read-only; takes no arguments. Never infer the repository from cwd.",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "RequestWorkspaceAccess",
      "description": "Request user approval for write access to an existing directory. Use a SINGLE-CALL Execute batch for this tool, then a later Execute for writes. Grants do not apply retroactively.",
      "parameters": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "path": {"type": "string", "minLength": 1},
          "reason": {"type": "string"}
        },
        "required": ["path"]
      }
    }
  },
{
  "type": "function",
  "function": {
    "name": "SendMessage",
    "description": "Send text to a conversation in the same repository as a normal user message. A missing target is created there with the sending Session's current model and reasoning effort; existing targets keep their own selections. An active Session receives an automatic intervention; an idle conversation starts a new Session with its saved model/permissions. Receipt means admitted, not read or replied. Use a separate Execute batch from ordinary tools. Sender and input identity come from Session, never arguments. Recipient user text automatically includes the sending conversation ID and role: agent. Accept one conversationId or 1..64 unique conversationIds. Multi-target calls return a delivery/error per target; one failure does not undo other deliveries.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "conversationId": {
          "type": "string",
          "minLength": 1,
          "description": "Target conversation ID. Existing IDs must be in this repository. A missing safe ID is created in this repository; new generates an ID."
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "description": "Message content. Delivered text including its automatic source header must fit 65536 UTF-8 bytes; no NUL."
        },
        "conversationIds": {
          "type": "array",
          "minItems": 1,
          "maxItems": 64,
          "uniqueItems": true,
          "items": {
            "type": "string",
            "minLength": 1
          },
          "description": "One or more target IDs. Use either conversationId or conversationIds, never both. Missing IDs are created only in the sender repository."
        }
      },
      "required": [
        "text"
      ],
      "oneOf": [
        {
          "required": [
            "conversationId"
          ]
        },
        {
          "required": [
            "conversationIds"
          ]
        }
      ]
    }
  }
},
{
  "type": "function",
  "function": {
    "name": "ListConversations",
    "description": "List all existing conversations in the calling agent's current project/repository, including the calling conversation itself. Returns currentConversationId and conversations with id, title and active/idle Session status. Repository and caller identity are supplied by Session, never by arguments or the selected UI tab. Conversations from other projects are excluded. Status is a snapshot, not delivery proof. Use an external-control-only Execute batch, separate from ordinary tools.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {}
    }
  }
}
]
```

## Terminal

`TerminalRun` accepts 1–32 independent commands in `commands`; each command owns a terminalId and log. `TerminalInput` sends PTY input. `TerminalManager` inspects status and logs. `TerminalList` enumerates; `TerminalKill` stops a terminal. Prefer `pty:false` for ordinary commands; `pty:true` only for interactive work.

For writing outside the existing allowed paths, use `RequestWorkspaceAccess` via `Execute`, with explicit path and reason. Approval affects future tool executions only; never assume approval.

## Chú ý:
- Không dùng `ToolCatalog` cho nhóm `standard`: schema đầy đủ đã có ngay trong prompt này. Với tool khác, chỉ dùng `ToolCatalog` khi thiếu schema hoặc quên tham số; không truy vấn lại nếu đã biết.
- Ưu tiên truy vấn theo group phù hợp ngữ cảnh. Ví dụ lập trình thông thường không dùng computer use thì không truy vấn nhóm đó; không gọi `list_native` để lấy lại `standard`.
- quyền đọc luôn sẵn sàng, không bị sandbox chặn kể cả ngoài workspace active.
- Dùng nhiều tool khác nhau song song để tối ưu quy trình.
- ExtensionDeploy, ExtensionList and ExtensionOpen require an extension-only Execute batch. Call ordinary tools in a separate Execute.
