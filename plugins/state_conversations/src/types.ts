export type RepoState = "internal" | "external";
export type ConversationRepoAccess = "default" | "approval_required" | "full_access" | "read_only";
export type ConversationAccess = "approval_required" | "full_access" | "read_only";
export type SandboxRegistryMode = "refresh" | "reconcile";

export type ConversationRepository = {
    path: string;
    state: RepoState;
    access: ConversationRepoAccess;
};

export type ConversationValue = {
    conversation_id: string;
    sandbox: { registry_mode: SandboxRegistryMode };
    access_defauls: ConversationAccess;
    db_path: string;
    internal_repo: Array<{ path: string; access: ConversationRepoAccess }>;
    external_repo: Array<{ path: string; access: ConversationRepoAccess }>;
};

export type AppendConversationInput = ConversationValue;
export type AppendConversationArrayInput = { conversation_id: string; repository: ConversationRepository };
export type InsertConversationArrayInput = AppendConversationArrayInput & { after_path: string };
export type DeleteConversationArrayInput = { conversation_id: string; path: string; state: RepoState };
export type DeleteConversationInput = { conversation_id: string };
export type GetConversationInput = { conversation_id: string };
export type SetActiveConversationInput = { conversation_id: string };

export type ConversationStorage = {
    conversation_db_directory: string;
};
