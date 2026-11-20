/** Declaration-only contract extracted from store.public.ts. Runtime APIs remain in their original owner. */

export type BannerStatus = "warning" | "waring" | "success" | "error";

export type BannerNotice = {
  id: number;
  summary: string;
  raw: string;
  status: BannerStatus;
};

export type ErrorBannerApi = {
  show(summary: string, raw: string, status: BannerStatus): void;
  current(): BannerNotice | null;
  subscribe(listener: (notice: BannerNotice | null) => void): () => void;
  dismiss(): void;
  dispose(): void;
};
