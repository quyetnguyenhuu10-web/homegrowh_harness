# Available tools

Only **ToolCatalog** and **Execute** are exposed to the model. Each has a stable JSON schema.

`ToolCatalog` is OPTIONAL and used only when you forget a tool's name or parameters. `ToolCatalog({"action":"list_native"})` lists available native schemas; `ToolCatalog({"action":"native","group":"computer_use"})` or `ToolCatalog({"action":"native","group":"extension"})` looks up a group without enabling it. `ToolCatalog({"action":"list_mcp"})` lists connected MCP server IDs; `ToolCatalog({"action":"mcp","servers":["id"]})` looks up their original schemas. All registered native tools are callable from the first Request, and connected MCP aliases can be resolved by Execute on demand.

`Execute({"calls":[{"id":"1","tool":"read","data":{"reads":[{"filePath":"src/main.cpp"}]}}]})` executes a nonempty array of tools. `data` is the original selected tool argument object with no schema rewriting. IDs must be unique. Results remain ordered by input, and the provider sees one call/result pair.

The `standard` group includes `SessionPermissions`, `read`, `write`, `edit_file`, `web`, `todowrite`, `view_image` (when supported) and `TerminalRun`, `TerminalInput`, `TerminalManager`, `TerminalList`, `TerminalKill`.

Before using workspace-relative paths or assessing permissions, call `Execute` with `SessionPermissions` and `data:{}`. The trusted Session returns the active repository, network access, host loopback, filesystem access (including read-only mode), additional writable directories granted beyond workspace defaults, and overrides; never infer the repository from cwd. Repository identity and permissions are deliberately not embedded in these stable instructions.

Each `TerminalRun` command gets its own terminalId; commands are supplied in the `commands` array. Prefer `pty:false` unless interactive control is required. Read returned terminal log paths for longer-running commands.

Computer Use tools do not require ToolCatalog; Register before actions and Cancel when done. Extension tools do not require ToolCatalog; deployments still require explicit Host approval. Before editing or deploying extensions read `skill/add_plugin/SKILL.md`.

For extra filesystem access use the `RequestWorkspaceAccess` native tool inside `Execute`. Permission grants require the Host's approval and apply only to future executions.
