/** Independent, presentation-only preferences. Empty values retain the current theme. */
export type TextAppearanceTarget = "ai" | "user" | "tool" | "repository" | "conversation"
export type TextAppearanceStyle = Readonly<{ fontFamily: string; color: string }>
export type TextAppearance = Readonly<Record<TextAppearanceTarget, TextAppearanceStyle>>
