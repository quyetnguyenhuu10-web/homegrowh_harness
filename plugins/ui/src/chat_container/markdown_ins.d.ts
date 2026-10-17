declare module "markdown-it-ins" {
  import type MarkdownIt from "markdown-it"
  function ins(markdown: MarkdownIt): void
  export = ins
}
