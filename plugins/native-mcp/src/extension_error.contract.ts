export type ManagerError = { source: string; operation: string; type: string; message: string; data: unknown[]; causes: ManagerError[] }
