export type GrepResult = {
  title: string
  metadata: {
    matches: number
    truncated: boolean
  }
  output: string
}

