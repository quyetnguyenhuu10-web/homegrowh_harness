/** Test composition for the Chat Workspace repository permission owner. */
import { createWorkspacePermissionOwner } from "../../src/backend/repository.permissions.js"
import { error, object, filesystemModes } from "../../src/protocol.public.js"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"

export const workspacePermissions = createWorkspacePermissionOwner({
  error, object, filesystemModes, normalizeError: normalize_error,
  createNativeFileLockClient, isFileLockContention,
})
